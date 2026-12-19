/// <reference lib="dom" />
/**
 * Durable domain types and shared interfaces for the extension-owned A2A client layer.
 *
 * These records live in dedicated IndexedDB object stores introduced in database version 3 so
 * the canonical capture `Session` schema stays untouched.
 *
 * @module
 */

import type { A2ATransportBinding, SecurityScheme, StreamResponse, Task } from "./client/mod.ts";

/** Browser-supported A2A transport binding selected from an Agent Card. */
export type AgentTransportBinding = A2ATransportBinding;

/** Local transport and persistence lifecycle state for an agent run (distinct from remote task state). */
export type AgentConnectionState =
  | "queued"
  | "connecting"
  | "streaming"
  | "reconciling"
  | "disconnected"
  | "delivery-unknown"
  | "settled";

/** Whether the local event ledger recorded every received event for a run. */
export type AgentPersistenceState = "complete" | "incomplete";

/** Whether a run shipped a full compiled plan or a single-note realtime handover. */
export type AgentDeliveryMode = "plan" | "handover";

/** Supported negotiated text input media types sent inside an A2A v1 `TextPart`. */
export type AgentInputMode = "text/markdown" | "text/plain";

/** Normalized A2A v1 task states persisted on an {@link AgentRun}. */
export type AgentTaskState =
  | "TASK_STATE_UNSPECIFIED"
  | "TASK_STATE_SUBMITTED"
  | "TASK_STATE_WORKING"
  | "TASK_STATE_COMPLETED"
  | "TASK_STATE_FAILED"
  | "TASK_STATE_CANCELED"
  | "TASK_STATE_INPUT_REQUIRED"
  | "TASK_STATE_REJECTED"
  | "TASK_STATE_AUTH_REQUIRED";

/** Safe error classification persisted on an {@link AgentRun} without untrusted secrets. */
export type AgentErrorCategory =
  | "permission-denied"
  | "auth-required"
  | "auth-failed"
  | "unsupported-auth"
  | "unsupported-input-mode"
  | "unsupported-transport"
  | "network"
  | "timeout"
  | "protocol"
  | "http"
  | "storage-quota"
  | "storage"
  | "invalid-response"
  | "aborted";

/** Event kind recorded in the append-only {@link AgentRunEvent} ledger. */
export type AgentRunEventKind = "task" | "message" | "status-update" | "artifact-update";

/** Authentication readiness projected into non-secret target summaries. */
export type AgentAuthenticationStatus = "connected" | "required" | "unsupported";

/** Non-secret agent target summary safe for background routing and content-script menus. */
export interface AgentTargetSummary {
  readonly id: string;
  readonly name: string;
  readonly isDefault: boolean;
  readonly authentication: AgentAuthenticationStatus;
  readonly origin: string;
}

/** Immutable snapshot of the selected agent target retained on each {@link AgentRun}. */
export interface AgentTargetSnapshot {
  readonly id: string;
  readonly displayName: string;
  readonly cardUrl: string;
  readonly interfaceUrl: string;
  readonly protocolBinding: AgentTransportBinding;
  readonly protocolVersion: "1.0";
  readonly tenant?: string;
}

/** Conditional HTTP caching metadata retained for a public Agent Card. */
export interface AgentCardCacheMetadata {
  readonly etag?: string;
  readonly lastModified?: string;
  readonly expiresAt?: string;
}

/** Persisted public Agent Card profile stored in the `agents` object store. */
export interface AgentProfile {
  readonly id: string;
  readonly cardUrl: string;
  readonly displayName: string;
  readonly description?: string;
  readonly selectedInterfaceUrl: string;
  readonly protocolBinding: AgentTransportBinding;
  readonly protocolVersion: "1.0";
  readonly securityRevision: string;
  readonly selectedSecurityRequirementFingerprint?: string;
  readonly tenant?: string;
  readonly streaming: boolean;
  readonly defaultInputModes: readonly string[];
  readonly defaultOutputModes: readonly string[];
  readonly isDefault: boolean;
  readonly publicCardJson: string;
  readonly cache: AgentCardCacheMetadata;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deletedAt?: string;
}

/** Persisted A2A delivery record stored in the `agentRuns` object store. */
export interface AgentRun {
  readonly id: string;
  readonly sessionId: string;
  readonly agentId: string;
  readonly deliveryMode: AgentDeliveryMode;
  readonly selectedNoteIds: readonly string[];
  readonly targetSnapshot: AgentTargetSnapshot;
  readonly messageId: string;
  readonly taskId?: string;
  readonly contextId?: string;
  readonly requestText: string;
  readonly negotiatedInputMode: AgentInputMode;
  readonly selectedSecurityRequirementFingerprint?: string;
  readonly securityRevision: string;
  readonly taskState?: AgentTaskState;
  readonly connectionState: AgentConnectionState;
  readonly persistenceState: AgentPersistenceState;
  readonly errorCategory?: AgentErrorCategory;
  readonly errorMessage?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** One append-only protocol event stored in `agentRunEvents` keyed by `[runId, sequence]`. */
export interface AgentRunEvent {
  readonly runId: string;
  readonly sequence: number;
  readonly kind: AgentRunEventKind;
  readonly payloadJson: string;
  readonly receivedAt: string;
}

/** Discriminated request contribution produced by an {@link AuthStrategy}. */
export type AuthRequestContribution =
  | { readonly kind: "headers"; readonly values: Readonly<Record<string, string>> }
  | { readonly kind: "query"; readonly values: Readonly<Record<string, string>> }
  | { readonly kind: "credentials"; readonly value: "include" }
  | { readonly kind: "browser-managed"; readonly mechanism: "mtls" };

/** Authentication adapter for one A2A security scheme. */
export interface AuthStrategy {
  /**
   * Reports whether this strategy can satisfy the provided Agent Card security scheme.
   *
   * @param scheme - Security scheme definition from the public Agent Card.
   * @returns `true` if this strategy supports the scheme.
   */
  supports(scheme: SecurityScheme): boolean;
  /**
   * Builds request contributions for an outbound request using session-scoped credentials.
   *
   * @param profile - Target agent profile whose security revision binds the credential.
   * @param schemeName - Scheme key inside the Agent Card's `securitySchemes` map.
   * @returns Ordered request contributions to merge before transport dispatch.
   */
  prepare(
    profile: AgentProfile,
    schemeName: string,
  ): Promise<readonly AuthRequestContribution[]>;
}

/** Request payload passed to {@link AgentTransport.send}. */
export interface AgentSendRequest {
  readonly profile: AgentProfile;
  readonly messageId: string;
  readonly text: string;
  readonly inputMode: AgentInputMode;
  readonly outputModes: readonly string[];
  readonly contextId?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Request payload passed to {@link AgentTransport.getTask} and {@link AgentTransport.subscribe}. */
export interface AgentTaskRequest {
  readonly profile: AgentProfile;
  readonly taskId: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Extension-owned transport boundary wrapping the portable A2A client. */
export interface AgentTransport {
  /**
   * Dispatches a message using streaming when supported or a single non-streaming call otherwise.
   *
   * @param request - Target profile, message identifier, and prompt text.
   * @param signal - Caller-owned abort signal.
   * @returns Ordered validated A2A stream responses.
   */
  send(request: AgentSendRequest, signal: AbortSignal): AsyncIterable<StreamResponse>;
  /**
   * Retrieves the current snapshot of a previously created remote task.
   *
   * @param request - Target profile and remote task identifier.
   * @param signal - Caller-owned abort signal.
   * @returns Latest validated A2A task snapshot.
   */
  getTask(request: AgentTaskRequest, signal: AbortSignal): Promise<Task>;
  /**
   * Subscribes to live status and artifact updates for an existing remote task.
   *
   * @param request - Target profile and remote task identifier.
   * @param signal - Caller-owned abort signal.
   * @returns Ordered validated A2A stream responses.
   */
  subscribe(request: AgentTaskRequest, signal: AbortSignal): AsyncIterable<StreamResponse>;
}

/** Discriminated validation result returned by runtime record validators. */
export type ValidationResult<T> =
  | { readonly valid: true; readonly value: T }
  | { readonly valid: false; readonly error: string };
