/// <reference lib="dom" />
import { assertEquals, assertRejects } from "@std/assert";
import type { StorageArea, StorageItems } from "../../browser.ts";
import type { AgentProfile } from "../types.ts";
import { createCredentialVault } from "./credential-vault.ts";
import {
  createAuthenticatedFetch,
  createBearerAuthStrategy,
  createHeaderApiKeyAuthStrategy,
  isAllowedApiKeyHeaderName,
} from "./header-auth.ts";

function fakeStorage(): StorageArea {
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

const profile: AgentProfile = {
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
};

Deno.test("isAllowedApiKeyHeaderName - rejects forbidden, reserved, and hop-by-hop headers", () => {
  assertEquals(isAllowedApiKeyHeaderName("X-API-Key"), true);
  assertEquals(isAllowedApiKeyHeaderName("Authorization"), false);
  assertEquals(isAllowedApiKeyHeaderName("Cookie"), false);
  assertEquals(isAllowedApiKeyHeaderName("Host"), false);
  assertEquals(isAllowedApiKeyHeaderName("A2A-Version"), false);
  assertEquals(isAllowedApiKeyHeaderName("Sec-Fetch-Mode"), false);
  assertEquals(isAllowedApiKeyHeaderName("Proxy-Authorization"), false);
  assertEquals(isAllowedApiKeyHeaderName("Bad Header"), false);
});

Deno.test("header auth strategies - prepare Bearer and API key contributions without leaking values", async () => {
  const vault = createCredentialVault(fakeStorage());
  const bearer = createBearerAuthStrategy(vault);
  const apiKey = createHeaderApiKeyAuthStrategy(vault);

  assertEquals(bearer.supports({ httpAuthSecurityScheme: { scheme: "bearer" } }), true);
  assertEquals(bearer.supports({ httpAuthSecurityScheme: { scheme: "Basic" } }), false);
  assertEquals(
    apiKey.supports({ apiKeySecurityScheme: { location: "header", name: "X-API-Key" } }),
    true,
  );
  assertEquals(
    apiKey.supports({ apiKeySecurityScheme: { location: "header", name: "Cookie" } }),
    false,
  );

  await assertRejects(() => bearer.prepare(profile, "b1"), Error, "Missing Bearer credential");

  await vault.setCredential(
    {
      agentId: "a1",
      schemeName: "b1",
      securityRevision: "rev-1",
      origin: "https://agent.example",
    },
    { kind: "bearer", token: "tok-1" },
  );
  await vault.setCredential(
    {
      agentId: "a1",
      schemeName: "k1",
      securityRevision: "rev-1",
      origin: "https://agent.example",
    },
    { kind: "api-key-header", headerName: "X-API-Key", value: "key-1" },
  );

  assertEquals(await bearer.prepare(profile, "b1"), [
    { kind: "headers", values: { Authorization: "Bearer tok-1" } },
  ]);
  assertEquals(await apiKey.prepare(profile, "k1"), [
    { kind: "headers", values: { "X-API-Key": "key-1" } },
  ]);
});

Deno.test("createAuthenticatedFetch - refreshes once on 401, never retries 403, rejects redirects", async () => {
  const seenAuth: Array<string | null> = [];
  let calls = 0;
  const authFetch = createAuthenticatedFetch({
    fetchImpl: (input) => {
      calls += 1;
      seenAuth.push((input as Request).headers.get("authorization"));
      if (calls === 1) {
        return Promise.resolve(
          new Response("unauthorized", {
            status: 401,
            headers: { "www-authenticate": 'Bearer realm="a2a"' },
          }),
        );
      }
      return Promise.resolve(new Response("ok", { status: 200 }));
    },
    getHeaders: ({ isRefresh }) =>
      Promise.resolve({ Authorization: isRefresh ? "Bearer fresh" : "Bearer stale" }),
  });

  const res = await authFetch("https://agent.example/rpc", { method: "POST", body: "{}" });
  assertEquals(res.status, 200);
  assertEquals(seenAuth, ["Bearer stale", "Bearer fresh"]);

  let forbiddenCalls = 0;
  const forbiddenFetch = createAuthenticatedFetch({
    fetchImpl: () => {
      forbiddenCalls += 1;
      return Promise.resolve(new Response("forbidden", { status: 403 }));
    },
    getHeaders: () => Promise.resolve({ Authorization: "Bearer valid" }),
  });
  const fRes = await forbiddenFetch("https://agent.example/rpc");
  assertEquals(fRes.status, 403);
  assertEquals(forbiddenCalls, 1);

  const redirectFetch = createAuthenticatedFetch({
    fetchImpl: () =>
      Promise.resolve(
        new Response(null, { status: 302, headers: { location: "https://other.example" } }),
      ),
    getHeaders: () => Promise.resolve({ Authorization: "Bearer secret-do-not-leak" }),
  });
  await assertRejects(
    () => redirectFetch("https://agent.example/rpc"),
    Error,
    "refused redirect",
  );
});
