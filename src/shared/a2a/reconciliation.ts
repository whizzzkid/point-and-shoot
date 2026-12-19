/// <reference lib="dom" />
/**
 * Visibility-scoped reconciliation for interrupted A2A runs.
 *
 * Reconciles known nonterminal tasks through `SubscribeToTask` (when streaming is advertised) or
 * `GetTask` fallback. Never replays an initial send for an outcome without a server task id.
 *
 * @module
 */

import { QuotaExceededError } from "../store.ts";
import { appendRunEvent, updateRunSnapshot } from "./run-repository.ts";
import { isInterruptedTaskState, isTerminalTaskState, reduceRunEvent } from "./run-reducer.ts";
import type { AgentProfile, AgentRun, AgentTransport } from "./types.ts";

/** Options for reconciling one persisted {@link AgentRun}. */
export interface ReconcileRunOptions {
  readonly run: AgentRun;
  readonly profile: AgentProfile;
  readonly transport: AgentTransport;
  readonly signal: AbortSignal;
  readonly headers?: Readonly<Record<string, string>>;
  readonly now?: () => string;
}

/**
 * Reconciles one interrupted or nonterminal run, yielding each persisted {@link AgentRun}
 * snapshot as remote updates arrive.
 *
 * @param options - Run snapshot, profile, transport, signal, and optional headers.
 * @returns Async sequence of persisted run snapshots.
 */
export async function* reconcileRun(options: ReconcileRunOptions): AsyncGenerator<AgentRun> {
  const now = options.now ?? (() => new Date().toISOString());
  let current = options.run;

  if (
    current.taskState !== undefined &&
    (isTerminalTaskState(current.taskState) || isInterruptedTaskState(current.taskState))
  ) {
    return;
  }

  // Never replay an initial send whose remote outcome is uncertain.
  const taskId = current.taskId;
  if (taskId === undefined) {
    const unknown = await updateRunSnapshot({
      ...current,
      connectionState: "delivery-unknown",
      updatedAt: now(),
    });
    if (unknown !== null) yield unknown;
    return;
  }

  const reconciling = await updateRunSnapshot({
    ...current,
    connectionState: "reconciling",
    updatedAt: now(),
  });
  if (reconciling === null) return;
  current = reconciling;
  yield current;

  const taskRequest: {
    profile: AgentProfile;
    taskId: string;
    headers?: Readonly<Record<string, string>>;
  } = {
    profile: options.profile,
    taskId,
  };
  if (options.headers !== undefined) {
    taskRequest.headers = options.headers;
  }

  const persistResponse = async (
    response: Parameters<typeof reduceRunEvent>[1],
  ): Promise<AgentRun | null> => {
    const timestamp = now();
    const { kind, nextRun } = reduceRunEvent(current, response, timestamp);
    try {
      const appended = await appendRunEvent(
        current.id,
        { kind, payloadJson: JSON.stringify(response), receivedAt: timestamp },
        nextRun,
      );
      if (appended === null) return null;
      current = appended.run;
      return current;
    } catch (error) {
      if (error instanceof QuotaExceededError) {
        const incomplete = await updateRunSnapshot({
          ...current,
          persistenceState: "incomplete",
          connectionState: "disconnected",
          errorCategory: "storage-quota",
          errorMessage: error.message,
          updatedAt: timestamp,
        });
        if (incomplete !== null) current = incomplete;
      }
      throw error;
    }
  };

  let receivedAny = false;
  if (options.profile.streaming) {
    try {
      for await (const event of options.transport.subscribe(taskRequest, options.signal)) {
        receivedAny = true;
        const saved = await persistResponse(event);
        if (saved === null) return;
        yield saved;
      }
      if (
        receivedAny &&
        current.taskState !== undefined &&
        (isTerminalTaskState(current.taskState) || isInterruptedTaskState(current.taskState))
      ) {
        return;
      }
    } catch (error) {
      if (options.signal.aborted || error instanceof QuotaExceededError) {
        const updated = await updateRunSnapshot({
          ...current,
          connectionState: "disconnected",
          updatedAt: now(),
        });
        if (updated !== null) yield updated;
        return;
      }
      // Fall through to GetTask polling on unsupported or transient subscription failure.
    }
  }

  try {
    const task = await options.transport.getTask(taskRequest, options.signal);
    const saved = await persistResponse({ task });
    if (saved !== null) yield saved;
  } catch (error) {
    const timestamp = now();
    const failed = await updateRunSnapshot({
      ...current,
      connectionState: "disconnected",
      errorCategory: options.signal.aborted ? "aborted" : "network",
      errorMessage: error instanceof Error ? error.message : "Failed to refresh task status",
      updatedAt: timestamp,
    });
    if (failed !== null) yield failed;
  }
}

/**
 * Serially refreshes nonterminal runs in the currently visible history page using `getTask`
 * (one active network operation at a time, never fanning out across the whole ledger).
 *
 * @param runs - Visible page of runs.
 * @param getProfile - Lookup for each run's agent profile.
 * @param transport - Extension transport adapter.
 * @param signal - Caller-owned abort signal.
 * @param getHeaders - Optional auth header builder per profile.
 * @returns Updated run snapshots in order.
 */
export async function refreshVisibleRuns(
  runs: readonly AgentRun[],
  getProfile: (agentId: string) => Promise<AgentProfile | null>,
  transport: AgentTransport,
  signal: AbortSignal,
  getHeaders?: (profile: AgentProfile) => Promise<Readonly<Record<string, string>> | undefined>,
  now: () => string = () => new Date().toISOString(),
): Promise<AgentRun[]> {
  const updated: AgentRun[] = [];
  for (const run of runs) {
    if (signal.aborted) break;
    if (run.taskId === undefined) continue;
    if (
      run.taskState !== undefined &&
      (isTerminalTaskState(run.taskState) || isInterruptedTaskState(run.taskState))
    ) {
      continue;
    }
    const profile = await getProfile(run.agentId);
    if (profile === null || profile.deletedAt !== undefined) continue;

    const headers = getHeaders !== undefined ? await getHeaders(profile) : undefined;
    const req: {
      profile: AgentProfile;
      taskId: string;
      headers?: Readonly<Record<string, string>>;
    } = { profile, taskId: run.taskId };
    if (headers !== undefined) req.headers = headers;

    try {
      const task = await transport.getTask(req, signal);
      const timestamp = now();
      const { kind, nextRun } = reduceRunEvent(run, { task }, timestamp);
      const appended = await appendRunEvent(
        run.id,
        { kind, payloadJson: JSON.stringify({ task }), receivedAt: timestamp },
        nextRun,
      );
      if (appended !== null) updated.push(appended.run);
    } catch {
      // Keep the prior persisted state intact when a single background refresh fails.
    }
  }
  return updated;
}
