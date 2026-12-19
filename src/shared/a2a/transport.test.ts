/// <reference lib="dom" />
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { BrowserShim } from "../browser.ts";
import { A2AClientError } from "./client/mod.ts";
import { createExtensionAgentTransport, negotiateInputMode } from "./transport.ts";
import type { AgentProfile } from "./types.ts";

function makeProfile(overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    id: "a1",
    cardUrl: "https://agent.example/.well-known/agent-card.json",
    displayName: "Agent 1",
    selectedInterfaceUrl: "https://agent.example/rpc",
    protocolBinding: "JSONRPC",
    protocolVersion: "1.0",
    securityRevision: "rev-1",
    streaming: false,
    defaultInputModes: ["text/markdown", "text/plain"],
    defaultOutputModes: ["text/plain"],
    isDefault: true,
    publicCardJson: "{}",
    cache: {},
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    ...overrides,
  };
}

Deno.test("negotiateInputMode - prefers markdown, falls back to plain text, rejects unsupported", () => {
  assertEquals(negotiateInputMode({ defaultInputModes: [] }), "text/markdown");
  assertEquals(
    negotiateInputMode({ defaultInputModes: ["text/plain", "text/markdown"] }),
    "text/markdown",
  );
  assertEquals(negotiateInputMode({ defaultInputModes: ["text/plain"] }), "text/plain");
  assertThrows(() => negotiateInputMode({ defaultInputModes: ["image/png"] }), Error, "accept");
});

Deno.test("createExtensionAgentTransport - enforces permission grant before network call", async () => {
  let fetched = false;
  const permissions: BrowserShim["permissions"] = {
    engine: "chrome",
    contains: () => Promise.resolve(false),
    request: () => Promise.resolve(false),
    remove: () => Promise.resolve(true),
  };
  const transport = createExtensionAgentTransport({
    fetchImpl: () => {
      fetched = true;
      return Promise.resolve(new Response("{}"));
    },
    permissions,
  });

  await assertRejects(
    async () => {
      await transport.getTask(
        { profile: makeProfile(), taskId: "t1" },
        new AbortController().signal,
      );
    },
    A2AClientError,
    "permission not granted",
  );
  assertEquals(fetched, false);
});

Deno.test("createExtensionAgentTransport - sends non-streaming JSON-RPC message and propagates tenant", async () => {
  let capturedBody: Record<string, unknown> | null = null;
  const transport = createExtensionAgentTransport({
    fetchImpl: async (input) => {
      const req = input as Request;
      capturedBody = await req.json() as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: capturedBody.id,
          result: {
            task: {
              id: "task-1",
              contextId: "ctx-1",
              status: { state: "TASK_STATE_COMPLETED" },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  const events = [];
  for await (
    const ev of transport.send(
      {
        profile: makeProfile({ tenant: "acme" }),
        messageId: "msg-1",
        text: "# Fix plan",
        inputMode: "text/markdown",
        outputModes: ["text/plain"],
      },
      new AbortController().signal,
    )
  ) {
    events.push(ev);
  }
  assertEquals(events.length, 1);
  assertEquals(events[0]?.task?.id, "task-1");
  const params = (capturedBody as unknown as { params?: { tenant?: string } })?.params;
  assertEquals(params?.tenant, "acme");
});
