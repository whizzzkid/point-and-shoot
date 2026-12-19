/**
 * Runtime validators for persisted A2A IndexedDB records.
 *
 * Every read from `agents`, `agentRuns`, or `agentRunEvents` must pass through these validators
 * rather than casting structured-clone output.
 *
 * @module
 */

import type {
  AgentCardCacheMetadata,
  AgentConnectionState,
  AgentDeliveryMode,
  AgentErrorCategory,
  AgentInputMode,
  AgentPersistenceState,
  AgentProfile,
  AgentRun,
  AgentRunEvent,
  AgentRunEventKind,
  AgentTargetSnapshot,
  AgentTaskState,
  AgentTransportBinding,
  ValidationResult,
} from "./types.ts";

const BINDINGS = new Set<string>(["JSONRPC", "HTTP+JSON"]);
const CONNECTION_STATES = new Set<string>([
  "queued",
  "connecting",
  "streaming",
  "reconciling",
  "disconnected",
  "delivery-unknown",
  "settled",
]);
const PERSISTENCE_STATES = new Set<string>(["complete", "incomplete"]);
const DELIVERY_MODES = new Set<string>(["plan", "handover"]);
const INPUT_MODES = new Set<string>(["text/markdown", "text/plain"]);
const TASK_STATES = new Set<string>([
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
const ERROR_CATEGORIES = new Set<string>([
  "permission-denied",
  "auth-required",
  "auth-failed",
  "unsupported-auth",
  "unsupported-input-mode",
  "unsupported-transport",
  "network",
  "timeout",
  "protocol",
  "http",
  "storage-quota",
  "storage",
  "invalid-response",
  "aborted",
]);
const EVENT_KINDS = new Set<string>(["task", "message", "status-update", "artifact-update"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isOptionalString(record: Record<string, unknown>, key: string): boolean {
  return !(key in record) || typeof record[key] === "string";
}

function validateCacheMetadata(raw: unknown): ValidationResult<AgentCardCacheMetadata> {
  if (!isRecord(raw)) {
    return { valid: false, error: "cache must be an object" };
  }
  if (!isOptionalString(raw, "etag")) {
    return { valid: false, error: "cache.etag must be a string" };
  }
  if (!isOptionalString(raw, "lastModified")) {
    return { valid: false, error: "cache.lastModified must be a string" };
  }
  if (!isOptionalString(raw, "expiresAt")) {
    return { valid: false, error: "cache.expiresAt must be a string" };
  }
  const cache: { etag?: string; lastModified?: string; expiresAt?: string } = {};
  if (typeof raw.etag === "string") cache.etag = raw.etag;
  if (typeof raw.lastModified === "string") cache.lastModified = raw.lastModified;
  if (typeof raw.expiresAt === "string") cache.expiresAt = raw.expiresAt;
  return { valid: true, value: cache };
}

function validateTargetSnapshot(raw: unknown): ValidationResult<AgentTargetSnapshot> {
  if (!isRecord(raw)) {
    return { valid: false, error: "targetSnapshot must be an object" };
  }
  if (!isNonEmptyString(raw.id)) {
    return { valid: false, error: "targetSnapshot.id must be a non-empty string" };
  }
  if (!isNonEmptyString(raw.displayName)) {
    return { valid: false, error: "targetSnapshot.displayName must be a non-empty string" };
  }
  if (!isNonEmptyString(raw.cardUrl)) {
    return { valid: false, error: "targetSnapshot.cardUrl must be a non-empty string" };
  }
  if (!isNonEmptyString(raw.interfaceUrl)) {
    return { valid: false, error: "targetSnapshot.interfaceUrl must be a non-empty string" };
  }
  if (typeof raw.protocolBinding !== "string" || !BINDINGS.has(raw.protocolBinding)) {
    return { valid: false, error: "targetSnapshot.protocolBinding must be JSONRPC or HTTP+JSON" };
  }
  if (raw.protocolVersion !== "1.0") {
    return { valid: false, error: "targetSnapshot.protocolVersion must be 1.0" };
  }
  if (!isOptionalString(raw, "tenant")) {
    return { valid: false, error: "targetSnapshot.tenant must be a string" };
  }
  const snapshot: {
    id: string;
    displayName: string;
    cardUrl: string;
    interfaceUrl: string;
    protocolBinding: AgentTransportBinding;
    protocolVersion: "1.0";
    tenant?: string;
  } = {
    id: raw.id,
    displayName: raw.displayName,
    cardUrl: raw.cardUrl,
    interfaceUrl: raw.interfaceUrl,
    protocolBinding: raw.protocolBinding as AgentTransportBinding,
    protocolVersion: "1.0",
  };
  if (typeof raw.tenant === "string") snapshot.tenant = raw.tenant;
  return { valid: true, value: snapshot };
}

/**
 * Validates a raw IndexedDB record as an {@link AgentProfile}.
 *
 * @param raw - Untrusted value read from the `agents` object store.
 * @returns Validated profile or a descriptive failure.
 */
export function validateAgentProfile(raw: unknown): ValidationResult<AgentProfile> {
  if (!isRecord(raw)) {
    return { valid: false, error: "agent profile must be an object" };
  }
  if (!isNonEmptyString(raw.id)) {
    return { valid: false, error: "agent profile id must be a non-empty string" };
  }
  if (!isNonEmptyString(raw.cardUrl)) {
    return { valid: false, error: "agent profile cardUrl must be a non-empty string" };
  }
  if (!isNonEmptyString(raw.displayName)) {
    return { valid: false, error: "agent profile displayName must be a non-empty string" };
  }
  if (!isOptionalString(raw, "description")) {
    return { valid: false, error: "agent profile description must be a string" };
  }
  if (!isNonEmptyString(raw.selectedInterfaceUrl)) {
    return { valid: false, error: "agent profile selectedInterfaceUrl must be a non-empty string" };
  }
  if (typeof raw.protocolBinding !== "string" || !BINDINGS.has(raw.protocolBinding)) {
    return { valid: false, error: "agent profile protocolBinding must be JSONRPC or HTTP+JSON" };
  }
  if (raw.protocolVersion !== "1.0") {
    return { valid: false, error: "agent profile protocolVersion must be 1.0" };
  }
  if (!isNonEmptyString(raw.securityRevision)) {
    return { valid: false, error: "agent profile securityRevision must be a non-empty string" };
  }
  if (!isOptionalString(raw, "selectedSecurityRequirementFingerprint")) {
    return {
      valid: false,
      error: "agent profile selectedSecurityRequirementFingerprint must be a string",
    };
  }
  if (!isOptionalString(raw, "tenant")) {
    return { valid: false, error: "agent profile tenant must be a string" };
  }
  if (typeof raw.streaming !== "boolean") {
    return { valid: false, error: "agent profile streaming must be a boolean" };
  }
  if (!isStringArray(raw.defaultInputModes)) {
    return { valid: false, error: "agent profile defaultInputModes must be a string array" };
  }
  if (!isStringArray(raw.defaultOutputModes)) {
    return { valid: false, error: "agent profile defaultOutputModes must be a string array" };
  }
  if (typeof raw.isDefault !== "boolean") {
    return { valid: false, error: "agent profile isDefault must be a boolean" };
  }
  if (typeof raw.publicCardJson !== "string") {
    return { valid: false, error: "agent profile publicCardJson must be a string" };
  }
  const cacheResult = validateCacheMetadata(raw.cache);
  if (!cacheResult.valid) {
    return cacheResult;
  }
  if (!isNonEmptyString(raw.createdAt)) {
    return { valid: false, error: "agent profile createdAt must be a non-empty string" };
  }
  if (!isNonEmptyString(raw.updatedAt)) {
    return { valid: false, error: "agent profile updatedAt must be a non-empty string" };
  }
  if (!isOptionalString(raw, "deletedAt")) {
    return { valid: false, error: "agent profile deletedAt must be a string" };
  }

  const profile: {
    id: string;
    cardUrl: string;
    displayName: string;
    description?: string;
    selectedInterfaceUrl: string;
    protocolBinding: AgentTransportBinding;
    protocolVersion: "1.0";
    securityRevision: string;
    selectedSecurityRequirementFingerprint?: string;
    tenant?: string;
    streaming: boolean;
    defaultInputModes: string[];
    defaultOutputModes: string[];
    isDefault: boolean;
    publicCardJson: string;
    cache: AgentCardCacheMetadata;
    createdAt: string;
    updatedAt: string;
    deletedAt?: string;
  } = {
    id: raw.id,
    cardUrl: raw.cardUrl,
    displayName: raw.displayName,
    selectedInterfaceUrl: raw.selectedInterfaceUrl,
    protocolBinding: raw.protocolBinding as AgentTransportBinding,
    protocolVersion: "1.0",
    securityRevision: raw.securityRevision,
    streaming: raw.streaming,
    defaultInputModes: raw.defaultInputModes,
    defaultOutputModes: raw.defaultOutputModes,
    isDefault: raw.isDefault,
    publicCardJson: raw.publicCardJson,
    cache: cacheResult.value,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
  if (typeof raw.description === "string") profile.description = raw.description;
  if (typeof raw.selectedSecurityRequirementFingerprint === "string") {
    profile.selectedSecurityRequirementFingerprint = raw.selectedSecurityRequirementFingerprint;
  }
  if (typeof raw.tenant === "string") profile.tenant = raw.tenant;
  if (typeof raw.deletedAt === "string") profile.deletedAt = raw.deletedAt;
  return { valid: true, value: profile };
}

/**
 * Validates a raw IndexedDB record as an {@link AgentRun}.
 *
 * @param raw - Untrusted value read from the `agentRuns` object store.
 * @returns Validated run record or a descriptive failure.
 */
export function validateAgentRun(raw: unknown): ValidationResult<AgentRun> {
  if (!isRecord(raw)) {
    return { valid: false, error: "agent run must be an object" };
  }
  if (!isNonEmptyString(raw.id)) {
    return { valid: false, error: "agent run id must be a non-empty string" };
  }
  if (!isNonEmptyString(raw.sessionId)) {
    return { valid: false, error: "agent run sessionId must be a non-empty string" };
  }
  if (!isNonEmptyString(raw.agentId)) {
    return { valid: false, error: "agent run agentId must be a non-empty string" };
  }
  if (typeof raw.deliveryMode !== "string" || !DELIVERY_MODES.has(raw.deliveryMode)) {
    return { valid: false, error: "agent run deliveryMode must be plan or handover" };
  }
  if (!isStringArray(raw.selectedNoteIds)) {
    return { valid: false, error: "agent run selectedNoteIds must be a string array" };
  }
  const snapshotResult = validateTargetSnapshot(raw.targetSnapshot);
  if (!snapshotResult.valid) {
    return snapshotResult;
  }
  if (!isNonEmptyString(raw.messageId)) {
    return { valid: false, error: "agent run messageId must be a non-empty string" };
  }
  if (!isOptionalString(raw, "taskId")) {
    return { valid: false, error: "agent run taskId must be a string" };
  }
  if (!isOptionalString(raw, "contextId")) {
    return { valid: false, error: "agent run contextId must be a string" };
  }
  if (typeof raw.requestText !== "string") {
    return { valid: false, error: "agent run requestText must be a string" };
  }
  if (typeof raw.negotiatedInputMode !== "string" || !INPUT_MODES.has(raw.negotiatedInputMode)) {
    return {
      valid: false,
      error: "agent run negotiatedInputMode must be text/markdown or text/plain",
    };
  }
  if (!isOptionalString(raw, "selectedSecurityRequirementFingerprint")) {
    return {
      valid: false,
      error: "agent run selectedSecurityRequirementFingerprint must be a string",
    };
  }
  if (!isNonEmptyString(raw.securityRevision)) {
    return { valid: false, error: "agent run securityRevision must be a non-empty string" };
  }
  if (
    "taskState" in raw && (typeof raw.taskState !== "string" || !TASK_STATES.has(raw.taskState))
  ) {
    return { valid: false, error: "agent run taskState is not a supported A2A task state" };
  }
  if (typeof raw.connectionState !== "string" || !CONNECTION_STATES.has(raw.connectionState)) {
    return { valid: false, error: "agent run connectionState is invalid" };
  }
  if (typeof raw.persistenceState !== "string" || !PERSISTENCE_STATES.has(raw.persistenceState)) {
    return { valid: false, error: "agent run persistenceState must be complete or incomplete" };
  }
  if (
    "errorCategory" in raw &&
    (typeof raw.errorCategory !== "string" || !ERROR_CATEGORIES.has(raw.errorCategory))
  ) {
    return { valid: false, error: "agent run errorCategory is invalid" };
  }
  if (!isOptionalString(raw, "errorMessage")) {
    return { valid: false, error: "agent run errorMessage must be a string" };
  }
  if (!isNonEmptyString(raw.createdAt)) {
    return { valid: false, error: "agent run createdAt must be a non-empty string" };
  }
  if (!isNonEmptyString(raw.updatedAt)) {
    return { valid: false, error: "agent run updatedAt must be a non-empty string" };
  }

  const run: {
    id: string;
    sessionId: string;
    agentId: string;
    deliveryMode: AgentDeliveryMode;
    selectedNoteIds: string[];
    targetSnapshot: AgentTargetSnapshot;
    messageId: string;
    taskId?: string;
    contextId?: string;
    requestText: string;
    negotiatedInputMode: AgentInputMode;
    selectedSecurityRequirementFingerprint?: string;
    securityRevision: string;
    taskState?: AgentTaskState;
    connectionState: AgentConnectionState;
    persistenceState: AgentPersistenceState;
    errorCategory?: AgentErrorCategory;
    errorMessage?: string;
    createdAt: string;
    updatedAt: string;
  } = {
    id: raw.id,
    sessionId: raw.sessionId,
    agentId: raw.agentId,
    deliveryMode: raw.deliveryMode as AgentDeliveryMode,
    selectedNoteIds: raw.selectedNoteIds,
    targetSnapshot: snapshotResult.value,
    messageId: raw.messageId,
    requestText: raw.requestText,
    negotiatedInputMode: raw.negotiatedInputMode as AgentInputMode,
    securityRevision: raw.securityRevision,
    connectionState: raw.connectionState as AgentConnectionState,
    persistenceState: raw.persistenceState as AgentPersistenceState,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
  if (typeof raw.taskId === "string") run.taskId = raw.taskId;
  if (typeof raw.contextId === "string") run.contextId = raw.contextId;
  if (typeof raw.selectedSecurityRequirementFingerprint === "string") {
    run.selectedSecurityRequirementFingerprint = raw.selectedSecurityRequirementFingerprint;
  }
  if (typeof raw.taskState === "string") run.taskState = raw.taskState as AgentTaskState;
  if (typeof raw.errorCategory === "string") {
    run.errorCategory = raw.errorCategory as AgentErrorCategory;
  }
  if (typeof raw.errorMessage === "string") run.errorMessage = raw.errorMessage;
  return { valid: true, value: run };
}

/**
 * Validates a raw IndexedDB record as an {@link AgentRunEvent}.
 *
 * @param raw - Untrusted value read from the `agentRunEvents` object store.
 * @returns Validated run event or a descriptive failure.
 */
export function validateAgentRunEvent(raw: unknown): ValidationResult<AgentRunEvent> {
  if (!isRecord(raw)) {
    return { valid: false, error: "agent run event must be an object" };
  }
  if (!isNonEmptyString(raw.runId)) {
    return { valid: false, error: "agent run event runId must be a non-empty string" };
  }
  if (
    typeof raw.sequence !== "number" || !Number.isInteger(raw.sequence) || raw.sequence < 1
  ) {
    return { valid: false, error: "agent run event sequence must be a positive integer" };
  }
  if (typeof raw.kind !== "string" || !EVENT_KINDS.has(raw.kind)) {
    return { valid: false, error: "agent run event kind is invalid" };
  }
  if (typeof raw.payloadJson !== "string") {
    return { valid: false, error: "agent run event payloadJson must be a string" };
  }
  if (!isNonEmptyString(raw.receivedAt)) {
    return { valid: false, error: "agent run event receivedAt must be a non-empty string" };
  }
  return {
    valid: true,
    value: {
      runId: raw.runId,
      sequence: raw.sequence,
      kind: raw.kind as AgentRunEventKind,
      payloadJson: raw.payloadJson,
      receivedAt: raw.receivedAt,
    },
  };
}
