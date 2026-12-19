import { assertEquals, assertThrows } from "@std/assert";
import type { AgentCard } from "../client/mod.ts";
import type { AuthStrategy } from "../types.ts";
import {
  composeAuthContributions,
  computeRequirementFingerprint,
  evaluateSecurityRequirements,
} from "./strategy-registry.ts";

const bearerStrategy: AuthStrategy = {
  supports: (scheme) => scheme.httpAuthSecurityScheme?.scheme?.toLowerCase() === "bearer",
  prepare: () => Promise.resolve([]),
};

const apiKeyStrategy: AuthStrategy = {
  supports: (scheme) => scheme.apiKeySecurityScheme?.location === "header",
  prepare: () => Promise.resolve([]),
};

Deno.test("evaluateSecurityRequirements - handles no-auth, single ready, missing creds, selection, and unsupported", () => {
  const noAuth = evaluateSecurityRequirements({}, [bearerStrategy], () => false);
  assertEquals(noAuth.status, "no-auth");

  const singleCard: AgentCard = {
    securitySchemes: {
      bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } },
    },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
  };
  assertEquals(
    evaluateSecurityRequirements(singleCard, [bearerStrategy], () => false).status,
    "needs-credentials",
  );
  assertEquals(
    evaluateSecurityRequirements(singleCard, [bearerStrategy], () => true).status,
    "ready",
  );

  const multiCard: AgentCard = {
    securitySchemes: {
      bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } },
      key: { apiKeySecurityScheme: { location: "header", name: "X-API-Key" } },
    },
    securityRequirements: [
      { schemes: { bearer: { list: [] } } },
      { schemes: { key: { list: [] } } },
    ],
  };
  assertEquals(
    evaluateSecurityRequirements(multiCard, [bearerStrategy, apiKeyStrategy], () => true).status,
    "needs-selection",
  );
  const chosenFp = computeRequirementFingerprint({ schemes: { key: { list: [] } } });
  const selected = evaluateSecurityRequirements(
    multiCard,
    [bearerStrategy, apiKeyStrategy],
    () => true,
    chosenFp,
  );
  assertEquals(selected.status, "ready");
  if (selected.status === "ready") {
    assertEquals(selected.requirement.fingerprint, chosenFp);
  }

  const oauthOnly: AgentCard = {
    securitySchemes: {
      oauth: { oauth2SecurityScheme: {} },
    },
    securityRequirements: [{ schemes: { oauth: { list: ["read"] } } }],
  };
  const unsupported = evaluateSecurityRequirements(oauthOnly, [bearerStrategy], () => true);
  assertEquals(unsupported.status, "unsupported");
});

Deno.test("composeAuthContributions - merges distinct contributions and rejects collisions", () => {
  const merged = composeAuthContributions([
    { kind: "headers", values: { Authorization: "Bearer abc" } },
    { kind: "headers", values: { "X-API-Key": "k1" } },
    { kind: "query", values: { token: "q1" } },
    { kind: "credentials", value: "include" },
  ]);
  assertEquals(merged, {
    headers: { Authorization: "Bearer abc", "X-API-Key": "k1" },
    query: { token: "q1" },
    credentials: "include",
  });

  assertThrows(
    () =>
      composeAuthContributions([
        { kind: "headers", values: { Authorization: "Bearer a" } },
        { kind: "headers", values: { authorization: "Bearer b" } },
      ]),
    Error,
    "Conflicting authentication header",
  );

  assertThrows(
    () =>
      composeAuthContributions([
        { kind: "query", values: { key: "1" } },
        { kind: "query", values: { key: "2" } },
      ]),
    Error,
    "Conflicting authentication query parameter",
  );
});
