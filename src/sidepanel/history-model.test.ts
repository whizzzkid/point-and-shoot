/// <reference lib="dom" />
import "fake-indexeddb/auto";

import { assertEquals } from "@std/assert";
import { getAgent, putAgent, softDeleteAgent } from "../shared/a2a/agent-repository.ts";
import { appendRunEvent, createRun, listRunEvents } from "../shared/a2a/run-repository.ts";
import type { AgentProfile, AgentRun } from "../shared/a2a/types.ts";
import { SCHEMA_VERSION, type Session } from "../shared/schema.ts";
import { DB_NAME, openStore, putSession } from "../shared/store.ts";
import {
  deleteHistoricalSession,
  loadMoreRunsForSession,
  loadRunDetail,
  loadSessionHistoryPage,
} from "./history-model.ts";

function resetDb(): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function makeSession(id: string, name: string, createdAt: string, endedAt: string | null): Session {
  return {
    schemaVersion: SCHEMA_VERSION,
    id,
    name,
    domain: "example.com",
    createdAt,
    endedAt,
    pausedAt: null,
    notes: [],
  };
}

function makeAgent(id = "agent-1"): AgentProfile {
  return {
    id,
    cardUrl: "https://agent.example/.well-known/agent-card.json",
    displayName: "Reviewer Agent",
    selectedInterfaceUrl: "https://agent.example/rpc",
    protocolBinding: "JSONRPC",
    protocolVersion: "1.0",
    securityRevision: "rev-1",
    streaming: true,
    defaultInputModes: ["text/markdown"],
    defaultOutputModes: ["text/plain"],
    isDefault: true,
    publicCardJson: JSON.stringify({ name: "Reviewer Agent" }),
    cache: {},
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
  };
}

function makeRun(
  id: string,
  sessionId: string,
  deliveryMode: "plan" | "handover",
  updatedAt: string,
): AgentRun {
  return {
    id,
    sessionId,
    agentId: "agent-1",
    deliveryMode,
    selectedNoteIds: ["n1"],
    targetSnapshot: {
      id: "agent-1",
      displayName: "Reviewer Agent",
      cardUrl: "https://agent.example/.well-known/agent-card.json",
      interfaceUrl: "https://agent.example/rpc",
      protocolBinding: "JSONRPC",
      protocolVersion: "1.0",
    },
    messageId: `msg-${id}`,
    taskId: `task-${id}`,
    requestText: `Prompt for ${id}`,
    negotiatedInputMode: "text/markdown",
    securityRevision: "rev-1",
    taskState: "TASK_STATE_COMPLETED",
    connectionState: "settled",
    persistenceState: "complete",
    createdAt: updatedAt,
    updatedAt,
  };
}

Deno.test("loadSessionHistoryPage paginates sessions and nested plan/handover runs", async () => {
  await resetDb();
  const db = await openStore();
  try {
    await putSession(db, makeSession("s1", "Older Session", "2026-12-19T01:00:00.000Z", null));
    await putSession(db, makeSession("s2", "Middle Session", "2026-12-19T02:00:00.000Z", null));
    await putSession(db, makeSession("s3", "Newest Session", "2026-12-19T03:00:00.000Z", null));
  } finally {
    db.close();
  }

  await putAgent(makeAgent());
  await createRun(makeRun("r1", "s3", "handover", "2026-12-19T03:01:00.000Z"));
  await createRun(makeRun("r2", "s3", "plan", "2026-12-19T03:02:00.000Z"));
  await createRun(makeRun("r3", "s3", "handover", "2026-12-19T03:03:00.000Z"));

  const page1 = await loadSessionHistoryPage({ limit: 2, offset: 0, runsPerSession: 2 });
  assertEquals(page1.totalSessions, 3);
  assertEquals(page1.hasMore, true);
  assertEquals(page1.nextOffset, 2);
  assertEquals(page1.entries.map((e) => e.session.id), ["s3", "s2"]);
  assertEquals(page1.entries[0]?.runs.map((r) => r.id), ["r3", "r2"]);
  assertEquals(page1.entries[0]?.runs[1]?.deliveryMode, "plan");
  assertEquals(page1.entries[0]?.nextRunCursor !== undefined, true);

  const moreRuns = await loadMoreRunsForSession("s3", page1.entries[0]!.nextRunCursor!, 5);
  assertEquals(moreRuns.items.map((r) => r.id), ["r1"]);

  const page2 = await loadSessionHistoryPage({
    limit: 2,
    offset: page1.nextOffset,
    runsPerSession: 2,
  });
  assertEquals(page2.hasMore, false);
  assertEquals(page2.entries.map((e) => e.session.id), ["s1"]);
});

Deno.test("loadRunDetail preserves targetSnapshot after agent soft-delete", async () => {
  await resetDb();
  const db = await openStore();
  try {
    await putSession(db, makeSession("s1", "Header Bugs", "2026-12-19T01:00:00.000Z", null));
  } finally {
    db.close();
  }
  await putAgent(makeAgent());
  const run = makeRun("r1", "s1", "handover", "2026-12-19T01:05:00.000Z");
  await createRun(run);
  await appendRunEvent(
    "r1",
    {
      kind: "status-update",
      payloadJson: JSON.stringify({
        statusUpdate: {
          taskId: "task-r1",
          status: { state: "TASK_STATE_COMPLETED", message: { parts: [{ text: "Fixed." }] } },
        },
      }),
      receivedAt: "2026-12-19T01:05:01.000Z",
    },
    run,
  );
  await softDeleteAgent("agent-1");

  const detail = await loadRunDetail("r1");
  assertEquals(detail !== null, true);
  assertEquals(detail?.run.targetSnapshot.displayName, "Reviewer Agent");
  assertEquals(detail?.output.statusMessages, ["Fixed."]);
  assertEquals(await loadRunDetail("missing"), null);
});

Deno.test("deleteHistoricalSession aborts active stream, cascades runs/events, preserves agent", async () => {
  await resetDb();
  const db = await openStore();
  try {
    await putSession(db, makeSession("s1", "Delete Me", "2026-12-19T01:00:00.000Z", null));
  } finally {
    db.close();
  }
  await putAgent(makeAgent());
  const run = makeRun("r1", "s1", "plan", "2026-12-19T01:02:00.000Z");
  await createRun(run);
  await appendRunEvent(
    "r1",
    {
      kind: "message",
      payloadJson: JSON.stringify({ message: { parts: [{ text: "Ok" }] } }),
      receivedAt: "2026-12-19T01:02:01.000Z",
    },
    run,
  );

  let aborted = false;
  await deleteHistoricalSession("s1", () => {
    aborted = true;
  });
  assertEquals(aborted, true);
  assertEquals(await loadRunDetail("r1"), null);
  assertEquals((await listRunEvents("r1")).events.length, 0);
  assertEquals((await getAgent("agent-1"))?.displayName, "Reviewer Agent");
  const after = await loadSessionHistoryPage();
  assertEquals(after.totalSessions, 0);
});
