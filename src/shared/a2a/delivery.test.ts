/// <reference lib="dom" />
import "fake-indexeddb/auto";

import { assertEquals } from "@std/assert";
import { DB_NAME, deleteSession, openStore, putSession } from "../store.ts";
import { SCHEMA_VERSION } from "../schema.ts";
import { sendAgentPrompt } from "./delivery.ts";
import { getRun, listRunEvents } from "./run-repository.ts";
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
    cardUrl: "https://agent.example/.well-known/agent-card.json",
    displayName: "Agent 1",
    selectedInterfaceUrl: "https://agent.example/rpc",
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

Deno.test("sendAgentPrompt - persists queued run before network and records ordered events", async () => {
  await resetDb();
  let runExistedAtSend = false;
  const transport: AgentTransport = {
    async *send() {
      runExistedAtSend = (await getRun("r1")) !== null;
      yield { task: { id: "t1", status: { state: "TASK_STATE_WORKING" } } };
      yield { statusUpdate: { taskId: "t1", status: { state: "TASK_STATE_COMPLETED" } } };
    },
    getTask: () => Promise.reject(new Error("unused")),
    async *subscribe() {
      yield {};
    },
  };

  const snapshots: AgentRun[] = [];
  for await (
    const s of sendAgentPrompt({
      sessionId: "s1",
      profile: makeProfile(),
      deliveryMode: "handover",
      selectedNoteIds: ["n1"],
      requestText: "Fix button",
      transport,
      signal: new AbortController().signal,
      runId: "r1",
      messageId: "m1",
    })
  ) {
    snapshots.push(s);
  }

  assertEquals(runExistedAtSend, true);
  assertEquals(snapshots[0]?.connectionState, "queued");
  assertEquals(snapshots[0]?.deliveryMode, "handover");
  assertEquals(snapshots[snapshots.length - 1]?.taskState, "TASK_STATE_COMPLETED");
  assertEquals(snapshots[snapshots.length - 1]?.connectionState, "settled");

  const storedEvents = await listRunEvents("r1");
  assertEquals(storedEvents.events.length, 2);
  await resetDb();
});

Deno.test("sendAgentPrompt - marks delivery-unknown when transport fails before taskId", async () => {
  await resetDb();
  const transport: AgentTransport = {
    send() {
      return {
        [Symbol.asyncIterator]() {
          return { next: () => Promise.reject(new Error("connection dropped")) };
        },
      };
    },
    getTask: () => Promise.reject(new Error("unused")),
    async *subscribe() {
      yield {};
    },
  };

  const snapshots: AgentRun[] = [];
  for await (
    const s of sendAgentPrompt({
      sessionId: "s1",
      profile: makeProfile(),
      deliveryMode: "plan",
      selectedNoteIds: ["n1", "n2"],
      requestText: "# Plan",
      transport,
      signal: new AbortController().signal,
      runId: "r-unk",
      messageId: "m-unk",
    })
  ) {
    snapshots.push(s);
  }

  assertEquals(snapshots[snapshots.length - 1]?.connectionState, "delivery-unknown");
  assertEquals(snapshots[snapshots.length - 1]?.errorCategory, "network");
  await resetDb();
});

Deno.test("sendAgentPrompt - stops cleanly if session is deleted mid-stream", async () => {
  await resetDb();
  const db = await openStore();
  try {
    await putSession(db, {
      schemaVersion: SCHEMA_VERSION,
      id: "s1",
      name: "Session 1",
      createdAt: "2026-12-19T00:00:00.000Z",
      endedAt: null,
      domain: "example.com",
      notes: [],
    });
  } finally {
    db.close();
  }

  const transport: AgentTransport = {
    async *send() {
      const conn = await openStore();
      try {
        await deleteSession(conn, "s1");
      } finally {
        conn.close();
      }
      yield { task: { id: "t1", status: { state: "TASK_STATE_WORKING" } } };
    },
    getTask: () => Promise.reject(new Error("unused")),
    async *subscribe() {
      yield {};
    },
  };

  for await (
    const _ of sendAgentPrompt({
      sessionId: "s1",
      profile: makeProfile(),
      deliveryMode: "plan",
      selectedNoteIds: ["n1"],
      requestText: "# Plan",
      transport,
      signal: new AbortController().signal,
      runId: "r-del",
      messageId: "m-del",
    })
  ) {
    // consume
  }

  assertEquals(await getRun("r-del"), null);
  assertEquals((await listRunEvents("r-del")).events.length, 0);
  await resetDb();
});

Deno.test("sendAgentPrompt - marks auth-required when header resolution throws", async () => {
  await resetDb();
  const transport: AgentTransport = {
    send() {
      return {
        [Symbol.asyncIterator]() {
          return { next: () => Promise.reject(new Error("should not run")) };
        },
      };
    },
    getTask: () => Promise.reject(new Error("unused")),
    async *subscribe() {
      yield {};
    },
  };

  const snapshots: AgentRun[] = [];
  for await (
    const s of sendAgentPrompt({
      sessionId: "s1",
      profile: makeProfile(),
      deliveryMode: "plan",
      selectedNoteIds: ["n1"],
      requestText: "# Plan",
      transport,
      signal: new AbortController().signal,
      resolveHeaders: () => Promise.reject(new Error("Missing Bearer credential")),
      runId: "r-auth",
      messageId: "m-auth",
    })
  ) {
    snapshots.push(s);
  }
  assertEquals(snapshots[snapshots.length - 1]?.errorCategory, "auth-required");
  assertEquals(snapshots[snapshots.length - 1]?.connectionState, "settled");
  await resetDb();
});
