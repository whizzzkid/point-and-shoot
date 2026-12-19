/// <reference lib="dom" />
/**
 * Append-only IndexedDB ledger for A2A delivery runs and ordered protocol events.
 *
 * Uses bounded cursor pagination keyed on `(updatedAt, id)` descending so large histories never
 * load into memory at startup.
 *
 * @module
 */

import {
  AGENT_RUN_EVENTS_STORE,
  AGENT_RUNS_STORE,
  isQuotaExceeded,
  openStore,
  promisifyRequest,
  promisifyTransaction,
  QuotaExceededError,
  RecordValidationError,
} from "../store.ts";
import { isTerminalTaskState } from "./run-reducer.ts";
import type { AgentRun, AgentRunEvent, AgentRunEventKind } from "./types.ts";
import { validateAgentRun, validateAgentRunEvent } from "./validation.ts";

/** Options for bounded cursor-paged run queries. */
export interface ListRunsOptions {
  /** Maximum number of valid runs to return (defaults to 20). */
  readonly limit?: number;
  /** Opaque cursor returned by a previous page. */
  readonly cursor?: string;
}

/** One bounded page of run snapshots plus an optional continuation cursor. */
export interface RunPage {
  readonly items: readonly AgentRun[];
  readonly nextCursor?: string;
  readonly invalidCount: number;
}

/** Draft event appended via {@link appendRunEvent} before sequence allocation. */
export interface RunEventDraft {
  readonly kind: AgentRunEventKind;
  readonly payloadJson: string;
  readonly receivedAt: string;
}

const DEFAULT_PAGE_LIMIT = 20;

function encodeCursor(run: AgentRun): string {
  return JSON.stringify([run.updatedAt, run.id]);
}

function decodeCursor(cursor: string | undefined): [string, string] | null {
  if (cursor === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(cursor);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string"
    ) {
      return [parsed[0], parsed[1]];
    }
  } catch {
    // Invalid cursors fall through cleanly.
  }
  throw new Error("Invalid run pagination cursor");
}

function isBeforeCursor(run: AgentRun, boundary: [string, string]): boolean {
  const [cursorUpdatedAt, cursorId] = boundary;
  if (run.updatedAt < cursorUpdatedAt) return true;
  if (run.updatedAt === cursorUpdatedAt && run.id < cursorId) return true;
  return false;
}

/**
 * Inserts a new queued run record before the first outbound network request.
 *
 * @param run - Initial validated {@link AgentRun}.
 * @throws {QuotaExceededError} When storage quota is exhausted.
 */
export async function createRun(run: AgentRun): Promise<void> {
  const validation = validateAgentRun(run);
  if (!validation.valid) {
    throw new RecordValidationError(validation.error);
  }
  const db = await openStore();
  try {
    const tx = db.transaction(AGENT_RUNS_STORE, "readwrite");
    tx.objectStore(AGENT_RUNS_STORE).put(validation.value);
    await promisifyTransaction(tx);
  } catch (error) {
    if (isQuotaExceeded(error)) throw new QuotaExceededError(error);
    throw error;
  } finally {
    db.close();
  }
}

/**
 * Reads and validates one run by id.
 *
 * @param id - Run identifier.
 * @returns Validated run or `null` when absent.
 */
export async function getRun(id: string): Promise<AgentRun | null> {
  const db = await openStore();
  try {
    const tx = db.transaction(AGENT_RUNS_STORE, "readonly");
    const raw = await promisifyRequest(tx.objectStore(AGENT_RUNS_STORE).get(id));
    if (raw === undefined) return null;
    const result = validateAgentRun(raw);
    if (!result.valid) throw new RecordValidationError(result.error);
    return result.value;
  } finally {
    db.close();
  }
}

/**
 * Updates an existing run snapshot without resurrecting a run that was concurrently deleted.
 *
 * @param run - Updated run snapshot.
 * @returns The persisted run, or `null` if the run no longer exists.
 * @throws {QuotaExceededError} When storage quota is exhausted.
 */
export async function updateRunSnapshot(run: AgentRun): Promise<AgentRun | null> {
  const validation = validateAgentRun(run);
  if (!validation.valid) {
    throw new RecordValidationError(validation.error);
  }
  const db = await openStore();
  try {
    const tx = db.transaction(AGENT_RUNS_STORE, "readwrite");
    const store = tx.objectStore(AGENT_RUNS_STORE);
    const existing = await promisifyRequest(store.get(run.id));
    if (existing === undefined) {
      await promisifyTransaction(tx);
      return null;
    }
    store.put(validation.value);
    await promisifyTransaction(tx);
    return validation.value;
  } catch (error) {
    if (isQuotaExceeded(error)) throw new QuotaExceededError(error);
    throw error;
  } finally {
    db.close();
  }
}

/**
 * Atomically allocates the next event sequence number for `runId`, appends the event, and
 * updates the materialized run snapshot in one readwrite transaction.
 *
 * Returns `null` without writing when the run was already deleted (for example by session deletion
 * during an active stream), preventing late callbacks from resurrecting removed history.
 *
 * @param runId - Target run identifier.
 * @param draft - Event kind, payload JSON, and arrival timestamp.
 * @param nextSnapshot - Materialized run snapshot resulting from reducing this event.
 * @returns The persisted event and updated run snapshot, or `null` if the run no longer exists.
 * @throws {QuotaExceededError} When storage quota is exhausted.
 */
export async function appendRunEvent(
  runId: string,
  draft: RunEventDraft,
  nextSnapshot: AgentRun,
): Promise<{ readonly event: AgentRunEvent; readonly run: AgentRun } | null> {
  const runValidation = validateAgentRun(nextSnapshot);
  if (!runValidation.valid) {
    throw new RecordValidationError(runValidation.error);
  }
  const db = await openStore();
  try {
    const tx = db.transaction([AGENT_RUNS_STORE, AGENT_RUN_EVENTS_STORE], "readwrite");
    const runsStore = tx.objectStore(AGENT_RUNS_STORE);
    const eventsStore = tx.objectStore(AGENT_RUN_EVENTS_STORE);

    const existingRun = await promisifyRequest(runsStore.get(runId));
    if (existingRun === undefined) {
      await promisifyTransaction(tx);
      return null;
    }

    const lastSequence = await new Promise<number>((resolve, reject) => {
      const range = IDBKeyRange.bound([runId, 0], [runId, Number.MAX_SAFE_INTEGER]);
      const req = eventsStore.openKeyCursor(range, "prev");
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve(0);
          return;
        }
        const key = cursor.primaryKey;
        const seq = Array.isArray(key) && typeof key[1] === "number" ? key[1] : 0;
        resolve(seq);
      };
      req.onerror = () => reject(req.error);
    });

    const event: AgentRunEvent = {
      runId,
      sequence: lastSequence + 1,
      kind: draft.kind,
      payloadJson: draft.payloadJson,
      receivedAt: draft.receivedAt,
    };
    const eventValidation = validateAgentRunEvent(event);
    if (!eventValidation.valid) {
      tx.abort();
      throw new RecordValidationError(eventValidation.error);
    }

    eventsStore.put(eventValidation.value);
    runsStore.put(runValidation.value);
    await promisifyTransaction(tx);
    return { event: eventValidation.value, run: runValidation.value };
  } catch (error) {
    if (isQuotaExceeded(error)) throw new QuotaExceededError(error);
    throw error;
  } finally {
    db.close();
  }
}

async function queryRunsPage(
  predicate: (run: AgentRun) => boolean,
  options: ListRunsOptions,
): Promise<RunPage> {
  const limit = options.limit ?? DEFAULT_PAGE_LIMIT;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error("Run page limit must be a positive integer");
  }
  const boundary = decodeCursor(options.cursor);
  const db = await openStore();
  try {
    const tx = db.transaction(AGENT_RUNS_STORE, "readonly");
    const index = tx.objectStore(AGENT_RUNS_STORE).index("updatedAt");
    const matches: AgentRun[] = [];
    let invalidCount = 0;

    await new Promise<void>((resolve, reject) => {
      const req = index.openCursor(null, "prev");
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve();
          return;
        }
        const result = validateAgentRun(cursor.value);
        if (!result.valid) {
          invalidCount += 1;
        } else if (predicate(result.value)) {
          matches.push(result.value);
        }
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });

    // Ensure deterministic tie-breaking on `(updatedAt desc, id desc)`.
    matches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
    const afterCursor = boundary === null
      ? matches
      : matches.filter((run) => isBeforeCursor(run, boundary));
    const slice = afterCursor.slice(0, limit);
    const hasMore = afterCursor.length > limit;
    const lastItem = slice[slice.length - 1];
    if (hasMore && lastItem !== undefined) {
      return { items: slice, nextCursor: encodeCursor(lastItem), invalidCount };
    }
    return { items: slice, invalidCount };
  } finally {
    db.close();
  }
}

/**
 * Lists a bounded page of runs belonging to one session, newest update first.
 *
 * @param sessionId - Session identifier to filter by.
 * @param options - Page size and optional continuation cursor.
 * @returns One page of validated runs.
 */
export function listRunsForSession(
  sessionId: string,
  options: ListRunsOptions = {},
): Promise<RunPage> {
  return queryRunsPage((run) => run.sessionId === sessionId, options);
}

/**
 * Lists a bounded page of nonterminal runs eligible for reconciliation.
 *
 * @param options - Page size and optional continuation cursor.
 * @returns One page of validated nonterminal runs.
 */
export function listNonterminalRuns(options: ListRunsOptions = {}): Promise<RunPage> {
  return queryRunsPage(
    (run) =>
      run.taskId !== undefined &&
      (run.taskState === undefined || !isTerminalTaskState(run.taskState)),
    options,
  );
}

/**
 * Lazily loads all ordered protocol events for one run in ascending sequence order.
 *
 * @param runId - Run identifier.
 * @returns Ordered validated events plus count of skipped invalid entries.
 */
export async function listRunEvents(
  runId: string,
): Promise<{ readonly events: readonly AgentRunEvent[]; readonly invalidCount: number }> {
  const db = await openStore();
  try {
    const tx = db.transaction(AGENT_RUN_EVENTS_STORE, "readonly");
    const raws = await promisifyRequest(
      tx.objectStore(AGENT_RUN_EVENTS_STORE).index("runId").getAll(runId),
    );
    const events: AgentRunEvent[] = [];
    let invalidCount = 0;
    for (const raw of raws) {
      const result = validateAgentRunEvent(raw);
      if (result.valid) events.push(result.value);
      else invalidCount += 1;
    }
    events.sort((a, b) => a.sequence - b.sequence);
    return { events, invalidCount };
  } finally {
    db.close();
  }
}

/**
 * Transactionally deletes every run and event associated with `sessionId`.
 *
 * @param sessionId - Session identifier whose A2A history should be removed.
 */
export async function deleteRunsForSession(sessionId: string): Promise<void> {
  const db = await openStore();
  try {
    const tx = db.transaction([AGENT_RUNS_STORE, AGENT_RUN_EVENTS_STORE], "readwrite");
    const runsStore = tx.objectStore(AGENT_RUNS_STORE);
    const eventsStore = tx.objectStore(AGENT_RUN_EVENTS_STORE);
    const runKeysReq = runsStore.index("sessionId").getAllKeys(sessionId);
    runKeysReq.onsuccess = () => {
      for (const runKey of runKeysReq.result) {
        runsStore.delete(runKey);
        const eventsCursorReq = eventsStore.index("runId").openKeyCursor(IDBKeyRange.only(runKey));
        eventsCursorReq.onsuccess = () => {
          const cursor = eventsCursorReq.result;
          if (!cursor) return;
          eventsStore.delete(cursor.primaryKey);
          cursor.continue();
        };
      }
    };
    await promisifyTransaction(tx);
  } finally {
    db.close();
  }
}
