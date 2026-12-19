import { assertEquals } from "@std/assert";
import {
  isInterruptedTaskState,
  isTerminalTaskState,
  materializeRunOutput,
  normalizeTaskState,
  reduceRunEvent,
} from "./run-reducer.ts";
import type { AgentRun, AgentRunEvent } from "./types.ts";

function makeRun(overrides: Partial<AgentRun> = {}): AgentRun {
  return {
    id: "r1",
    sessionId: "s1",
    agentId: "a1",
    deliveryMode: "handover",
    selectedNoteIds: ["n1"],
    targetSnapshot: {
      id: "a1",
      displayName: "Agent 1",
      cardUrl: "https://a.example/.well-known/agent-card.json",
      interfaceUrl: "https://a.example/rpc",
      protocolBinding: "JSONRPC",
      protocolVersion: "1.0",
    },
    messageId: "m1",
    requestText: "Fix button alignment",
    negotiatedInputMode: "text/markdown",
    securityRevision: "rev-1",
    connectionState: "connecting",
    persistenceState: "complete",
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    ...overrides,
  };
}

Deno.test("run reducer - classifies terminal, interrupted, and unknown task states", () => {
  assertEquals(isTerminalTaskState("TASK_STATE_COMPLETED"), true);
  assertEquals(isTerminalTaskState("TASK_STATE_FAILED"), true);
  assertEquals(isTerminalTaskState("TASK_STATE_CANCELED"), true);
  assertEquals(isTerminalTaskState("TASK_STATE_REJECTED"), true);
  assertEquals(isTerminalTaskState("TASK_STATE_WORKING"), false);

  assertEquals(isInterruptedTaskState("TASK_STATE_INPUT_REQUIRED"), true);
  assertEquals(isInterruptedTaskState("TASK_STATE_AUTH_REQUIRED"), true);
  assertEquals(isInterruptedTaskState("TASK_STATE_COMPLETED"), false);

  assertEquals(normalizeTaskState("TASK_STATE_WORKING"), "TASK_STATE_WORKING");
  assertEquals(normalizeTaskState("NOPE"), undefined);
});

Deno.test("reduceRunEvent - keeps taskState separate from connectionState across events", () => {
  const r0 = makeRun();
  const s1 = reduceRunEvent(
    r0,
    { task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_WORKING" } } },
    "2026-12-19T00:00:01.000Z",
  );
  assertEquals(s1.kind, "task");
  assertEquals(s1.nextRun.taskId, "t1");
  assertEquals(s1.nextRun.contextId, "c1");
  assertEquals(s1.nextRun.taskState, "TASK_STATE_WORKING");
  assertEquals(s1.nextRun.connectionState, "streaming");

  const s2 = reduceRunEvent(
    s1.nextRun,
    {
      artifactUpdate: {
        taskId: "t1",
        artifact: { artifactId: "art-1", parts: [{ text: "patch" }] },
      },
    },
    "2026-12-19T00:00:02.000Z",
  );
  assertEquals(s2.kind, "artifact-update");
  assertEquals(s2.nextRun.taskState, "TASK_STATE_WORKING");
  assertEquals(s2.nextRun.connectionState, "streaming");

  const s3 = reduceRunEvent(
    s2.nextRun,
    {
      statusUpdate: {
        taskId: "t1",
        status: { state: "TASK_STATE_INPUT_REQUIRED" },
      },
    },
    "2026-12-19T00:00:03.000Z",
  );
  assertEquals(s3.nextRun.taskState, "TASK_STATE_INPUT_REQUIRED");
  assertEquals(s3.nextRun.connectionState, "settled");
  assertEquals(s3.nextRun.errorCategory, undefined);

  const direct = reduceRunEvent(
    makeRun(),
    { message: { messageId: "m2", parts: [{ text: "Done directly" }] } },
    "2026-12-19T00:00:04.000Z",
  );
  assertEquals(direct.kind, "message");
  assertEquals(direct.nextRun.connectionState, "settled");
  assertEquals(direct.nextRun.taskId, undefined);
});

Deno.test("materializeRunOutput - appends artifact text chunks and counts non-text parts safely", () => {
  const events: AgentRunEvent[] = [
    {
      runId: "r1",
      sequence: 1,
      kind: "status-update",
      payloadJson: JSON.stringify({
        statusUpdate: {
          status: {
            state: "TASK_STATE_WORKING",
            message: { parts: [{ text: "Inspecting layout" }] },
          },
        },
      }),
      receivedAt: "2026-12-19T00:00:01.000Z",
    },
    {
      runId: "r1",
      sequence: 2,
      kind: "artifact-update",
      payloadJson: JSON.stringify({
        artifactUpdate: {
          artifact: {
            artifactId: "diff-1",
            name: "Fix summary",
            parts: [{ text: "Line 1\n", mediaType: "text/plain" }],
          },
        },
      }),
      receivedAt: "2026-12-19T00:00:02.000Z",
    },
    {
      runId: "r1",
      sequence: 3,
      kind: "artifact-update",
      payloadJson: JSON.stringify({
        artifactUpdate: {
          append: true,
          lastChunk: true,
          artifact: {
            artifactId: "diff-1",
            parts: [
              { text: "Line 2" },
              { raw: "AQID", mediaType: "application/octet-stream" },
              { url: "https://evil.example/file.png", mediaType: "image/png" },
              { data: { ok: true }, mediaType: "application/json" },
            ],
          },
        },
      }),
      receivedAt: "2026-12-19T00:00:03.000Z",
    },
    {
      runId: "r1",
      sequence: 4,
      kind: "message",
      payloadJson: JSON.stringify({
        message: { parts: [{ text: "Direct reply" }] },
      }),
      receivedAt: "2026-12-19T00:00:04.000Z",
    },
    {
      runId: "r1",
      sequence: 5,
      kind: "message",
      payloadJson: "{not-json",
      receivedAt: "2026-12-19T00:00:05.000Z",
    },
  ];

  const output = materializeRunOutput(events);
  assertEquals(output.statusMessages, ["Inspecting layout"]);
  assertEquals(output.responseTexts, ["Direct reply"]);
  assertEquals(output.artifacts, [
    {
      id: "diff-1",
      name: "Fix summary",
      mediaTypes: ["text/plain", "application/octet-stream", "image/png", "application/json"],
      text: "Line 1\nLine 2",
      binaryPartCount: 1,
      dataPartCount: 1,
      urlPartCount: 1,
    },
  ]);
});
