/// <reference lib="dom" />

import type { JSX } from "preact";
import { useMemo, useState } from "preact/hooks";
import type { Note, Session } from "../shared/schema.ts";
import { toMarkdown } from "../shared/serialize/index.ts";
import { Button, Dialog, Select } from "../ui/components/index.ts";
import type {
  SidePanelAgentController,
  SidePanelAgentTarget,
  SidePanelRunUpdate,
} from "./agent-run-controller.ts";
import { AgentRunStatus } from "./AgentRunStatus.tsx";

/** Props accepted by {@link HandoverSheet}. */
export interface HandoverSheetProps {
  readonly session: Session;
  readonly note: Note;
  readonly targets: readonly SidePanelAgentTarget[];
  readonly defaultAgentId?: string;
  readonly defaultHeaderPrompt: string;
  readonly defaultFooterPrompt: string;
  readonly controller: SidePanelAgentController;
  readonly onClose: () => void;
}

/**
 * Lightweight confirm-and-send dialog for dispatching a single note directly to a configured A2A
 * agent without compiling or closing the active session.
 *
 * @param props Active session, target note, configured agents, prompt defaults, and controller.
 * @returns Single-note handover sheet.
 */
export function HandoverSheet(
  {
    session,
    note,
    targets,
    defaultAgentId,
    defaultHeaderPrompt,
    defaultFooterPrompt,
    controller,
    onClose,
  }: HandoverSheetProps,
): JSX.Element {
  const initialTarget = defaultAgentId !== undefined &&
      targets.some((t) => t.profile.id === defaultAgentId)
    ? defaultAgentId
    : targets.find((t) => t.profile.isDefault)?.profile.id ?? targets[0]?.profile.id ?? "";
  const [selectedAgentId, setSelectedAgentId] = useState(initialTarget);
  const [runUpdate, setRunUpdate] = useState<SidePanelRunUpdate>();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();

  const selectedTarget = targets.find((item) => item.profile.id === selectedAgentId);
  const projection = useMemo(() => {
    try {
      return {
        status: "ready" as const,
        markdown: toMarkdown(session, {
          includedNoteIds: new Set([note.id]),
          includeImageReferences: false,
          headerPrompt: defaultHeaderPrompt,
          footerPrompt: defaultFooterPrompt,
        }),
      };
    } catch (cause) {
      return {
        status: "error" as const,
        message: cause instanceof Error ? cause.message : "The handover prompt could not be built.",
      };
    }
  }, [defaultFooterPrompt, defaultHeaderPrompt, note.id, session]);

  const canSend = !sending && selectedTarget !== undefined && projection.status === "ready";

  const handleSend = (): void => {
    if (selectedTarget === undefined || projection.status !== "ready") return;
    setSending(true);
    setError(undefined);
    void controller.send({
      sessionId: session.id,
      agentId: selectedTarget.profile.id,
      deliveryMode: "handover",
      selectedNoteIds: [note.id],
      requestText: projection.markdown,
      onUpdate: (update) => setRunUpdate(update),
    }).catch((cause: unknown) => {
      setError(cause instanceof Error ? cause.message : "Handover failed.");
    }).finally(() => {
      setSending(false);
    });
  };

  const handleReconnect = (): void => {
    if (runUpdate === undefined) return;
    setSending(true);
    setError(undefined);
    void controller.reconcile(runUpdate.run, (update) => setRunUpdate(update))
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : "Could not reconnect to the task.");
      })
      .finally(() => {
        setSending(false);
      });
  };

  return (
    <Dialog
      footer={
        <>
          <Button
            onClick={() => {
              if (sending) controller.abort();
              onClose();
            }}
            variant="secondary"
          >
            Close
          </Button>
          {targets.length === 0
            ? (
              <Button onClick={() => void controller.openAgentSettings()}>
                Open agent settings
              </Button>
            )
            : (
              <Button disabled={!canSend} onClick={handleSend}>
                {sending ? "Sending…" : "Hand off now"}
              </Button>
            )}
        </>
      }
      onClose={() => {
        if (sending) controller.abort();
        onClose();
      }}
      open
      title="Hand off note"
    >
      <div className="ps-handover-sheet">
        <p className="ps-handover-sheet__note">
          {note.text || "No note text was provided."}
        </p>
        {targets.length === 0
          ? (
            <p className="ps-handover-sheet__disclosure">
              No agents are configured yet. Add an A2A agent in Settings to hand off notes directly.
            </p>
          )
          : (
            <>
              <label className="ps-handover-sheet__field">
                <span>Target agent</span>
                <Select
                  accessibleName="Target agent"
                  onChange={setSelectedAgentId}
                  options={targets.map((item) => ({
                    value: item.profile.id,
                    label: item.authStatus === "connected"
                      ? item.profile.displayName
                      : `${item.profile.displayName} (${
                        item.authStatus === "required" ? "sign-in required" : "unsupported auth"
                      })`,
                  }))}
                  value={selectedAgentId}
                />
              </label>
              {selectedTarget === undefined ? null : (
                <p className="ps-handover-sheet__disclosure">
                  Sends image-free Markdown for this single note to{" "}
                  <span className="ps-technical-value ps-inline-mono">{selectedTarget.origin}
                  </span>. Prompt and response stay stored locally under this session.
                </p>
              )}
            </>
          )}
        {projection.status === "error"
          ? <p className="ps-panel-error" role="alert">{projection.message}</p>
          : null}
        {error === undefined ? null : <p className="ps-panel-error" role="alert">{error}</p>}
        {runUpdate === undefined ? null : (
          <AgentRunStatus
            busy={sending}
            onAbort={() => controller.abort()}
            onReconnect={handleReconnect}
            output={runUpdate.output}
            run={runUpdate.run}
            streaming={runUpdate.streaming}
          />
        )}
      </div>
    </Dialog>
  );
}
