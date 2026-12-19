/// <reference lib="dom" />
import "fake-indexeddb/auto";

import { assertEquals } from "@std/assert";
import { getAgent, putAgent } from "../../src/shared/a2a/agent-repository.ts";
import { createCredentialVault } from "../../src/shared/a2a/auth/credential-vault.ts";
import { discoverAgent } from "../../src/shared/a2a/discovery.ts";
import { listRunEvents } from "../../src/shared/a2a/run-repository.ts";
import type { BrowserShim, StorageArea } from "../../src/shared/browser.ts";
import { SCHEMA_VERSION } from "../../src/shared/schema.ts";
import { DB_NAME, openStore, putSession } from "../../src/shared/store.ts";
import { createSidePanelAgentController } from "../../src/sidepanel/agent-run-controller.ts";
import {
  deleteHistoricalSession,
  loadRunDetail,
  loadSessionHistoryPage,
} from "../../src/sidepanel/history-model.ts";
import {
  A2A_FIXTURE_TASK_ID,
  A2A_FIXTURE_TOKEN,
  startA2AFixtureServer,
} from "../fixtures/a2a/server.ts";

function resetDb(): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function createMemoryStorage(): StorageArea {
  const map = new Map<string, unknown>();
  return {
    get(keys) {
      if (keys === null || keys === undefined) {
        return Promise.resolve(Object.fromEntries(map.entries()));
      }
      const list = typeof keys === "string"
        ? [keys]
        : Array.isArray(keys)
        ? keys
        : Object.keys(keys);
      const result: Record<string, unknown> = {};
      for (const key of list) {
        if (map.has(key)) result[key] = map.get(key);
      }
      return Promise.resolve(result);
    },
    set(items) {
      for (const [k, v] of Object.entries(items)) map.set(k, v);
      return Promise.resolve();
    },
    remove(keys) {
      const list = typeof keys === "string" ? [keys] : keys;
      for (const key of list) map.delete(key);
      return Promise.resolve();
    },
  };
}

function createAllowPermissions(): BrowserShim["permissions"] {
  return {
    engine: "chrome",
    contains() {
      return Promise.resolve(true);
    },
    request() {
      return Promise.resolve(true);
    },
    remove() {
      return Promise.resolve(true);
    },
  };
}

Deno.test("A2A delivery E2E against two-origin fixture server: handover, plan reconnect, history, and cascading delete", async () => {
  await resetDb();
  const server = startA2AFixtureServer();
  try {
    const db = await openStore();
    try {
      await putSession(db, {
        schemaVersion: SCHEMA_VERSION,
        id: "sess-e2e",
        name: "Checkout Flow Review",
        domain: "127.0.0.1",
        createdAt: "2026-12-19T12:00:00.000Z",
        endedAt: null,
        pausedAt: null,
        notes: [],
      });
    } finally {
      db.close();
    }

    // 1. Discover public Agent Card across two distinct loopback origins.
    const discovered = await discoverAgent({
      cardUrl: server.cardUrl,
      signal: AbortSignal.timeout(5_000),
      grantedOrigins: new Set([server.cardOrigin]),
    });
    assertEquals(discovered.additionalOrigins.length, 1);
    assertEquals(discovered.additionalOrigins[0]?.origin, server.interfaceOrigin);

    const profile = { ...discovered.profile, isDefault: true };
    await putAgent(profile);

    // 2. Store Bearer token in the session-only credential vault.
    const sessionStorage = createMemoryStorage();
    const vault = createCredentialVault(sessionStorage);
    await vault.setCredential(
      {
        agentId: profile.id,
        schemeName: "bearer",
        securityRevision: profile.securityRevision,
        origin: server.interfaceOrigin,
      },
      { kind: "bearer", token: A2A_FIXTURE_TOKEN },
    );

    // 3. Single-note handover streaming to completion against the live fixture.
    const controller = createSidePanelAgentController({
      permissions: createAllowPermissions(),
      sessionStorage,
      openOptionsPage: () => Promise.resolve(),
    });

    const handoverRun = await controller.send({
      sessionId: "sess-e2e",
      agentId: profile.id,
      deliveryMode: "handover",
      selectedNoteIds: ["note-1"],
      requestText: "# Single Note Handover\n\nButton alignment is off.",
      onUpdate: () => undefined,
    });
    assertEquals(handoverRun.deliveryMode, "handover");
    assertEquals(handoverRun.taskId, A2A_FIXTURE_TASK_ID);
    assertEquals(handoverRun.taskState, "TASK_STATE_COMPLETED");
    assertEquals(handoverRun.connectionState, "settled");

    const handoverDetail = await loadRunDetail(handoverRun.id);
    assertEquals(handoverDetail?.output.artifacts[0]?.text, "browser stream delivered");
    const handoverEvents = await listRunEvents(handoverRun.id);
    assertEquals(handoverEvents.events.length, 4);

    // 4. Compiled plan delivery that disconnects after working, then reconciles via SubscribeToTask.
    let disconnectOnce = true;
    const disconnectingFetch: typeof fetch = (input, init) => {
      const req = input instanceof Request && init === undefined ? input : new Request(input, init);
      if (disconnectOnce) {
        disconnectOnce = false;
        const headers = new Headers(req.headers);
        headers.set("X-Fixture-Disconnect", "after-status");
        return fetch(new Request(req, { headers }));
      }
      return fetch(req);
    };
    const planController = createSidePanelAgentController({
      permissions: createAllowPermissions(),
      sessionStorage,
      openOptionsPage: () => Promise.resolve(),
      fetchImpl: disconnectingFetch,
    });

    const interruptedRun = await planController.send({
      sessionId: "sess-e2e",
      agentId: profile.id,
      deliveryMode: "plan",
      selectedNoteIds: ["note-1", "note-2"],
      requestText: "# Compiled Plan\n\nFix header and footer spacing.",
      onUpdate: () => undefined,
    });
    assertEquals(interruptedRun.deliveryMode, "plan");
    assertEquals(interruptedRun.taskId, A2A_FIXTURE_TASK_ID);
    assertEquals(interruptedRun.taskState, "TASK_STATE_WORKING");
    assertEquals(interruptedRun.connectionState, "disconnected");

    const resumedRun = await planController.reconcile(interruptedRun, () => undefined);
    assertEquals(resumedRun.taskState, "TASK_STATE_COMPLETED");
    assertEquals(resumedRun.connectionState, "settled");
    const resumedDetail = await loadRunDetail(resumedRun.id);
    assertEquals(resumedDetail?.output.artifacts[0]?.text, "browser stream delivered");

    // 5. History lists both runs; cascading delete removes session, runs, and events while keeping agent.
    const page = await loadSessionHistoryPage({ limit: 10, offset: 0, runsPerSession: 10 });
    assertEquals(page.totalSessions, 1);
    assertEquals(page.entries[0]?.runs.length, 2);

    await deleteHistoricalSession("sess-e2e", () => controller.abort());
    assertEquals((await loadSessionHistoryPage()).totalSessions, 0);
    assertEquals(await loadRunDetail(handoverRun.id), null);
    assertEquals(await loadRunDetail(resumedRun.id), null);
    assertEquals((await listRunEvents(handoverRun.id)).events.length, 0);
    assertEquals((await getAgent(profile.id))?.displayName, profile.displayName);
  } finally {
    await server.close();
  }
});
