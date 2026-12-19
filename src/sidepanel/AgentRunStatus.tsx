/// <reference lib="dom" />

import type { JSX } from "preact";
import { isTerminalTaskState, type MaterializedRunOutput } from "../shared/a2a/run-reducer.ts";
import type { AgentConnectionState, AgentRun, AgentTaskState } from "../shared/a2a/types.ts";
import { Badge, Button } from "../ui/components/index.ts";

/** Props accepted by {@link AgentRunStatus}. */
export interface AgentRunStatusProps {
  readonly run: AgentRun;
  readonly output: MaterializedRunOutput;
  readonly streaming: boolean;
  readonly busy?: boolean;
  readonly onReconnect?: () => void;
  readonly onAbort?: () => void;
}

type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";

function taskStateBadge(run: AgentRun): { label: string; tone: BadgeTone } {
  const state: AgentTaskState | undefined = run.taskState;
  if (state === undefined) {
    if (run.connectionState === "settled" && run.errorCategory === undefined) {
      return { label: "Direct reply", tone: "success" };
    }
    return { label: "No task state", tone: "neutral" };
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
    case "TASK_STATE_UNSPECIFIED":
    default:
      return { label: "Unspecified", tone: "neutral" };
  }
}

function connectionStateBadge(state: AgentConnectionState): { label: string; tone: BadgeTone } {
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
 * Renders live or historical status for one A2A delivery run with separate remote task state and
 * local connection state badges. All remote text is rendered strictly as plain text.
 *
 * @param props Run snapshot, materialized text-safe output, streaming flag, and optional actions.
 * @returns Border-defined run status panel.
 */
export function AgentRunStatus(
  { run, output, streaming, busy = false, onReconnect, onAbort }: AgentRunStatusProps,
): JSX.Element {
  const taskBadge = taskStateBadge(run);
  const connectionBadge = connectionStateBadge(run.connectionState);
  const canReconnect = onReconnect !== undefined &&
    !streaming &&
    run.taskId !== undefined &&
    (run.taskState === undefined || !isTerminalTaskState(run.taskState));

  return (
    <section aria-label="Agent run status" className="ps-run-status" data-run-id={run.id}>
      <header className="ps-run-status__header">
        <div className="ps-run-status__title">
          <Badge tone="neutral">{run.deliveryMode === "plan" ? "Plan" : "Handover"}</Badge>
          <strong>{run.targetSnapshot.displayName}</strong>
        </div>
        <div className="ps-run-status__badges">
          <Badge tone={taskBadge.tone}>{taskBadge.label}</Badge>
          <Badge tone={connectionBadge.tone}>{connectionBadge.label}</Badge>
        </div>
      </header>

      <dl className="ps-run-status__ids">
        <div>
          <dt>Message ID</dt>
          <dd className="ps-technical-value" title={run.messageId}>{run.messageId}</dd>
        </div>
        {run.taskId === undefined ? null : (
          <div>
            <dt>Task ID</dt>
            <dd className="ps-technical-value" title={run.taskId}>{run.taskId}</dd>
          </div>
        )}
      </dl>

      {run.persistenceState === "incomplete"
        ? (
          <p className="ps-run-status__warning" role="alert">
            Local storage could not record every event for this run.
          </p>
        )
        : null}

      {run.connectionState === "delivery-unknown"
        ? (
          <p className="ps-run-status__warning" role="status">
            Delivery outcome is uncertain because the connection ended before the agent returned a
            task ID or reply. Point &amp; Shoot does not automatically retry to avoid duplicate
            work.
          </p>
        )
        : null}

      {run.errorMessage === undefined
        ? null
        : <p className="ps-panel-error" role="alert">{run.errorMessage}</p>}

      {output.statusMessages.length > 0
        ? (
          <div className="ps-run-status__section">
            <h3>Status updates</h3>
            <ul className="ps-run-status__list">
              {output.statusMessages.map((text, index) => <li key={index}>{text}</li>)}
            </ul>
          </div>
        )
        : null}

      {output.responseTexts.length > 0
        ? (
          <div className="ps-run-status__section">
            <h3>Agent reply</h3>
            <ul className="ps-run-status__list">
              {output.responseTexts.map((text, index) => <li key={index}>{text}</li>)}
            </ul>
          </div>
        )
        : null}

      {output.artifacts.length > 0
        ? (
          <div className="ps-run-status__section">
            <h3>Artifacts</h3>
            <div className="ps-run-status__artifacts">
              {output.artifacts.map((artifact) => {
                const counts: string[] = [];
                if (artifact.binaryPartCount > 0) {
                  counts.push(`${artifact.binaryPartCount} binary`);
                }
                if (artifact.dataPartCount > 0) {
                  counts.push(`${artifact.dataPartCount} data`);
                }
                if (artifact.urlPartCount > 0) {
                  counts.push(`${artifact.urlPartCount} remote URL (not fetched)`);
                }
                return (
                  <article className="ps-run-status__artifact" key={artifact.id}>
                    <div className="ps-run-status__artifact-header">
                      <strong>{artifact.name ?? artifact.id}</strong>
                      <span className="ps-technical-value">
                        {artifact.mediaTypes.length > 0 ? artifact.mediaTypes.join(", ") : "text"}
                      </span>
                    </div>
                    {artifact.text.length > 0
                      ? <pre className="ps-run-status__artifact-text">{artifact.text}</pre>
                      : null}
                    {counts.length > 0
                      ? <p className="ps-run-status__meta">Omitted parts: {counts.join(", ")}</p>
                      : null}
                  </article>
                );
              })}
            </div>
          </div>
        )
        : null}

      {(canReconnect || (streaming && onAbort !== undefined))
        ? (
          <div className="ps-run-status__actions">
            {canReconnect
              ? (
                <Button disabled={busy} onClick={onReconnect} size="sm" variant="secondary">
                  Reconnect / Refresh
                </Button>
              )
              : null}
            {streaming && onAbort !== undefined
              ? (
                <Button onClick={onAbort} size="sm" variant="ghost">
                  Stop stream
                </Button>
              )
              : null}
          </div>
        )
        : null}
    </section>
  );
}
