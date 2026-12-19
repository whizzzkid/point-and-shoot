/// <reference lib="dom" />
/**
 * Durable A2A delivery orchestrator shared by both compiled-plan shipping and realtime single-note
 * handover.
 *
 * Persists the immutable queued run BEFORE any network call, appends each protocol event BEFORE
 * yielding the updated snapshot, aborts on storage quota failure, never retries an uncertain send,
 * and stops silently if the parent session is deleted mid-stream.
 *
 * @module
 */

import { QuotaExceededError } from "../store.ts";
import { A2AClientError } from "./client/mod.ts";
import { isInterruptedTaskState, isTerminalTaskState, reduceRunEvent } from "./run-reducer.ts";
import { appendRunEvent, createRun, updateRunSnapshot } from "./run-repository.ts";
import { negotiateInputMode } from "./transport.ts";
import type {
  AgentDeliveryMode,
  AgentErrorCategory,
  AgentProfile,
  AgentRun,
  AgentTargetSnapshot,
  AgentTransport,
} from "./types.ts";

/** Parameters for {@link sendAgentPrompt}. */
export interface SendAgentPromptOptions {
  readonly sessionId: string;
  readonly profile: AgentProfile;
  readonly deliveryMode: AgentDeliveryMode;
  readonly selectedNoteIds: readonly string[];
  readonly requestText: string;
  readonly transport: AgentTransport;
  readonly signal: AbortSignal;
  /** Optional auth headers resolver invoked right before transport dispatch. */
  readonly resolveHeaders?: (
    profile: AgentProfile,
  ) => Promise<Readonly<Record<string, string>> | undefined>;
  /** Optional run id override for deterministic tests. */
  readonly runId?: string;
  /** Optional message id override for deterministic tests. */
  readonly messageId?: string;
  /** Optional context id for follow-up association. */
  readonly contextId?: string;
  /** Optional clock override for deterministic tests. */
  readonly now?: () => string;
}

function classifyError(error: unknown, aborted: boolean): {
  category: AgentErrorCategory;
  message: string;
} {
  if (aborted) {
    return { category: "aborted", message: "Stream stopped before completion" };
  }
  if (error instanceof QuotaExceededError) {
    return { category: "storage-quota", message: error.message };
  }
  if (error instanceof A2AClientError) {
    if (error.status === 401) {
      return { category: "auth-required", message: "Agent requires authentication (HTTP 401)" };
    }
    if (error.status === 403) {
      return { category: "auth-failed", message: "Agent denied access (HTTP 403)" };
    }
    switch (error.code) {
      case "aborted":
        return { category: "aborted", message: error.message };
      case "timeout":
        return { category: "timeout", message: error.message };
      case "unsupported":
        return { category: "unsupported-transport", message: error.message };
      case "invalid-response":
      case "response-too-large":
        return { category: "invalid-response", message: error.message };
      case "http-error":
        return { category: "http", message: error.message };
      case "protocol-error":
        return { category: "protocol", message: error.message };
      case "invalid-request":
        return { category: "permission-denied", message: error.message };
      default:
        return { category: "network", message: error.message };
    }
  }
  if (error instanceof Error) {
    return { category: "network", message: error.message };
  }
  return { category: "network", message: "Agent delivery failed" };
}

function buildTargetSnapshot(profile: AgentProfile): AgentTargetSnapshot {
  const snapshot: {
    id: string;
    displayName: string;
    cardUrl: string;
    interfaceUrl: string;
    protocolBinding: AgentProfile["protocolBinding"];
    protocolVersion: "1.0";
    tenant?: string;
  } = {
    id: profile.id,
    displayName: profile.displayName,
    cardUrl: profile.cardUrl,
    interfaceUrl: profile.selectedInterfaceUrl,
    protocolBinding: profile.protocolBinding,
    protocolVersion: "1.0",
  };
  if (profile.tenant !== undefined) {
    snapshot.tenant = profile.tenant;
  }
  return snapshot;
}

/**
 * Persists an outbound prompt, dispatches it to the configured A2A agent, and yields each durably
 * recorded {@link AgentRun} snapshot as remote updates arrive.
 *
 * @param options - Session, target profile, delivery mode, text, transport, and signal.
 * @returns Async sequence of persisted run snapshots.
 */
export async function* sendAgentPrompt(
  options: SendAgentPromptOptions,
): AsyncGenerator<AgentRun> {
  const now = options.now ?? (() => new Date().toISOString());
  const createdAt = now();
  const negotiatedInputMode = negotiateInputMode({
    defaultInputModes: [...options.profile.defaultInputModes],
  });

  const initialRun: {
    id: string;
    sessionId: string;
    agentId: string;
    deliveryMode: AgentDeliveryMode;
    selectedNoteIds: string[];
    targetSnapshot: AgentTargetSnapshot;
    messageId: string;
    contextId?: string;
    requestText: string;
    negotiatedInputMode: AgentRun["negotiatedInputMode"];
    selectedSecurityRequirementFingerprint?: string;
    securityRevision: string;
    connectionState: AgentRun["connectionState"];
    persistenceState: AgentRun["persistenceState"];
    createdAt: string;
    updatedAt: string;
  } = {
    id: options.runId ?? crypto.randomUUID(),
    sessionId: options.sessionId,
    agentId: options.profile.id,
    deliveryMode: options.deliveryMode,
    selectedNoteIds: [...options.selectedNoteIds],
    targetSnapshot: buildTargetSnapshot(options.profile),
    messageId: options.messageId ?? crypto.randomUUID(),
    requestText: options.requestText,
    negotiatedInputMode,
    securityRevision: options.profile.securityRevision,
    connectionState: "queued",
    persistenceState: "complete",
    createdAt,
    updatedAt: createdAt,
  };
  if (options.contextId !== undefined) {
    initialRun.contextId = options.contextId;
  }
  if (options.profile.selectedSecurityRequirementFingerprint !== undefined) {
    initialRun.selectedSecurityRequirementFingerprint =
      options.profile.selectedSecurityRequirementFingerprint;
  }

  // Persist the immutable queued request BEFORE any network request.
  await createRun(initialRun);
  let current: AgentRun = initialRun;
  yield current;

  let headers: Readonly<Record<string, string>> | undefined;
  try {
    headers = options.resolveHeaders !== undefined
      ? await options.resolveHeaders(options.profile)
      : undefined;
  } catch (error) {
    const failed = await updateRunSnapshot({
      ...current,
      connectionState: "settled",
      errorCategory: "auth-required",
      errorMessage: error instanceof Error ? error.message : "Authentication required",
      updatedAt: now(),
    });
    if (failed !== null) yield failed;
    return;
  }

  const connecting = await updateRunSnapshot({
    ...current,
    connectionState: "connecting",
    updatedAt: now(),
  });
  if (connecting === null) return;
  current = connecting;
  yield current;

  const sendReq: {
    profile: AgentProfile;
    messageId: string;
    text: string;
    inputMode: AgentRun["negotiatedInputMode"];
    outputModes: readonly string[];
    contextId?: string;
    headers?: Readonly<Record<string, string>>;
  } = {
    profile: options.profile,
    messageId: current.messageId,
    text: current.requestText,
    inputMode: current.negotiatedInputMode,
    outputModes: options.profile.defaultOutputModes,
  };
  if (current.contextId !== undefined) sendReq.contextId = current.contextId;
  if (headers !== undefined) sendReq.headers = headers;

  let observedRemoteOutcome = false;
  try {
    for await (const response of options.transport.send(sendReq, options.signal)) {
      const timestamp = now();
      const { kind, nextRun } = reduceRunEvent(current, response, timestamp);
      if (nextRun.taskId !== undefined || kind === "message") {
        observedRemoteOutcome = true;
      }
      try {
        const appended = await appendRunEvent(
          current.id,
          { kind, payloadJson: JSON.stringify(response), receivedAt: timestamp },
          nextRun,
        );
        // Run was deleted concurrently (e.g. session deletion); stop immediately.
        if (appended === null) return;
        current = appended.run;
        yield current;
      } catch (storageError) {
        const { category, message } = classifyError(storageError, false);
        const incomplete = await updateRunSnapshot({
          ...current,
          persistenceState: "incomplete",
          connectionState: "disconnected",
          errorCategory: category,
          errorMessage: message,
          updatedAt: now(),
        });
        if (incomplete !== null) yield incomplete;
        return;
      }
    }

    if (!observedRemoteOutcome) {
      const unknown = await updateRunSnapshot({
        ...current,
        connectionState: "delivery-unknown",
        updatedAt: now(),
      });
      if (unknown !== null) yield unknown;
      return;
    }

    const finished = current.taskState !== undefined &&
      (isTerminalTaskState(current.taskState) || isInterruptedTaskState(current.taskState));
    if (!finished && current.connectionState !== "settled") {
      const disconnected = await updateRunSnapshot({
        ...current,
        connectionState: "disconnected",
        updatedAt: now(),
      });
      if (disconnected !== null) yield disconnected;
    }
  } catch (error) {
    const { category, message } = classifyError(error, options.signal.aborted);
    const updated = await updateRunSnapshot({
      ...current,
      connectionState: observedRemoteOutcome ? "disconnected" : "delivery-unknown",
      errorCategory: category,
      errorMessage: message,
      updatedAt: now(),
    });
    if (updated !== null) yield updated;
  }
}
