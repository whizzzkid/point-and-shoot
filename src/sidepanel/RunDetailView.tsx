/// <reference lib="dom" />

import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { Button } from "../ui/components/index.ts";
import type { SidePanelAgentController, SidePanelRunUpdate } from "./agent-run-controller.ts";
import { AgentRunStatus } from "./AgentRunStatus.tsx";
import { loadRunDetail, type RunDetailData } from "./history-model.ts";

/** Props accepted by {@link RunDetailView}. */
export interface RunDetailViewProps {
  readonly runId: string;
  readonly agentController: SidePanelAgentController;
  readonly onBack: () => void;
}

/**
 * Displays the immutable outbound request, target snapshot, and live/historical event timeline
 * for one persisted A2A run.
 *
 * @param props Run identifier, agent controller for reconnection, and back callback.
 * @returns Run detail workspace.
 */
export function RunDetailView(
  { runId, agentController, onBack }: RunDetailViewProps,
): JSX.Element {
  const [detail, setDetail] = useState<RunDetailData | null>();
  const [streaming, setStreaming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    let active = true;
    setDetail(undefined);
    setError(undefined);
    void loadRunDetail(runId)
      .then((loaded) => {
        if (active) setDetail(loaded);
      })
      .catch((cause: unknown) => {
        if (active) {
          setError(cause instanceof Error ? cause.message : "Could not load run details.");
          setDetail(null);
        }
      });
    return () => {
      active = false;
    };
  }, [runId]);

  const applyUpdate = (update: SidePanelRunUpdate): void => {
    setStreaming(update.streaming);
    setDetail((current) => ({
      run: update.run,
      output: update.output,
      invalidEventCount: current?.invalidEventCount ?? 0,
    }));
  };

  const handleReconnect = (): void => {
    if (detail === undefined || detail === null) return;
    setBusy(true);
    setError(undefined);
    void agentController.reconcile(detail.run, applyUpdate)
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : "Could not reconnect to the task.");
      })
      .finally(() => {
        setBusy(false);
        setStreaming(false);
      });
  };

  return (
    <section aria-label="Run detail" className="ps-run-detail">
      <header className="ps-history__header">
        <div>
          <p className="ps-eyebrow">Run detail</p>
          <h2>{detail?.run.targetSnapshot.displayName ?? "Delivery run"}</h2>
        </div>
        <Button onClick={onBack} size="sm" variant="ghost">Back to history</Button>
      </header>

      {error === undefined ? null : <p className="ps-panel-error" role="alert">{error}</p>}

      {detail === undefined
        ? <p className="ps-history__empty">Loading run…</p>
        : detail === null
        ? <p className="ps-history__empty">This run is no longer available.</p>
        : (
          <div className="ps-run-detail__body">
            <dl className="ps-run-detail__snapshot">
              <div>
                <dt>Endpoint</dt>
                <dd className="ps-technical-value" title={detail.run.targetSnapshot.interfaceUrl}>
                  {detail.run.targetSnapshot.interfaceUrl}
                </dd>
              </div>
              <div>
                <dt>Binding</dt>
                <dd className="ps-technical-value">
                  {detail.run.targetSnapshot.protocolBinding}
                </dd>
              </div>
              <div>
                <dt>Message ID</dt>
                <dd className="ps-technical-value" title={detail.run.messageId}>
                  {detail.run.messageId}
                </dd>
              </div>
              {detail.run.taskId === undefined ? null : (
                <div>
                  <dt>Task ID</dt>
                  <dd className="ps-technical-value" title={detail.run.taskId}>
                    {detail.run.taskId}
                  </dd>
                </div>
              )}
            </dl>

            <AgentRunStatus
              busy={busy}
              onAbort={() => agentController.abort()}
              onReconnect={handleReconnect}
              output={detail.output}
              run={detail.run}
              streaming={streaming}
            />

            <section className="ps-run-detail__prompt">
              <p className="ps-eyebrow">Sent prompt</p>
              <pre aria-label="Sent prompt text" tabIndex={0}>{detail.run.requestText}</pre>
            </section>
          </div>
        )}
    </section>
  );
}
