/// <reference lib="dom" />
import "fake-indexeddb/auto";

import { assertEquals, assertRejects } from "@std/assert";
import { DB_NAME, deleteSession, openStore, putSession, QuotaExceededError } from "../store.ts";
import { SCHEMA_VERSION } from "../schema.ts";
import {
  appendRunEvent,
  createRun,
  deleteRunsForSession,
  getRun,
  listNonterminalRuns,
  listRunEvents,
  listRunsForSession,
  updateRunSnapshot,
} from "./run-repository.ts";
import type { AgentRun } from "./types.ts";

function resetDb(): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function makeRun(id: string, overrides: Partial<AgentRun> = {}): AgentRun {
  return {
    id,
    sessionId: "s1",
    agentId: "agent-1",
    deliveryMode: "plan",
    selectedNoteIds: ["n1"],
    targetSnapshot: {
      id: "agent-1",
      displayName: "Agent 1",
      cardUrl: "https://agent.example/.well-known/agent-card.json",
      interfaceUrl: "https://agent.example/rpc",
      protocolBinding: "JSONRPC",
      protocolVersion: "1.0",
    },
    messageId: `msg-${id}`,
    requestText: "# Prompt",
    negotiatedInputMode: "text/markdown",
    securityRevision: "rev-1",
    connectionState: "queued",
    persistenceState: "complete",
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    ...overrides,
  };
}

Deno.test("run repository - createRun, appendRunEvent sequences atomically, and updates snapshot", async () => {
  await resetDb();
  const initial = makeRun("r1");
  await createRun(initial);

  const first = await appendRunEvent(
    "r1",
    { kind: "task", payloadJson: '{"task":{"id":"t1"}}', receivedAt: "2026-12-19T00:00:01.000Z" },
    {
      ...initial,
      taskId: "t1",
      taskState: "TASK_STATE_WORKING",
      connectionState: "streaming",
      updatedAt: "2026-12-19T00:00:01.000Z",
    },
  );
  assertEquals(first?.event.sequence, 1);

  const second = await appendRunEvent(
    "r1",
    {
      kind: "status-update",
      payloadJson: '{"statusUpdate":{"taskId":"t1","status":{"state":"TASK_STATE_COMPLETED"}}}',
      receivedAt: "2026-12-19T00:00:02.000Z",
    },
    {
      ...first!.run,
      taskState: "TASK_STATE_COMPLETED",
      connectionState: "settled",
      updatedAt: "2026-12-19T00:00:02.000Z",
    },
  );
  assertEquals(second?.event.sequence, 2);

  const stored = await getRun("r1");
  assertEquals(stored?.taskState, "TASK_STATE_COMPLETED");
  assertEquals(stored?.connectionState, "settled");

  const loaded = await listRunEvents("r1");
  assertEquals(loaded.events.map((e) => e.sequence), [1, 2]);
  assertEquals(loaded.invalidCount, 0);
  await resetDb();
});

Deno.test("run repository - does not resurrect a run deleted during an active stream", async () => {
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
    await createRun(makeRun("r1", { sessionId: "s1" }));
    await deleteSession(db, "s1");
  } finally {
    db.close();
  }

  const appended = await appendRunEvent(
    "r1",
    { kind: "message", payloadJson: "{}", receivedAt: "2026-12-19T00:00:05.000Z" },
    makeRun("r1", { connectionState: "settled" }),
  );
  assertEquals(appended, null);
  assertEquals(await updateRunSnapshot(makeRun("r1", { connectionState: "disconnected" })), null);
  assertEquals(await getRun("r1"), null);
  await resetDb();
});

Deno.test("run repository - cursor-pages runs with deterministic tie breaking and filters nonterminal", async () => {
  await resetDb();
  await createRun(
    makeRun("r1", {
      updatedAt: "2026-12-19T00:01:00.000Z",
      taskId: "t1",
      taskState: "TASK_STATE_WORKING",
    }),
  );
  await createRun(
    makeRun("r2", {
      updatedAt: "2026-12-19T00:02:00.000Z",
      taskId: "t2",
      taskState: "TASK_STATE_COMPLETED",
    }),
  );
  await createRun(
    makeRun("r3", {
      updatedAt: "2026-12-19T00:02:00.000Z",
      taskId: "t3",
      taskState: "TASK_STATE_SUBMITTED",
    }),
  );
  await createRun(makeRun("r-other", { sessionId: "s2", updatedAt: "2026-12-19T00:03:00.000Z" }));

  const page1 = await listRunsForSession("s1", { limit: 2 });
  assertEquals(page1.items.map((r) => r.id), ["r3", "r2"]);
  assertEquals(typeof page1.nextCursor, "string");

  const page2 = await listRunsForSession("s1", { limit: 2, cursor: page1.nextCursor! });
  assertEquals(page2.items.map((r) => r.id), ["r1"]);
  assertEquals(page2.nextCursor, undefined);

  const nonterminal = await listNonterminalRuns();
  assertEquals(nonterminal.items.map((r) => r.id), ["r3", "r1"]);

  await assertRejects(() => listRunsForSession("s1", { cursor: "not-json" }), Error, "cursor");
  await resetDb();
});

Deno.test("run repository - counts invalid events and deletes runs by session", async () => {
  await resetDb();
  await createRun(makeRun("r1", { sessionId: "s1" }));
  await createRun(makeRun("r2", { sessionId: "s2" }));

  const db = await openStore();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("agentRunEvents", "readwrite");
      tx.objectStore("agentRunEvents").put({ runId: "r1", sequence: 1, kind: "bad" });
      tx.objectStore("agentRunEvents").put({
        runId: "r1",
        sequence: 2,
        kind: "message",
        payloadJson: "{}",
        receivedAt: "2026-12-19T00:00:01.000Z",
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }

  const events = await listRunEvents("r1");
  assertEquals(events.events.length, 1);
  assertEquals(events.invalidCount, 1);

  await deleteRunsForSession("s1");
  assertEquals(await getRun("r1"), null);
  assertEquals((await getRun("r2"))?.id, "r2");
  await resetDb();
});

Deno.test("run repository - maps quota exhaustion to QuotaExceededError", async () => {
  await resetDb();
  const originalOpen = indexedDB.open.bind(indexedDB);
  const patchedOpen: typeof indexedDB.open = (name, version) => {
    const req = originalOpen(name, version);
    const origOnSuccess = req.onsuccess;
    req.addEventListener("success", () => {
      const db = req.result;
      const origTx = db.transaction.bind(db);
      // deno-lint-ignore no-explicit-any
      (db as any).transaction = (...args: Parameters<typeof db.transaction>) => {
        const tx = origTx(...args);
        const store = tx.objectStore("agentRuns");
        store.put = () => {
          queueMicrotask(() => tx.abort());
          Object.defineProperty(tx, "error", {
            value: new DOMException("full", "QuotaExceededError"),
            configurable: true,
          });
          return {} as IDBRequest;
        };
        return tx;
      };
    });
    if (origOnSuccess) req.onsuccess = origOnSuccess;
    return req;
  };
  indexedDB.open = patchedOpen;
  try {
    await assertRejects(() => createRun(makeRun("r-quota")), QuotaExceededError);
  } finally {
    indexedDB.open = originalOpen;
    await resetDb();
  }
});
