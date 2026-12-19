import { assertEquals, assertRejects } from "@std/assert";
import type { StorageArea, StorageItems } from "../../browser.ts";
import { createCredentialVault } from "./credential-vault.ts";

function fakeSessionStorage(): { area: StorageArea; data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  const area: StorageArea = {
    get(keys) {
      const out: StorageItems = {};
      if (keys === null || keys === undefined) {
        for (const [k, v] of data.entries()) out[k] = v;
        return Promise.resolve(out);
      }
      const list = typeof keys === "string" ? [keys] : keys;
      for (const k of list) {
        if (data.has(k)) out[k] = data.get(k);
      }
      return Promise.resolve(out);
    },
    set(items) {
      for (const [k, v] of Object.entries(items)) data.set(k, v);
      return Promise.resolve();
    },
    remove(keys) {
      const list = typeof keys === "string" ? [keys] : keys;
      for (const k of list) data.delete(k);
      return Promise.resolve();
    },
  };
  return { area, data };
}

Deno.test("credential vault - binds credentials to agentId, securityRevision, schemeName, and origin", async () => {
  const { area } = fakeSessionStorage();
  const vault = createCredentialVault(area, () => "2026-12-19T00:00:00.000Z");
  const key = {
    agentId: "agent-1",
    schemeName: "bearer",
    securityRevision: "rev-1",
    origin: "https://agent.example.com",
  };

  await vault.setCredential(key, { kind: "bearer", token: "secret-token-123" });
  assertEquals(await vault.hasCredential(key), true);
  assertEquals((await vault.getCredential(key))?.payload, {
    kind: "bearer",
    token: "secret-token-123",
  });

  // Mismatched revision or origin yields null.
  assertEquals(await vault.getCredential({ ...key, securityRevision: "rev-2" }), null);
  assertEquals(await vault.getCredential({ ...key, origin: "https://other.example.com" }), null);
});

Deno.test("credential vault - clears one agent or all without leaking secrets in errors", async () => {
  const { area, data } = fakeSessionStorage();
  data.set("unrelated:key", "keep-me");
  const vault = createCredentialVault(area);

  const a1 = {
    agentId: "a1",
    schemeName: "apiKey",
    securityRevision: "r1",
    origin: "https://a1.example",
  };
  const a2 = {
    agentId: "a2",
    schemeName: "bearer",
    securityRevision: "r1",
    origin: "https://a2.example",
  };
  await vault.setCredential(a1, { kind: "api-key-header", headerName: "X-API-Key", value: "k1" });
  await vault.setCredential(a2, { kind: "bearer", token: "t2" });

  await vault.clearAgentCredentials("a1");
  assertEquals(await vault.hasCredential(a1), false);
  assertEquals(await vault.hasCredential(a2), true);
  assertEquals(data.get("unrelated:key"), "keep-me");

  await vault.clearAllCredentials();
  assertEquals(await vault.hasCredential(a2), false);
  assertEquals(data.get("unrelated:key"), "keep-me");

  await assertRejects(
    () => vault.setCredential(a1, { kind: "bearer", token: "   " }),
    Error,
    "non-empty",
  );
});
