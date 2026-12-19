/// <reference lib="dom" />
import "fake-indexeddb/auto";

import { assertEquals } from "@std/assert";
import { DB_NAME } from "../store.ts";
import { reconcileRun, refreshVisibleRuns } from "./reconciliation.ts";
import { createRun, getRun } from "./run-repository.ts";
import type { AgentProfile, AgentRun, AgentTransport } from "./types.ts";

function resetDb(): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function makeProfile(overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    id: "a1",
    cardUrl: "https://a.example/.well-known/agent-card.json",
    displayName: "Agent 1",
    selectedInterfaceUrl: "https://a.example/rpc",
    protocolBinding: "JSONRPC",
    protocolVersion: "1.0",
    securityRevision: "rev-1",
    streaming: true,
    defaultInputModes: ["text/markdown"],
    defaultOutputModes: ["text/plain"],
    isDefault: true,
    publicCardJson: "{}",
    cache: {},
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    ...overrides,
  };
}

function makeRun(id: string, overrides: Partial<AgentRun> = {}): AgentRun {
  return {
    id,
    sessionId: "s1",
    agentId: "a1",
    deliveryMode: "plan",
    selectedNoteIds: ["n1"],
    targetSnapshot: {
      id: "a1",
      displayName: "Agent 1",
      cardUrl: "https://a.example/.well-known/agent-card.json",
      interfaceUrl: "https://a.example/rpc",
      protocolBinding: "JSONRPC",
      protocolVersion: "1.0",
    },
    messageId: `m-${id}`,
    requestText: "# Plan",
    negotiatedInputMode: "text/markdown",
    securityRevision: "rev-1",
    connectionState: "disconnected",
    persistenceState: "complete",
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    ...overrides,
  };
}

Deno.test("reconcileRun - marks missing taskId as delivery-unknown without calling send", async () => {
  await resetDb();
  const run = makeRun("r-unknown");
  await createRun(run);
  let sendCalled = false;
  const transport: AgentTransport = {
    async *send() {
      sendCalled = true;
      yield {};
    },
    getTask: () => Promise.reject(new Error("should not call")),
    async *subscribe() {
      yield {};
    },
  };

  const snapshots: AgentRun[] = [];
  for await (
    const s of reconcileRun({
      run,
      profile: makeProfile(),
      transport,
      signal: new AbortController().signal,
    })
  ) {
    snapshots.push(s);
  }
  assertEquals(sendCalled, false);
  assertEquals(snapshots[snapshots.length - 1]?.connectionState, "delivery-unknown");
  await resetDb();
});

Deno.test("reconcileRun - subscribes when streaming, falls back to getTask on failure", async () => {
  await resetDb();
  const run = makeRun("r-sub", { taskId: "t1", taskState: "TASK_STATE_WORKING" });
  await createRun(run);
  let getTaskCalled = false;
  const transport: AgentTransport = {
    send() {
      return {
        [Symbol.asyncIterator]() {
          return { next: () => Promise.reject(new Error("never replay send")) };
        },
      };
    },
    getTask: () => {
      getTaskCalled = true;
      return Promise.resolve({ id: "t1", status: { state: "TASK_STATE_COMPLETED" } });
    },
    async *subscribe() {
      yield { statusUpdate: { taskId: "t1", status: { state: "TASK_STATE_WORKING" } } };
      throw new Error("stream dropped");
    },
  };

  const snapshots: AgentRun[] = [];
  for await (
    const s of reconcileRun({
      run,
      profile: makeProfile({ streaming: true }),
      transport,
      signal: new AbortController().signal,
    })
  ) {
    snapshots.push(s);
  }
  assertEquals(getTaskCalled, true);
  assertEquals(snapshots[0]?.connectionState, "reconciling");
  assertEquals(snapshots[snapshots.length - 1]?.taskState, "TASK_STATE_COMPLETED");
  assertEquals(snapshots[snapshots.length - 1]?.connectionState, "settled");
  await resetDb();
});

Deno.test("reconcileRun - skips terminal runs and handles abort cleanly", async () => {
  await resetDb();
  const terminal = makeRun("r-done", { taskId: "t1", taskState: "TASK_STATE_COMPLETED" });
  await createRun(terminal);
  let called = false;
  const transport: AgentTransport = {
    async *send() {
      called = true;
      yield {};
    },
    getTask: () => {
      called = true;
      return Promise.resolve({ id: "t1" });
    },
    async *subscribe() {
      called = true;
      yield {};
    },
  };

  const out: AgentRun[] = [];
  for await (
    const s of reconcileRun({
      run: terminal,
      profile: makeProfile(),
      transport,
      signal: new AbortController().signal,
    })
  ) {
    out.push(s);
  }
  assertEquals(called, false);
  assertEquals(out.length, 0);

  const active = makeRun("r-abort", { taskId: "t2", taskState: "TASK_STATE_WORKING" });
  await createRun(active);
  const controller = new AbortController();
  controller.abort();
  const abortTransport: AgentTransport = {
    async *send() {
      yield {};
    },
    getTask: () => Promise.reject(new DOMException("aborted", "AbortError")),
    subscribe() {
      return {
        [Symbol.asyncIterator]() {
          return { next: () => Promise.reject(new DOMException("aborted", "AbortError")) };
        },
      };
    },
  };
  for await (
    const _ of reconcileRun({
      run: active,
      profile: makeProfile(),
      transport: abortTransport,
      signal: controller.signal,
    })
  ) {
    // consume
  }
  assertEquals((await getRun("r-abort"))?.connectionState, "disconnected");
  await resetDb();
});

Deno.test("refreshVisibleRuns - refreshes only nonterminal active-agent runs serially", async () => {
  await resetDb();
  const r1 = makeRun("r1", { taskId: "t1", taskState: "TASK_STATE_WORKING" });
  const r2 = makeRun("r2", { taskId: "t2", taskState: "TASK_STATE_COMPLETED" });
  const r3 = makeRun("r3", { agentId: "deleted", taskId: "t3", taskState: "TASK_STATE_WORKING" });
  await createRun(r1);
  await createRun(r2);
  await createRun(r3);

  const fetched: string[] = [];
  const transport: AgentTransport = {
    async *send() {
      yield {};
    },
    getTask: (req) => {
      fetched.push(req.taskId);
      return Promise.resolve({ id: req.taskId, status: { state: "TASK_STATE_COMPLETED" } });
    },
    async *subscribe() {
      yield {};
    },
  };

  const updated = await refreshVisibleRuns(
    [r1, r2, r3],
    (id) =>
      Promise.resolve(
        id === "a1" ? makeProfile() : makeProfile({ id, deletedAt: "2026-12-19T00:00:00.000Z" }),
      ),
    transport,
    new AbortController().signal,
  );
  assertEquals(fetched, ["t1"]);
  assertEquals(updated.length, 1);
  assertEquals(updated[0]?.taskState, "TASK_STATE_COMPLETED");
  await resetDb();
});
