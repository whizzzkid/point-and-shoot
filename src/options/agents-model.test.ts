/// <reference lib="dom" />
import "fake-indexeddb/auto";

import { assertEquals } from "@std/assert";
import type { BrowserShim, StorageArea, StorageItems } from "../shared/browser.ts";
import { DB_NAME } from "../shared/store.ts";
import { createAgentsController } from "./agents-model.ts";

function resetDb(): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function fakeSessionStorage(): StorageArea {
  const data = new Map<string, unknown>();
  return {
    get(keys) {
      const out: StorageItems = {};
      if (keys === null || keys === undefined) {
        for (const [k, v] of data.entries()) out[k] = v;
        return Promise.resolve(out);
      }
      for (const k of typeof keys === "string" ? [keys] : keys) {
        if (data.has(k)) out[k] = data.get(k);
      }
      return Promise.resolve(out);
    },
    set(items) {
      for (const [k, v] of Object.entries(items)) data.set(k, v);
      return Promise.resolve();
    },
    remove(keys) {
      for (const k of typeof keys === "string" ? [keys] : keys) data.delete(k);
      return Promise.resolve();
    },
  };
}

function fakePermissions(allow = true): {
  permissions: BrowserShim["permissions"];
  granted: Set<string>;
  removed: string[];
} {
  const granted = new Set<string>();
  const removed: string[] = [];
  const permissions: BrowserShim["permissions"] = {
    engine: "chrome",
    contains: (req) => Promise.resolve((req.origins ?? []).every((o) => granted.has(o))),
    request: (req) => {
      if (!allow) return Promise.resolve(false);
      for (const o of req.origins ?? []) granted.add(o);
      return Promise.resolve(true);
    },
    remove: (req) => {
      for (const o of req.origins ?? []) {
        granted.delete(o);
        removed.push(o);
      }
      return Promise.resolve(true);
    },
  };
  return { permissions, granted, removed };
}

function cardResponse(card: Record<string, unknown>, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(card), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });
}

Deno.test("agents controller - adds local & remote agents, connects Bearer, refreshes, and removes cleanly", async () => {
  await resetDb();
  const perms = fakePermissions(true);
  const storage = fakeSessionStorage();
  let cardVersion = 1;

  const controller = createAgentsController({
    permissions: perms.permissions,
    sessionStorage: storage,
    fetchImpl: (input) => {
      const url = (input as Request).url;
      if (url.startsWith("http://localhost:8080")) {
        return Promise.resolve(
          cardResponse(
            {
              name: "Local Agent",
              version: "1.0.0",
              capabilities: { streaming: true },
              supportedInterfaces: [
                {
                  url: "http://localhost:8080/rpc",
                  protocolBinding: "JSONRPC",
                  protocolVersion: "1.0",
                },
              ],
              securitySchemes: {
                bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } },
              },
              securityRequirements: cardVersion === 1
                ? [{ schemes: { bearer: { list: [] } } }]
                : [{ schemes: { bearer: { list: ["write"] } } }],
            },
            { etag: `"v${cardVersion}"` },
          ),
        );
      }
      return Promise.resolve(
        cardResponse({
          name: "Remote Agent",
          version: "1.0.0",
          capabilities: { streaming: false },
          supportedInterfaces: [
            {
              url: "https://runner.example.com/a2a",
              protocolBinding: "HTTP+JSON",
              protocolVersion: "1.0",
            },
          ],
        }),
      );
    },
  });

  // Add local agent requiring Bearer auth.
  const addLocal = await controller.beginAddAgent("http://localhost:8080");
  assertEquals(addLocal.status, "needs-credentials");
  const localAgents = await controller.loadAgents();
  assertEquals(localAgents.length, 1);
  assertEquals(localAgents[0]?.profile.isDefault, true);
  assertEquals(localAgents[0]?.authStatus, "required");

  const localId = localAgents[0]!.profile.id;
  await controller.connectHeaderCredential(localId, "bearer", "tok-abc");
  assertEquals((await controller.loadAgents())[0]?.authStatus, "connected");

  // Refresh into changed security revision clears credentials.
  cardVersion = 2;
  const refreshed = await controller.refreshAgent(localId);
  assertEquals(refreshed, { status: "updated", securityRevisionChanged: true });
  assertEquals((await controller.loadAgents())[0]?.authStatus, "required");

  // Add multi-origin remote agent stops for explicit second grant.
  const addRemote = await controller.beginAddAgent("https://remote.example.com");
  assertEquals(addRemote.status, "needs-interface-origin");
  if (addRemote.status === "needs-interface-origin") {
    const done = await controller.grantAdditionalOrigin(addRemote.pending);
    assertEquals(done.status, "idle");
  }
  assertEquals((await controller.loadAgents()).length, 2);

  // Removing local agent revokes its origin pattern.
  await controller.removeAgent(localId);
  assertEquals(perms.removed.includes("http://localhost:8080/*"), true);
  assertEquals((await controller.loadAgents()).length, 1);
  await resetDb();
});

Deno.test("agents controller - denies permission cleanly and preserves shared origins on remove", async () => {
  await resetDb();
  const denied = fakePermissions(false);
  const cDenied = createAgentsController({
    permissions: denied.permissions,
    sessionStorage: fakeSessionStorage(),
  });
  assertEquals((await cDenied.beginAddAgent("https://nope.example.com")).status, "failed");
  assertEquals((await cDenied.loadAgents()).length, 0);

  const perms = fakePermissions(true);
  const controller = createAgentsController({
    permissions: perms.permissions,
    sessionStorage: fakeSessionStorage(),
    fetchImpl: (input) => {
      const url = (input as Request).url;
      const name = url.includes("/one/") ? "One" : "Two";
      return Promise.resolve(
        cardResponse({
          name,
          version: "1.0.0",
          supportedInterfaces: [
            {
              url: "https://shared.example.com/rpc",
              protocolBinding: "JSONRPC",
              protocolVersion: "1.0",
            },
          ],
        }),
      );
    },
  });

  await controller.beginAddAgent("https://shared.example.com/one/card.json");
  await controller.beginAddAgent("https://shared.example.com/two/card.json");
  const list = await controller.loadAgents();
  assertEquals(list.length, 2);

  await controller.removeAgent(list[0]!.profile.id);
  assertEquals(perms.removed.length, 0);

  const remaining = await controller.loadAgents();
  await controller.removeAgent(remaining[0]!.profile.id);
  assertEquals(perms.removed, ["https://shared.example.com/*"]);
  await resetDb();
});
