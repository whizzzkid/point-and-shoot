/// <reference lib="dom" />
/**
 * Bounded pagination and detail loader for session-grouped A2A delivery history.
 *
 * Joins `sessions` with `agentRuns` and lazily reads `agentRunEvents` only when a single run is
 * inspected so large histories stay lightweight on open.
 *
 * @module
 */

import { type MaterializedRunOutput, materializeRunOutput } from "../shared/a2a/run-reducer.ts";
import {
  getRun,
  listRunEvents,
  listRunsForSession,
  type RunPage,
} from "../shared/a2a/run-repository.ts";
import type { AgentRun } from "../shared/a2a/types.ts";
import type { Session } from "../shared/schema.ts";
import { deleteSession, listSessions, openStore } from "../shared/store.ts";

/** One historical session paired with its newest bounded page of A2A delivery runs. */
export interface SessionHistoryEntry {
  readonly session: Session;
  readonly runs: readonly AgentRun[];
  readonly nextRunCursor?: string;
  readonly invalidRunCount: number;
}

/** One bounded page of session history entries ordered newest activity first. */
export interface HistoryPage {
  readonly entries: readonly SessionHistoryEntry[];
  readonly totalSessions: number;
  readonly hasMore: boolean;
  readonly nextOffset: number;
}

/** Full materialized view of one persisted run read lazily for the run-detail screen. */
export interface RunDetailData {
  readonly run: AgentRun;
  readonly output: MaterializedRunOutput;
  readonly invalidEventCount: number;
}

/** Pagination parameters for {@link loadSessionHistoryPage}. */
export interface LoadSessionHistoryPageOptions {
  /** Maximum number of sessions returned in this page (defaults to 10). */
  readonly limit?: number;
  /** Zero-based offset into the newest-first session list (defaults to 0). */
  readonly offset?: number;
  /** Maximum number of nested runs initially loaded per session (defaults to 5). */
  readonly runsPerSession?: number;
}

function sessionSortTimestamp(session: Session): string {
  return session.endedAt ?? session.createdAt;
}

/**
 * Loads one bounded page of persisted sessions paired with their newest nested A2A runs.
 *
 * @param options - Page size, offset, and initial nested run count per session.
 * @returns Paginated session entries ordered newest first.
 */
export async function loadSessionHistoryPage(
  options: LoadSessionHistoryPageOptions = {},
): Promise<HistoryPage> {
  const limit = options.limit ?? 10;
  const offset = options.offset ?? 0;
  const runsPerSession = options.runsPerSession ?? 5;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error("History page limit must be a positive integer");
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error("History page offset must be a non-negative integer");
  }
  if (!Number.isInteger(runsPerSession) || runsPerSession <= 0) {
    throw new Error("Runs per session limit must be a positive integer");
  }

  const db = await openStore();
  let sessions: Session[];
  try {
    sessions = await listSessions(db);
  } finally {
    db.close();
  }

  sessions.sort((a, b) =>
    sessionSortTimestamp(b).localeCompare(sessionSortTimestamp(a)) || b.id.localeCompare(a.id)
  );
  const totalSessions = sessions.length;
  const slice = sessions.slice(offset, offset + limit);
  const entries: SessionHistoryEntry[] = [];

  for (const session of slice) {
    const runPage = await listRunsForSession(session.id, { limit: runsPerSession });
    const entry: {
      session: Session;
      runs: readonly AgentRun[];
      nextRunCursor?: string;
      invalidRunCount: number;
    } = {
      session,
      runs: runPage.items,
      invalidRunCount: runPage.invalidCount,
    };
    if (runPage.nextCursor !== undefined) {
      entry.nextRunCursor = runPage.nextCursor;
    }
    entries.push(entry);
  }

  const nextOffset = offset + slice.length;
  return {
    entries,
    totalSessions,
    hasMore: nextOffset < totalSessions,
    nextOffset,
  };
}

/**
 * Loads the next bounded page of runs nested under one session.
 *
 * @param sessionId - Session identifier to expand.
 * @param cursor - Continuation cursor from the prior {@link RunPage}.
 * @param limit - Maximum number of runs to return (defaults to 10).
 * @returns Next run page.
 */
export function loadMoreRunsForSession(
  sessionId: string,
  cursor: string,
  limit = 10,
): Promise<RunPage> {
  return listRunsForSession(sessionId, { cursor, limit });
}

/**
 * Reads one run snapshot and lazily materializes its ordered persisted events.
 *
 * @param runId - Identifier of the run to inspect.
 * @returns Run snapshot plus safe derived output, or `null` when absent.
 */
export async function loadRunDetail(runId: string): Promise<RunDetailData | null> {
  const run = await getRun(runId);
  if (run === null) return null;
  const { events, invalidCount } = await listRunEvents(runId);
  return {
    run,
    output: materializeRunOutput(events),
    invalidEventCount: invalidCount,
  };
}

/**
 * Aborts any in-flight stream and cascades deletion of a session, its notes, prompts, responses,
 * runs, and run events while keeping configured agent profiles intact.
 *
 * @param sessionId - Identifier of the session to delete.
 * @param abortActive - Callback stopping any active A2A stream before removing the records.
 */
export async function deleteHistoricalSession(
  sessionId: string,
  abortActive: () => void,
): Promise<void> {
  abortActive();
  const db = await openStore();
  try {
    await deleteSession(db, sessionId);
  } finally {
    db.close();
  }
}
