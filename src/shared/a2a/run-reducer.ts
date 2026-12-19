/**
 * Pure event reducer and safe text/metadata materializer for A2A v1 stream responses.
 *
 * Keeps remote A2A task state strictly separate from local transport connection state, and never
 * fetches remote URLs or interprets binary artifact payloads.
 *
 * @module
 */

import type { Artifact, Message, Part, StreamResponse } from "./client/mod.ts";
import type { AgentRun, AgentRunEvent, AgentRunEventKind, AgentTaskState } from "./types.ts";

const TERMINAL_TASK_STATES = new Set<AgentTaskState>([
  "TASK_STATE_COMPLETED",
  "TASK_STATE_FAILED",
  "TASK_STATE_CANCELED",
  "TASK_STATE_REJECTED",
]);

const INTERRUPTED_TASK_STATES = new Set<AgentTaskState>([
  "TASK_STATE_INPUT_REQUIRED",
  "TASK_STATE_AUTH_REQUIRED",
]);

const KNOWN_TASK_STATES = new Set<string>([
  "TASK_STATE_UNSPECIFIED",
  "TASK_STATE_SUBMITTED",
  "TASK_STATE_WORKING",
  "TASK_STATE_COMPLETED",
  "TASK_STATE_FAILED",
  "TASK_STATE_CANCELED",
  "TASK_STATE_INPUT_REQUIRED",
  "TASK_STATE_REJECTED",
  "TASK_STATE_AUTH_REQUIRED",
]);

/** Safe summary of a non-text artifact part retained without fetching or parsing bytes. */
export interface MaterializedArtifact {
  readonly id: string;
  readonly name?: string;
  readonly mediaTypes: readonly string[];
  readonly text: string;
  readonly binaryPartCount: number;
  readonly dataPartCount: number;
  readonly urlPartCount: number;
}

/** Ordered human-readable view derived purely from persisted {@link AgentRunEvent} records. */
export interface MaterializedRunOutput {
  readonly statusMessages: readonly string[];
  readonly responseTexts: readonly string[];
  readonly artifacts: readonly MaterializedArtifact[];
}

/**
 * Reports whether an A2A v1 task state is terminal (no further remote updates expected).
 *
 * @param state - Remote task state.
 * @returns `true` for completed, failed, canceled, or rejected states.
 */
export function isTerminalTaskState(state: AgentTaskState): boolean {
  return TERMINAL_TASK_STATES.has(state);
}

/**
 * Reports whether an A2A v1 task state is paused awaiting user or authorization action.
 *
 * @param state - Remote task state.
 * @returns `true` for input-required or auth-required states.
 */
export function isInterruptedTaskState(state: AgentTaskState): boolean {
  return INTERRUPTED_TASK_STATES.has(state);
}

/**
 * Normalizes a raw protocol task-state value into {@link AgentTaskState}.
 *
 * @param raw - Untrusted state field from a validated A2A response.
 * @returns Normalized task state or `undefined` when absent/unrecognized.
 */
export function normalizeTaskState(raw: unknown): AgentTaskState | undefined {
  if (typeof raw === "string" && KNOWN_TASK_STATES.has(raw)) {
    return raw as AgentTaskState;
  }
  return undefined;
}

/**
 * Reduces one A2A `StreamResponse` into the next {@link AgentRun} snapshot without discarding
 * prior remote task state or mutating the input record.
 *
 * @param run - Current run snapshot.
 * @param response - Validated A2A stream response.
 * @param nowIso - Timestamp recorded as `updatedAt`.
 * @returns The event kind and next materialized run snapshot.
 */
export function reduceRunEvent(
  run: AgentRun,
  response: StreamResponse,
  nowIso: string,
): { readonly kind: AgentRunEventKind; readonly nextRun: AgentRun } {
  if (response.task !== undefined) {
    const task = response.task;
    const taskId = task.id ?? run.taskId;
    const contextId = task.contextId ?? task.context_id ?? run.contextId;
    const taskState = normalizeTaskState(task.status?.state) ?? run.taskState;
    const settled = taskState !== undefined &&
      (isTerminalTaskState(taskState) || isInterruptedTaskState(taskState));
    const nextRun: { -readonly [K in keyof AgentRun]: AgentRun[K] } = {
      ...run,
      connectionState: settled ? "settled" : "streaming",
      updatedAt: nowIso,
    };
    if (taskId !== undefined) nextRun.taskId = taskId;
    if (contextId !== undefined) nextRun.contextId = contextId;
    if (taskState !== undefined) nextRun.taskState = taskState;
    return { kind: "task", nextRun };
  }

  const statusUpdate = response.statusUpdate ?? response.status_update;
  if (statusUpdate !== undefined) {
    const taskId = statusUpdate.taskId ?? statusUpdate.task_id ?? run.taskId;
    const contextId = statusUpdate.contextId ?? statusUpdate.context_id ?? run.contextId;
    const taskState = normalizeTaskState(statusUpdate.status?.state) ?? run.taskState;
    const settled = taskState !== undefined &&
      (isTerminalTaskState(taskState) || isInterruptedTaskState(taskState));
    const nextRun: { -readonly [K in keyof AgentRun]: AgentRun[K] } = {
      ...run,
      connectionState: settled ? "settled" : "streaming",
      updatedAt: nowIso,
    };
    if (taskId !== undefined) nextRun.taskId = taskId;
    if (contextId !== undefined) nextRun.contextId = contextId;
    if (taskState !== undefined) nextRun.taskState = taskState;
    return { kind: "status-update", nextRun };
  }

  const artifactUpdate = response.artifactUpdate ?? response.artifact_update;
  if (artifactUpdate !== undefined) {
    const taskId = artifactUpdate.taskId ?? artifactUpdate.task_id ?? run.taskId;
    const contextId = artifactUpdate.contextId ?? artifactUpdate.context_id ?? run.contextId;
    const nextRun: { -readonly [K in keyof AgentRun]: AgentRun[K] } = {
      ...run,
      connectionState: run.taskState !== undefined && isTerminalTaskState(run.taskState)
        ? "settled"
        : "streaming",
      updatedAt: nowIso,
    };
    if (taskId !== undefined) nextRun.taskId = taskId;
    if (contextId !== undefined) nextRun.contextId = contextId;
    return { kind: "artifact-update", nextRun };
  }

  if (response.message !== undefined) {
    const message = response.message;
    const taskId = message.taskId ?? message.task_id ?? run.taskId;
    const contextId = message.contextId ?? message.context_id ?? run.contextId;
    const nextRun: { -readonly [K in keyof AgentRun]: AgentRun[K] } = {
      ...run,
      connectionState: "settled",
      updatedAt: nowIso,
    };
    if (taskId !== undefined) nextRun.taskId = taskId;
    if (contextId !== undefined) nextRun.contextId = contextId;
    return { kind: "message", nextRun };
  }

  return { kind: "status-update", nextRun: { ...run, updatedAt: nowIso } };
}

function extractTextFromParts(parts: readonly Part[] | undefined): string[] {
  if (parts === undefined) return [];
  const texts: string[] = [];
  for (const part of parts) {
    if (typeof part.text === "string" && part.text.length > 0) {
      texts.push(part.text);
    }
  }
  return texts;
}

function applyArtifact(
  map: Map<
    string,
    {
      id: string;
      name?: string;
      mediaTypes: Set<string>;
      text: string;
      binaryPartCount: number;
      dataPartCount: number;
      urlPartCount: number;
    }
  >,
  artifact: Artifact,
  append: boolean,
): void {
  const id = artifact.artifactId ?? artifact.artifact_id ?? `artifact-${map.size + 1}`;
  const existing = map.get(id);
  const entry = existing !== undefined && append ? existing : {
    id,
    mediaTypes: new Set<string>(),
    text: "",
    binaryPartCount: 0,
    dataPartCount: 0,
    urlPartCount: 0,
  };
  if (artifact.name !== undefined && artifact.name.trim() !== "") {
    entry.name = artifact.name;
  }
  for (const part of artifact.parts ?? []) {
    const mediaType = part.mediaType ?? part.media_type;
    if (typeof mediaType === "string" && mediaType.trim() !== "") {
      entry.mediaTypes.add(mediaType);
    }
    if (typeof part.text === "string") {
      entry.text += part.text;
    } else if (part.raw !== undefined) {
      entry.binaryPartCount += 1;
    } else if (part.url !== undefined) {
      entry.urlPartCount += 1;
    } else if (part.data !== undefined) {
      entry.dataPartCount += 1;
    }
  }
  map.set(id, entry);
}

/**
 * Materializes safe plain-text status messages, direct response text, and artifact summaries from
 * ordered persisted run events. Never interprets HTML/Markdown or fetches artifact URLs.
 *
 * @param events - Ordered {@link AgentRunEvent} entries for one run.
 * @returns Text-safe derived view suitable for UI rendering.
 */
export function materializeRunOutput(events: readonly AgentRunEvent[]): MaterializedRunOutput {
  const statusMessages: string[] = [];
  const responseTexts: string[] = [];
  const artifactsMap = new Map<
    string,
    {
      id: string;
      name?: string;
      mediaTypes: Set<string>;
      text: string;
      binaryPartCount: number;
      dataPartCount: number;
      urlPartCount: number;
    }
  >();

  for (const event of events) {
    let payload: StreamResponse;
    try {
      payload = JSON.parse(event.payloadJson) as StreamResponse;
    } catch {
      continue;
    }

    if (payload.task !== undefined) {
      for (const text of extractTextFromParts((payload.task.status?.message as Message)?.parts)) {
        statusMessages.push(text);
      }
      for (const artifact of payload.task.artifacts ?? []) {
        applyArtifact(artifactsMap, artifact as Artifact, false);
      }
    }

    const statusUpdate = payload.statusUpdate ?? payload.status_update;
    if (statusUpdate !== undefined) {
      for (
        const text of extractTextFromParts((statusUpdate.status?.message as Message)?.parts)
      ) {
        statusMessages.push(text);
      }
    }

    const artifactUpdate = payload.artifactUpdate ?? payload.artifact_update;
    if (artifactUpdate?.artifact !== undefined) {
      applyArtifact(
        artifactsMap,
        artifactUpdate.artifact as Artifact,
        artifactUpdate.append === true,
      );
    }

    if (payload.message !== undefined) {
      for (const text of extractTextFromParts((payload.message as Message).parts)) {
        responseTexts.push(text);
      }
    }
  }

  const artifacts: MaterializedArtifact[] = Array.from(artifactsMap.values()).map((entry) => {
    const item: {
      id: string;
      name?: string;
      mediaTypes: string[];
      text: string;
      binaryPartCount: number;
      dataPartCount: number;
      urlPartCount: number;
    } = {
      id: entry.id,
      mediaTypes: Array.from(entry.mediaTypes),
      text: entry.text,
      binaryPartCount: entry.binaryPartCount,
      dataPartCount: entry.dataPartCount,
      urlPartCount: entry.urlPartCount,
    };
    if (entry.name !== undefined) item.name = entry.name;
    return item;
  });

  return { statusMessages, responseTexts, artifacts };
}
