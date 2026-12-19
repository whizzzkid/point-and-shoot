/// <reference lib="dom" />

import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { isTerminalTaskState } from "../shared/a2a/run-reducer.ts";
import type { AgentConnectionState, AgentRun, AgentTaskState } from "../shared/a2a/types.ts";
import { Badge, Button, Dialog } from "../ui/components/index.ts";
import type { SidePanelAgentController } from "./agent-run-controller.ts";
import {
  deleteHistoricalSession,
  loadMoreRunsForSession,
  loadSessionHistoryPage,
  type SessionHistoryEntry,
} from "./history-model.ts";

/** Props accepted by {@link HistoryView}. */
export interface HistoryViewProps {
  readonly agentController: SidePanelAgentController;
  readonly onOpenRun: (runId: string) => void;
  readonly onSessionDeleted?: (sessionId: string) => void;
}

type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";

function taskBadge(run: AgentRun): { label: string; tone: BadgeTone } {
  const state: AgentTaskState | undefined = run.taskState;
  if (state === undefined) {
    return run.connectionState === "settled" && run.errorCategory === undefined
      ? { label: "Direct reply", tone: "success" }
      : { label: "No task state", tone: "neutral" };
  }
  switch (state) {
    case "TASK_STATE_SUBMITTED":
      return { label: "Submitted", tone: "neutral" };
    case "TASK_STATE_WORKING":
      return { label: "Working", tone: "accent" };
    case "TASK_STATE_COMPLETED":
      return { label: "Completed", tone: "success" };
    case "TASK_STATE_FAILED":
      return { label: "Failed", tone: "danger" };
    case "TASK_STATE_INPUT_REQUIRED":
      return { label: "Input required", tone: "warning" };
    case "TASK_STATE_AUTH_REQUIRED":
      return { label: "Auth required", tone: "warning" };
    case "TASK_STATE_CANCELED":
      return { label: "Canceled", tone: "neutral" };
    case "TASK_STATE_REJECTED":
      return { label: "Rejected", tone: "danger" };
    default:
      return { label: "Unspecified", tone: "neutral" };
  }
}

function connectionBadge(state: AgentConnectionState): { label: string; tone: BadgeTone } {
  switch (state) {
    case "queued":
      return { label: "Queued", tone: "neutral" };
    case "connecting":
      return { label: "Connecting", tone: "accent" };
    case "streaming":
      return { label: "Streaming", tone: "accent" };
    case "reconciling":
      return { label: "Reconciling", tone: "accent" };
    case "disconnected":
      return { label: "Disconnected", tone: "warning" };
    case "delivery-unknown":
      return { label: "Delivery unknown", tone: "warning" };
    case "settled":
      return { label: "Settled", tone: "success" };
  }
}

/**
 * Renders bounded session-grouped A2A delivery history with serial active-run refresh,
 * run-detail drill-down, and cascading session deletion.
 *
 * @param props Agent controller, run-detail callback, and optional delete notification.
 * @returns History view workspace.
 */
export function HistoryView(
  { agentController, onOpenRun, onSessionDeleted }: HistoryViewProps,
): JSX.Element {
  const [entries, setEntries] = useState<readonly SessionHistoryEntry[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [nextOffset, setNextOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string>();
  const [confirmDelete, setConfirmDelete] = useState<SessionHistoryEntry>();

  const loadInitial = (): void => {
    setLoading(true);
    setError(undefined);
    void loadSessionHistoryPage({ limit: 10, offset: 0, runsPerSession: 5 })
      .then((page) => {
        setEntries(page.entries);
        setHasMore(page.hasMore);
        setNextOffset(page.nextOffset);
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : "Could not load delivery history.");
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    loadInitial();
  }, []);

  const visibleRuns = entries.flatMap((entry) => entry.runs);
  const hasNonterminalVisible = visibleRuns.some((run) =>
    run.taskId !== undefined &&
    (run.taskState === undefined || !isTerminalTaskState(run.taskState))
  );

  const handleRefreshActive = (): void => {
    if (refreshing) return;
    setRefreshing(true);
    setError(undefined);
    void agentController.refreshVisible(visibleRuns)
      .then((updated) => {
        if (updated.length === 0) return;
        const byId = new Map(updated.map((run) => [run.id, run]));
        setEntries((current) =>
          current.map((entry) => ({
            ...entry,
            runs: entry.runs.map((run) => byId.get(run.id) ?? run),
          }))
        );
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : "Could not refresh active runs.");
      })
      .finally(() => setRefreshing(false));
  };

  const handleLoadMoreSessions = (): void => {
    setLoading(true);
    setError(undefined);
    void loadSessionHistoryPage({ limit: 10, offset: nextOffset, runsPerSession: 5 })
      .then((page) => {
        setEntries((current) => [...current, ...page.entries]);
        setHasMore(page.hasMore);
        setNextOffset(page.nextOffset);
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : "Could not load more sessions.");
      })
      .finally(() => setLoading(false));
  };

  const handleLoadMoreRuns = (entry: SessionHistoryEntry): void => {
    if (entry.nextRunCursor === undefined) return;
    setError(undefined);
    void loadMoreRunsForSession(entry.session.id, entry.nextRunCursor, 10)
      .then((page) => {
        setEntries((current) =>
          current.map((item) => {
            if (item.session.id !== entry.session.id) return item;
            const next: {
              session: SessionHistoryEntry["session"];
              runs: readonly AgentRun[];
              nextRunCursor?: string;
              invalidRunCount: number;
            } = {
              session: item.session,
              runs: [...item.runs, ...page.items],
              invalidRunCount: item.invalidRunCount + page.invalidCount,
            };
            if (page.nextCursor !== undefined) next.nextRunCursor = page.nextCursor;
            return next;
          })
        );
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : "Could not load more runs.");
      });
  };

  const handleConfirmDelete = (): void => {
    const target = confirmDelete;
    if (target === undefined) return;
    setConfirmDelete(undefined);
    setError(undefined);
    void deleteHistoricalSession(target.session.id, () => agentController.abort())
      .then(() => {
        setEntries((current) => current.filter((item) => item.session.id !== target.session.id));
        onSessionDeleted?.(target.session.id);
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : "Could not delete the session.");
      });
  };

  return (
    <section aria-label="Delivery history" className="ps-history">
      <header className="ps-history__header">
        <div>
          <p className="ps-eyebrow">Local ledger</p>
          <h2>History</h2>
        </div>
        <Button
          disabled={refreshing || !hasNonterminalVisible}
          onClick={handleRefreshActive}
          size="sm"
          variant="secondary"
        >
          {refreshing ? "Refreshing…" : "Refresh active"}
        </Button>
      </header>

      {error === undefined ? null : <p className="ps-panel-error" role="alert">{error}</p>}

      {loading && entries.length === 0
        ? <p className="ps-history__empty">Loading history…</p>
        : entries.length === 0
        ? (
          <p className="ps-history__empty">
            No captured sessions yet. Capture a note or send a plan to record history here.
          </p>
        )
        : (
          <div className="ps-history__sessions">
            {entries.map((entry) => (
              <article
                className="ps-history-session"
                data-session-id={entry.session.id}
                key={entry.session.id}
              >
                <div className="ps-history-session__header">
                  <div>
                    <h3>{entry.session.name}</h3>
                    <p className="ps-history-session__meta">
                      {entry.session.notes.length}{" "}
                      {entry.session.notes.length === 1 ? "note" : "notes"} · {entry.runs.length}
                      {" "}
                      {entry.runs.length === 1 ? "run" : "runs"} shown
                    </p>
                  </div>
                  <Button
                    onClick={() => setConfirmDelete(entry)}
                    size="sm"
                    variant="ghost"
                  >
                    Delete session
                  </Button>
                </div>

                {entry.runs.length === 0
                  ? <p className="ps-history-session__empty">No agent runs recorded.</p>
                  : (
                    <ul className="ps-history-run-list">
                      {entry.runs.map((run) => {
                        const tBadge = taskBadge(run);
                        const cBadge = connectionBadge(run.connectionState);
                        return (
                          <li className="ps-history-run" data-run-id={run.id} key={run.id}>
                            <div className="ps-history-run__info">
                              <div className="ps-history-run__title">
                                <Badge tone="neutral">
                                  {run.deliveryMode === "plan" ? "Plan" : "Handover"}
                                </Badge>
                                <strong>{run.targetSnapshot.displayName}</strong>
                              </div>
                              <div className="ps-history-run__badges">
                                <Badge tone={tBadge.tone}>{tBadge.label}</Badge>
                                <Badge tone={cBadge.tone}>{cBadge.label}</Badge>
                              </div>
                            </div>
                            <Button
                              onClick={() => onOpenRun(run.id)}
                              size="sm"
                              variant="secondary"
                            >
                              Open run
                            </Button>
                          </li>
                        );
                      })}
                    </ul>
                  )}

                {entry.nextRunCursor === undefined ? null : (
                  <Button
                    onClick={() => handleLoadMoreRuns(entry)}
                    size="sm"
                    variant="ghost"
                  >
                    Load more runs
                  </Button>
                )}
              </article>
            ))}

            {hasMore
              ? (
                <div className="ps-history__more">
                  <Button
                    disabled={loading}
                    onClick={handleLoadMoreSessions}
                    size="sm"
                    variant="secondary"
                  >
                    {loading ? "Loading…" : "Load more sessions"}
                  </Button>
                </div>
              )
              : null}
          </div>
        )}

      <Dialog
        footer={
          <>
            <Button onClick={() => setConfirmDelete(undefined)} variant="secondary">Cancel</Button>
            <Button onClick={handleConfirmDelete} variant="danger">Delete session</Button>
          </>
        }
        onClose={() => setConfirmDelete(undefined)}
        open={confirmDelete !== undefined}
        title="Delete session and agent history?"
      >
        {confirmDelete === undefined ? "" : (
          `Deleting "${confirmDelete.session.name}" permanently removes its notes, prompts, ` +
          "responses, runs, and events from this device. Configured agent profiles are kept."
        )}
      </Dialog>
    </section>
  );
}
