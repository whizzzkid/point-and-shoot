/// <reference lib="dom" />
import "fake-indexeddb/auto";

import { assertEquals } from "@std/assert";
import { putAgent, softDeleteAgent } from "../shared/a2a/agent-repository.ts";
import type { AgentProfile } from "../shared/a2a/types.ts";
import type { BrowserShim, StorageItems } from "../shared/browser.ts";
import {
  LIST_AGENT_TARGETS_MESSAGE,
  OPEN_AGENTS_SETTINGS_MESSAGE,
  OPEN_PLAN_FOR_AGENT_MESSAGE,
  PENDING_AGENT_TARGET_SESSION_KEY,
} from "../shared/messages.ts";
import { DB_NAME } from "../shared/store.ts";
import { registerAgentTargetHandlers } from "./agents.ts";

function resetDb(): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function makeFakeBrowser() {
  const sessionData = new Map<string, unknown>();
  const listeners: Array<
    (
      message: unknown,
      sender: { readonly tab?: { readonly id?: number } },
      sendResponse: (response?: unknown) => void,
    ) => boolean | void
  > = [];
  let openedPanelTabId: number | undefined;
  let openedOptions = false;

  const browser = {
    storage: {
      session: {
        get(keys?: string | readonly string[] | null) {
          const out: StorageItems = {};
          if (keys === null || keys === undefined) {
            for (const [k, v] of sessionData.entries()) out[k] = v;
            return Promise.resolve(out);
          }
          for (const k of typeof keys === "string" ? [keys] : keys) {
            if (sessionData.has(k)) out[k] = sessionData.get(k);
          }
          return Promise.resolve(out);
        },
        set(items: StorageItems) {
          for (const [k, v] of Object.entries(items)) sessionData.set(k, v);
          return Promise.resolve();
        },
        remove(keys: string | readonly string[]) {
          for (const k of typeof keys === "string" ? [keys] : keys) sessionData.delete(k);
          return Promise.resolve();
        },
      },
    },
    runtime: {
      openOptionsPage: () => {
        openedOptions = true;
        return Promise.resolve();
      },
      onMessage: {
        addListener: (fn: (typeof listeners)[number]) => listeners.push(fn),
        removeListener: (fn: (typeof listeners)[number]) => {
          const i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        },
      },
    },
    openPanel: (tabId?: number) => {
      openedPanelTabId = tabId;
      return Promise.resolve();
    },
  } as unknown as BrowserShim;

  const dispatch = (message: unknown, tabId = 7): Promise<unknown> =>
    new Promise((resolve) => {
      const handled = listeners[0]?.(message, { tab: { id: tabId } }, resolve);
      if (!handled) resolve(undefined);
    });

  return {
    browser,
    dispatch,
    sessionData,
    getOpenedPanelTabId: () => openedPanelTabId,
    getOpenedOptions: () => openedOptions,
  };
}

const sampleProfile: AgentProfile = {
  id: "a1",
  cardUrl: "https://agent.example/.well-known/agent-card.json",
  displayName: "Local Fixer",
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
};

Deno.test("background agents handler - lists non-secret summaries, validates target id, and opens options", async () => {
  await resetDb();
  await putAgent(sampleProfile);
  const fake = makeFakeBrowser();
  registerAgentTargetHandlers(fake.browser);
  try {
    const listed = await fake.dispatch(LIST_AGENT_TARGETS_MESSAGE) as {
      ok: boolean;
      targets: Array<{ id: string; name: string; isDefault: boolean; authentication: string }>;
    };
    assertEquals(listed.ok, true);
    assertEquals(listed.targets.length, 1);
    assertEquals(listed.targets[0]?.name, "Local Fixer");
    assertEquals(listed.targets[0]?.authentication, "connected");

    // Valid target sets pending session key and opens panel for sender tab.
    await fake.dispatch({ type: OPEN_PLAN_FOR_AGENT_MESSAGE, agentId: "a1" }, 42);
    assertEquals(fake.sessionData.get(PENDING_AGENT_TARGET_SESSION_KEY), "a1");
    assertEquals(fake.getOpenedPanelTabId(), 42);

    // Deleted or unknown target clears pending session key.
    await softDeleteAgent("a1");
    await fake.dispatch({ type: OPEN_PLAN_FOR_AGENT_MESSAGE, agentId: "a1" }, 42);
    assertEquals(fake.sessionData.has(PENDING_AGENT_TARGET_SESSION_KEY), false);

    // Manage agents opens options page.
    await fake.dispatch(OPEN_AGENTS_SETTINGS_MESSAGE);
    assertEquals(fake.getOpenedOptions(), true);
  } finally {
    await resetDb();
  }
});
