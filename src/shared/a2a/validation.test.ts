import { assertEquals } from "@std/assert";
import type { AgentProfile, AgentRun, AgentRunEvent } from "./types.ts";
import { validateAgentProfile, validateAgentRun, validateAgentRunEvent } from "./validation.ts";

function makeProfile(
  overrides: Record<string, unknown> = {},
): AgentProfile & Record<string, unknown> {
  return {
    id: "agent-1",
    cardUrl: "https://agent.example.com/.well-known/agent-card.json",
    displayName: "Example Agent",
    selectedInterfaceUrl: "https://agent.example.com/a2a",
    protocolBinding: "JSONRPC",
    protocolVersion: "1.0",
    securityRevision: "rev-1",
    streaming: true,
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

function makeRun(overrides: Record<string, unknown> = {}): AgentRun & Record<string, unknown> {
  return {
    id: "run-1",
    sessionId: "session-1",
    agentId: "agent-1",
    deliveryMode: "plan",
    selectedNoteIds: ["note-1"],
    targetSnapshot: {
      id: "agent-1",
      displayName: "Example Agent",
      cardUrl: "https://agent.example.com/.well-known/agent-card.json",
      interfaceUrl: "https://agent.example.com/a2a",
      protocolBinding: "JSONRPC",
      protocolVersion: "1.0",
    },
    messageId: "msg-1",
    requestText: "# Fix plan",
    negotiatedInputMode: "text/markdown",
    securityRevision: "rev-1",
    connectionState: "queued",
    persistenceState: "complete",
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    ...overrides,
  };
}

function makeEvent(
  overrides: Record<string, unknown> = {},
): AgentRunEvent & Record<string, unknown> {
  return {
    runId: "run-1",
    sequence: 1,
    kind: "task",
    payloadJson: '{"task":{"id":"t1"}}',
    receivedAt: "2026-12-19T00:00:01.000Z",
    ...overrides,
  };
}

Deno.test("validateAgentProfile - accepts valid profile with optional fields", () => {
  const result = validateAgentProfile(
    makeProfile({
      description: "Fixes UI bugs",
      tenant: "acme",
      selectedSecurityRequirementFingerprint: "fp-1",
      cache: { etag: '"v1"', lastModified: "Sat, 19 Dec 2026 00:00:00 GMT" },
      deletedAt: "2026-12-19T01:00:00.000Z",
    }),
  );
  assertEquals(result.valid, true);
  if (result.valid) {
    assertEquals(result.value.tenant, "acme");
    assertEquals(result.value.cache.etag, '"v1"');
    assertEquals(result.value.deletedAt, "2026-12-19T01:00:00.000Z");
  }
});

Deno.test("validateAgentProfile - rejects non-object, bad binding, bad version, and bad cache", () => {
  assertEquals(validateAgentProfile(null).valid, false);
  assertEquals(validateAgentProfile([]).valid, false);
  assertEquals(validateAgentProfile(makeProfile({ id: "" })).valid, false);
  assertEquals(validateAgentProfile(makeProfile({ protocolBinding: "GRPC" })).valid, false);
  assertEquals(validateAgentProfile(makeProfile({ protocolVersion: "0.3" })).valid, false);
  assertEquals(validateAgentProfile(makeProfile({ streaming: "yes" })).valid, false);
  assertEquals(validateAgentProfile(makeProfile({ defaultInputModes: [123] })).valid, false);
  assertEquals(validateAgentProfile(makeProfile({ cache: { etag: 42 } })).valid, false);
  assertEquals(validateAgentProfile(makeProfile({ tenant: 99 })).valid, false);
});

Deno.test("validateAgentRun - accepts both plan and handover runs", () => {
  const plan = validateAgentRun(makeRun());
  assertEquals(plan.valid, true);

  const handover = validateAgentRun(
    makeRun({
      deliveryMode: "handover",
      taskId: "task-1",
      contextId: "ctx-1",
      taskState: "TASK_STATE_WORKING",
      connectionState: "streaming",
      persistenceState: "incomplete",
      errorCategory: "storage-quota",
      errorMessage: "Quota exceeded",
    }),
  );
  assertEquals(handover.valid, true);
  if (handover.valid) {
    assertEquals(handover.value.deliveryMode, "handover");
    assertEquals(handover.value.taskState, "TASK_STATE_WORKING");
    assertEquals(handover.value.persistenceState, "incomplete");
  }
});

Deno.test("validateAgentRun - rejects invalid delivery mode, state, input mode, and snapshot", () => {
  assertEquals(validateAgentRun("oops").valid, false);
  assertEquals(validateAgentRun(makeRun({ deliveryMode: "batch" })).valid, false);
  assertEquals(validateAgentRun(makeRun({ negotiatedInputMode: "text/html" })).valid, false);
  assertEquals(validateAgentRun(makeRun({ connectionState: "open" })).valid, false);
  assertEquals(validateAgentRun(makeRun({ persistenceState: "partial" })).valid, false);
  assertEquals(validateAgentRun(makeRun({ taskState: "UNKNOWN" })).valid, false);
  assertEquals(validateAgentRun(makeRun({ errorCategory: "boom" })).valid, false);
  assertEquals(validateAgentRun(makeRun({ targetSnapshot: null })).valid, false);
  assertEquals(
    validateAgentRun(
      makeRun({
        targetSnapshot: {
          id: "agent-1",
          displayName: "Example",
          cardUrl: "https://a.example/card",
          interfaceUrl: "https://a.example/rpc",
          protocolBinding: "GRPC",
          protocolVersion: "1.0",
        },
      }),
    ).valid,
    false,
  );
});

Deno.test("validateAgentRunEvent - validates sequence bounds and event kinds", () => {
  assertEquals(validateAgentRunEvent(makeEvent()).valid, true);
  assertEquals(
    validateAgentRunEvent(makeEvent({ kind: "artifact-update", sequence: 2 })).valid,
    true,
  );
  assertEquals(validateAgentRunEvent(null).valid, false);
  assertEquals(validateAgentRunEvent(makeEvent({ sequence: 0 })).valid, false);
  assertEquals(validateAgentRunEvent(makeEvent({ sequence: 1.5 })).valid, false);
  assertEquals(validateAgentRunEvent(makeEvent({ kind: "ping" })).valid, false);
  assertEquals(validateAgentRunEvent(makeEvent({ payloadJson: {} })).valid, false);
});
