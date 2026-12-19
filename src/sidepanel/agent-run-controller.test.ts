/// <reference lib="dom" />
import "fake-indexeddb/auto";

import { assertEquals, assertRejects } from "@std/assert";
import { putAgent } from "../shared/a2a/agent-repository.ts";
import { createCredentialVault } from "../shared/a2a/auth/credential-vault.ts";
import { computeSecurityRevision } from "../shared/a2a/discovery.ts";
import { getRun, listRunEvents } from "../shared/a2a/run-repository.ts";
import type { AgentProfile } from "../shared/a2a/types.ts";
import type { BrowserShim, StorageArea } from "../shared/browser.ts";
import { PENDING_AGENT_TARGET_SESSION_KEY } from "../shared/messages.ts";
import { DB_NAME } from "../shared/store.ts";
import { createSidePanelAgentController, type SidePanelRunUpdate } from "./agent-run-controller.ts";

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

async function makeProfile(
  card: Record<string, unknown>,
  overrides: Partial<AgentProfile> = {},
): Promise<AgentProfile> {
  const selectedInterfaceUrl = overrides.selectedInterfaceUrl ?? "https://agent.example/rpc";
  const origin = new URL(selectedInterfaceUrl).origin;
  return {
    id: "agent-1",
    cardUrl: "https://agent.example/.well-known/agent-card.json",
    displayName: "Fixture Agent",
    selectedInterfaceUrl,
    protocolBinding: "JSONRPC",
    protocolVersion: "1.0",
    securityRevision: await computeSecurityRevision(card, origin),
    streaming: false,
    defaultInputModes: ["text/markdown"],
    defaultOutputModes: ["text/plain"],
    isDefault: true,
    publicCardJson: JSON.stringify(card),
    cache: {},
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    ...overrides,
  };
}

Deno.test("loadTargets returns active profiles and consumes pending target once", async () => {
  await resetDb();
  const card = { name: "Fixture Agent", version: "1.0" };
  await putAgent(await makeProfile(card));
  const sessionStorage = createMemoryStorage();
  await sessionStorage.set({ [PENDING_AGENT_TARGET_SESSION_KEY]: "agent-1" });

  const controller = createSidePanelAgentController({
    permissions: createAllowPermissions(),
    sessionStorage,
    openOptionsPage: () => Promise.resolve(),
  });

  const first = await controller.loadTargets();
  assertEquals(first.items.length, 1);
  assertEquals(first.items[0]?.authStatus, "connected");
  assertEquals(first.pendingAgentId, "agent-1");

  const second = await controller.loadTargets();
  assertEquals(second.pendingAgentId, undefined);
});

Deno.test("send supports both plan and handover delivery modes with Bearer auth", async () => {
  await resetDb();
  const card = {
    name: "Bearer Agent",
    version: "1.0",
    securitySchemes: {
      bearerAuth: { httpAuthSecurityScheme: { scheme: "bearer" } },
    },
    securityRequirements: [{ schemes: { bearerAuth: { list: [] } } }],
  };
  const profile = await makeProfile(card);
  await putAgent(profile);

  const sessionStorage = createMemoryStorage();
  const vault = createCredentialVault(sessionStorage);
  await vault.setCredential(
    {
      agentId: profile.id,
      schemeName: "bearerAuth",
      securityRevision: profile.securityRevision,
      origin: "https://agent.example",
    },
    { kind: "bearer", token: "secret-token" },
  );

  const authHeaders: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    authHeaders.push(req.headers.get("authorization") ?? "");
    const body = await req.json() as { id?: string };
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id ?? "1",
        result: {
          task: {
            id: "task-123",
            contextId: "ctx-1",
            status: {
              state: "TASK_STATE_COMPLETED",
              message: {
                role: "ROLE_AGENT",
                messageId: "m-agent",
                parts: [{ text: "All fixed." }],
              },
            },
          },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const controller = createSidePanelAgentController({
    permissions: createAllowPermissions(),
    sessionStorage,
    openOptionsPage: () => Promise.resolve(),
    fetchImpl,
  });

  const planUpdates: SidePanelRunUpdate[] = [];
  const planRun = await controller.send({
    sessionId: "sess-1",
    agentId: "agent-1",
    deliveryMode: "plan",
    selectedNoteIds: ["n1", "n2"],
    requestText: "# Compiled Plan",
    onUpdate: (u) => planUpdates.push(u),
  });
  assertEquals(planRun.deliveryMode, "plan");
  assertEquals(planRun.selectedNoteIds, ["n1", "n2"]);
  assertEquals(planRun.taskState, "TASK_STATE_COMPLETED");
  assertEquals(planRun.connectionState, "settled");
  assertEquals(planUpdates.at(-1)?.output.statusMessages, ["All fixed."]);

  const handoverRun = await controller.send({
    sessionId: "sess-1",
    agentId: "agent-1",
    deliveryMode: "handover",
    selectedNoteIds: ["n1"],
    requestText: "# Single Note",
    onUpdate: () => undefined,
  });
  assertEquals(handoverRun.deliveryMode, "handover");
  assertEquals(handoverRun.selectedNoteIds, ["n1"]);
  assertEquals(authHeaders, ["Bearer secret-token", "Bearer secret-token"]);

  const events = await listRunEvents(planRun.id);
  assertEquals(events.events.length, 1);
});

Deno.test("reconcile resumes a nonterminal run via GetTask fallback", async () => {
  await resetDb();
  const card = { name: "Task Agent", version: "1.0" };
  const profile = await makeProfile(card, { streaming: false });
  await putAgent(profile);

  const sessionStorage = createMemoryStorage();
  let callCount = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    callCount += 1;
    const req = input instanceof Request ? input : new Request(input, init);
    const body = await req.json() as { id?: string; method?: string };
    if (callCount === 1) {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id ?? "1",
          result: {
            task: {
              id: "task-9",
              status: { state: "TASK_STATE_WORKING", message: { parts: [{ text: "Working..." }] } },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id ?? "2",
        result: {
          id: "task-9",
          status: { state: "TASK_STATE_COMPLETED", message: { parts: [{ text: "Done." }] } },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const controller = createSidePanelAgentController({
    permissions: createAllowPermissions(),
    sessionStorage,
    openOptionsPage: () => Promise.resolve(),
    fetchImpl,
  });

  const initial = await controller.send({
    sessionId: "sess-1",
    agentId: "agent-1",
    deliveryMode: "handover",
    selectedNoteIds: ["n1"],
    requestText: "Check spacing",
    onUpdate: () => undefined,
  });
  assertEquals(initial.taskState, "TASK_STATE_WORKING");
  assertEquals(initial.connectionState, "disconnected");

  const updates: SidePanelRunUpdate[] = [];
  const reconciled = await controller.reconcile(initial, (u) => updates.push(u));
  assertEquals(reconciled.taskState, "TASK_STATE_COMPLETED");
  assertEquals(reconciled.connectionState, "settled");
  assertEquals(updates.at(-1)?.output.statusMessages, ["Working...", "Done."]);
  assertEquals((await getRun(initial.id))?.taskState, "TASK_STATE_COMPLETED");
});

Deno.test("abort cancels an in-flight request cleanly and rejects missing agent", async () => {
  await resetDb();
  const card = { name: "Slow Agent", version: "1.0" };
  await putAgent(await makeProfile(card));
  const sessionStorage = createMemoryStorage();

  let abortFired = false;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const fetchImpl: typeof fetch = async (input, init) => {
    const signal = input instanceof Request ? input.signal : init?.signal;
    markStarted();
    return await new Promise<Response>((_resolve, reject) => {
      if (signal?.aborted) {
        abortFired = true;
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      signal?.addEventListener("abort", () => {
        abortFired = true;
        reject(new DOMException("Aborted", "AbortError"));
      });
    });
  };

  const controller = createSidePanelAgentController({
    permissions: createAllowPermissions(),
    sessionStorage,
    openOptionsPage: () => Promise.resolve(),
    fetchImpl,
  });

  await assertRejects(
    () =>
      controller.send({
        sessionId: "sess-1",
        agentId: "missing",
        deliveryMode: "plan",
        selectedNoteIds: ["n1"],
        requestText: "Hi",
        onUpdate: () => undefined,
      }),
    Error,
    "no longer available",
  );

  const pending = controller.send({
    sessionId: "sess-1",
    agentId: "agent-1",
    deliveryMode: "handover",
    selectedNoteIds: ["n1"],
    requestText: "Hang",
    onUpdate: () => undefined,
  });
  await started;
  controller.abort();
  const result = await pending;
  assertEquals(abortFired, true);
  assertEquals(result.connectionState, "delivery-unknown");
  assertEquals(result.errorCategory, "aborted");
});
