/// <reference lib="dom" />
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { A2AClientError } from "./client/mod.ts";
import {
  computeSecurityRevision,
  discoverAgent,
  normalizeAgentCardUrl,
  refreshAgentCard,
} from "./discovery.ts";

function makeCard(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "Local Fix Agent",
    description: "Fixes UI bugs",
    version: "1.0.0",
    defaultInputModes: ["text/markdown", "text/plain"],
    defaultOutputModes: ["text/plain"],
    capabilities: { streaming: true },
    supportedInterfaces: [
      {
        url: "https://agent.example.com/rpc",
        protocolBinding: "JSONRPC",
        protocolVersion: "1.0",
        tenant: "dev",
      },
    ],
    ...overrides,
  };
}

Deno.test("normalizeAgentCardUrl - appends well-known path and validates origins", () => {
  assertEquals(
    normalizeAgentCardUrl("https://agent.example.com"),
    "https://agent.example.com/.well-known/agent-card.json",
  );
  assertEquals(
    normalizeAgentCardUrl("http://localhost:8080/"),
    "http://localhost:8080/.well-known/agent-card.json",
  );
  assertEquals(
    normalizeAgentCardUrl("https://agent.example.com/custom/card.json"),
    "https://agent.example.com/custom/card.json",
  );
  assertThrows(() => normalizeAgentCardUrl("http://remote.example.com"), TypeError);
  assertThrows(() => normalizeAgentCardUrl("https://user:pass@agent.example.com"), TypeError);
});

Deno.test("discoverAgent - resolves valid card, preserves tenant, and flags extra origin", async () => {
  const card = makeCard({
    supportedInterfaces: [
      {
        url: "https://runner.example.com/a2a",
        protocolBinding: "HTTP+JSON",
        protocolVersion: "1.0",
        tenant: "team-a",
      },
    ],
  });
  const fetchImpl: typeof fetch = () =>
    Promise.resolve(
      new Response(JSON.stringify(card), {
        status: 200,
        headers: {
          "content-type": "application/json",
          etag: '"etag-1"',
          "last-modified": "Sat, 19 Dec 2026 00:00:00 GMT",
          "cache-control": "max-age=60",
        },
      }),
    );

  const result = await discoverAgent({
    cardUrl: "https://agent.example.com",
    signal: new AbortController().signal,
    fetchImpl,
    id: "agent-1",
    isDefault: true,
    now: () => "2026-12-19T00:00:00.000Z",
  });

  assertEquals(result.profile.id, "agent-1");
  assertEquals(result.profile.protocolBinding, "HTTP+JSON");
  assertEquals(result.profile.tenant, "team-a");
  assertEquals(result.profile.streaming, true);
  assertEquals(result.profile.cache.etag, '"etag-1"');
  assertEquals(result.profile.cache.expiresAt, "2026-12-19T00:01:00.000Z");
  assertEquals(result.additionalOrigins.length, 1);
  assertEquals(result.additionalOrigins[0]?.origin, "https://runner.example.com");
});

Deno.test("discoverAgent - rejects redirects and gRPC-only cards", async () => {
  await assertRejects(
    () =>
      discoverAgent({
        cardUrl: "https://agent.example.com",
        signal: new AbortController().signal,
        fetchImpl: () =>
          Promise.resolve(
            new Response(null, { status: 302, headers: { location: "https://evil.example/card" } }),
          ),
      }),
    A2AClientError,
    "redirects",
  );

  await assertRejects(
    () =>
      discoverAgent({
        cardUrl: "https://agent.example.com",
        signal: new AbortController().signal,
        fetchImpl: () =>
          Promise.resolve(
            new Response(
              JSON.stringify(
                makeCard({
                  supportedInterfaces: [
                    {
                      url: "https://agent.example.com/grpc",
                      protocolBinding: "GRPC",
                      protocolVersion: "1.0",
                    },
                  ],
                }),
              ),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          ),
      }),
    A2AClientError,
  );
});

Deno.test("refreshAgentCard - honors 304 and detects security revision changes", async () => {
  const initial = await discoverAgent({
    cardUrl: "https://agent.example.com",
    signal: new AbortController().signal,
    id: "agent-1",
    now: () => "2026-12-19T00:00:00.000Z",
    fetchImpl: () =>
      Promise.resolve(
        new Response(JSON.stringify(makeCard()), {
          status: 200,
          headers: {
            "content-type": "application/json",
            etag: '"v1"',
            "last-modified": "Sat, 19 Dec 2026 00:00:00 GMT",
          },
        }),
      ),
  });

  let seenIfNoneMatch: string | null = null;
  let seenIfModifiedSince: string | null = null;
  const notModified = await refreshAgentCard(initial.profile, {
    signal: new AbortController().signal,
    fetchImpl: (input) => {
      const req = input as Request;
      seenIfNoneMatch = req.headers.get("if-none-match");
      seenIfModifiedSince = req.headers.get("if-modified-since");
      return Promise.resolve(new Response(null, { status: 304 }));
    },
  });
  assertEquals(seenIfNoneMatch, '"v1"');
  assertEquals(seenIfModifiedSince, "Sat, 19 Dec 2026 00:00:00 GMT");
  assertEquals(notModified.status, "not-modified");

  const updated = await refreshAgentCard(initial.profile, {
    signal: new AbortController().signal,
    now: () => "2026-12-19T00:05:00.000Z",
    fetchImpl: () =>
      Promise.resolve(
        new Response(
          JSON.stringify(
            makeCard({
              securitySchemes: {
                bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } },
              },
              securityRequirements: [{ schemes: { bearer: { list: [] } } }],
            }),
          ),
          { status: 200, headers: { "content-type": "application/json", etag: '"v2"' } },
        ),
      ),
  });
  assertEquals(updated.status, "updated");
  if (updated.status === "updated") {
    assertEquals(updated.securityRevisionChanged, true);
    assertEquals(updated.profile.cache.etag, '"v2"');
  }

  const revA = await computeSecurityRevision(initial.card, "https://agent.example.com");
  const revB = await computeSecurityRevision(initial.card, "https://other.example.com");
  assertEquals(revA === revB, false);
});
