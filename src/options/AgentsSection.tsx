/// <reference lib="dom" />

import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { normalizeAgentCardUrl } from "../shared/a2a/discovery.ts";
import { normalizeRemoteOrigin } from "../shared/a2a/remote-access.ts";
import { Badge, Button, Input } from "../ui/components/index.ts";
import type {
  AddAgentFlowState,
  AgentListItem,
  AgentsController,
  MissingCredentialScheme,
} from "./agents-model.ts";

/** Props accepted by {@link AgentsSection}. */
export interface AgentsSectionProps {
  readonly controller: AgentsController;
}

function previewOrigin(rawUrl: string): { origin: string; pattern: string } | null {
  try {
    const cardUrl = normalizeAgentCardUrl(rawUrl);
    const grant = normalizeRemoteOrigin(cardUrl);
    return { origin: grant.origin, pattern: grant.chromePattern };
  } catch {
    return null;
  }
}

function authBadge(item: AgentListItem): { label: string; tone: "success" | "warning" } {
  if (item.authStatus === "connected") return { label: "Connected", tone: "success" };
  if (item.authStatus === "unsupported") return { label: "Unsupported auth", tone: "warning" };
  return { label: "Auth required", tone: "warning" };
}

/**
 * Renders the multi-agent A2A configuration section inside the options page.
 *
 * @param props Controller driving discovery, per-origin grants, session credentials, and removal.
 * @returns The Agents settings view.
 */
export function AgentsSection({ controller }: AgentsSectionProps): JSX.Element {
  const [agents, setAgents] = useState<readonly AgentListItem[]>();
  const [urlInput, setUrlInput] = useState("");
  const [flow, setFlow] = useState<AddAgentFlowState>({ status: "idle" });
  const [statusMessage, setStatusMessage] = useState<string>();
  const [connectingAgentId, setConnectingAgentId] = useState<string>();
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({});
  const [busyAgentId, setBusyAgentId] = useState<string>();

  const reload = async (): Promise<void> => {
    const list = await controller.loadAgents();
    setAgents(list);
  };

  useEffect(() => {
    void reload().catch((cause: unknown) => {
      setFlow({
        status: "failed",
        message: cause instanceof Error ? cause.message : "Could not load configured agents.",
      });
    });
  }, [controller]);

  const preview = urlInput.trim().length > 0 ? previewOrigin(urlInput) : null;
  const adding = flow.status === "requesting-card-origin" || flow.status === "discovering";

  const onAddSubmit = (event: Event): void => {
    event.preventDefault();
    setStatusMessage(undefined);
    void controller.beginAddAgent(urlInput)
      .then(async (next) => {
        setFlow(next);
        if (next.status !== "failed" && next.status !== "needs-interface-origin") {
          setUrlInput("");
        }
        await reload();
      })
      .catch((cause: unknown) => {
        setFlow({
          status: "failed",
          message: cause instanceof Error ? cause.message : "Could not add agent.",
        });
      });
  };

  const onGrantSecondOrigin = (): void => {
    if (flow.status !== "needs-interface-origin") return;
    void controller.grantAdditionalOrigin(flow.pending)
      .then(async (next) => {
        setFlow(next);
        if (next.status !== "failed") setUrlInput("");
        await reload();
      });
  };

  const onSelectRequirement = (agentId: string, fingerprint: string): void => {
    void controller.selectSecurityRequirement(agentId, fingerprint)
      .then(async (next) => {
        setFlow(next);
        await reload();
      });
  };

  const onSaveCredential = (agentId: string, scheme: MissingCredentialScheme): void => {
    const value = (secretInputs[scheme.schemeName] ?? "").trim();
    if (value.length === 0) return;
    setBusyAgentId(agentId);
    setStatusMessage(undefined);
    void controller.connectHeaderCredential(agentId, scheme.schemeName, value, scheme.headerName)
      .then(async () => {
        setSecretInputs((cur) => ({ ...cur, [scheme.schemeName]: "" }));
        setConnectingAgentId(undefined);
        if (flow.status === "needs-credentials" && flow.profile.id === agentId) {
          setFlow({ status: "idle" });
        }
        setStatusMessage("Credential saved for this browser session.");
        await reload();
      })
      .catch((cause: unknown) => {
        setFlow({
          status: "failed",
          message: cause instanceof Error ? cause.message : "Could not save credential.",
        });
      })
      .finally(() => setBusyAgentId(undefined));
  };

  const onRefresh = (agentId: string): void => {
    setBusyAgentId(agentId);
    setStatusMessage(undefined);
    void controller.refreshAgent(agentId)
      .then(async (result) => {
        if (result.status === "not-modified") {
          setStatusMessage("Agent Card is up to date.");
        } else if (result.securityRevisionChanged) {
          setStatusMessage("Security requirements changed. Reconnect to authorize this agent.");
        } else {
          setStatusMessage("Agent Card refreshed.");
        }
        await reload();
      })
      .catch((cause: unknown) => {
        setFlow({
          status: "failed",
          message: cause instanceof Error ? cause.message : "Agent Card refresh failed.",
        });
      })
      .finally(() => setBusyAgentId(undefined));
  };

  const onSetDefault = (agentId: string): void => {
    setBusyAgentId(agentId);
    void controller.setDefault(agentId)
      .then(reload)
      .finally(() => setBusyAgentId(undefined));
  };

  const onDisconnect = (agentId: string): void => {
    setBusyAgentId(agentId);
    void controller.disconnectAgent(agentId)
      .then(async () => {
        setStatusMessage("Session credentials cleared.");
        await reload();
      })
      .finally(() => setBusyAgentId(undefined));
  };

  const onRemove = (agentId: string): void => {
    setBusyAgentId(agentId);
    void controller.removeAgent(agentId)
      .then(async () => {
        setStatusMessage("Agent removed. Historical runs remain in local session history.");
        await reload();
      })
      .finally(() => setBusyAgentId(undefined));
  };

  return (
    <div className="ps-agents-section">
      <div className="ps-options-section-heading">
        <h2>Agents</h2>
        <p>
          Connect local or remote A2A v1 agents. Prompts and responses stay in local history until
          you delete a session or clear all sessions. Credentials live only in browser session
          storage.
        </p>
      </div>

      <form className="ps-agents-form" onSubmit={onAddSubmit}>
        <label className="ps-agents-form__label">
          Agent URL or Agent Card URL
        </label>
        <div className="ps-agents-form__controls">
          <Input
            accessibleName="Agent URL or Agent Card URL"
            onChange={(value) => setUrlInput(value)}
            placeholder="HTTPS origin or loopback HTTP URL"
            value={urlInput}
          />
          <Button
            disabled={adding || urlInput.trim().length === 0}
            onClick={() => {
              onAddSubmit(new Event("submit"));
            }}
            variant="primary"
          >
            {adding ? "Connecting…" : "Add agent"}
          </Button>
        </div>
        {preview !== null
          ? (
            <p className="ps-agents-preview">
              Origin <span className="ps-technical-value">{preview.origin}</span> · pattern{" "}
              <span className="ps-technical-value">{preview.pattern}</span>
            </p>
          )
          : null}
      </form>

      {flow.status === "needs-interface-origin"
        ? (
          <div className="ps-agents-banner" role="status">
            <p>
              This agent routes requests to a second origin:{" "}
              <span className="ps-technical-value">{flow.pending.grant.origin}</span>. Grant access
              to finish connecting.
            </p>
            <Button onClick={onGrantSecondOrigin} variant="secondary">
              Grant interface origin
            </Button>
          </div>
        )
        : null}

      {flow.status === "needs-auth-selection"
        ? (
          <div className="ps-agents-banner" role="status">
            <p>Choose an authentication requirement for {flow.profile.displayName}:</p>
            <div className="ps-agents-actions">
              {flow.evaluation.alternatives.map((alt) => (
                <Button
                  key={alt.fingerprint}
                  onClick={() => onSelectRequirement(flow.profile.id, alt.fingerprint)}
                  size="sm"
                  variant="secondary"
                >
                  {alt.schemes.map((s) => `${s.schemeName} (${s.schemeKind})`).join(" + ")}
                </Button>
              ))}
            </div>
          </div>
        )
        : null}

      {flow.status === "needs-credentials"
        ? (
          <div className="ps-agents-banner" role="status">
            <p>Enter session credentials for {flow.profile.displayName}:</p>
            {flow.missingSchemes.map((scheme) => (
              <div className="ps-agents-credential-row" key={scheme.schemeName}>
                <label className="ps-technical-value" htmlFor={`cred-${scheme.schemeName}`}>
                  {scheme.kind === "bearer"
                    ? `${scheme.schemeName} (Bearer token)`
                    : `${scheme.schemeName} (${scheme.headerName ?? "API key"})`}
                </label>
                <div className="ps-agents-form__controls">
                  <input
                    autoComplete="off"
                    className="ps-input"
                    id={`cred-${scheme.schemeName}`}
                    onInput={(e) => {
                      const val = (e.currentTarget as HTMLInputElement).value;
                      setSecretInputs((cur) => ({ ...cur, [scheme.schemeName]: val }));
                    }}
                    placeholder="Paste token or key"
                    type="password"
                    value={secretInputs[scheme.schemeName] ?? ""}
                  />
                  <Button
                    disabled={busyAgentId === flow.profile.id}
                    onClick={() =>
                      onSaveCredential(flow.profile.id, scheme)}
                    size="sm"
                    variant="secondary"
                  >
                    Save for session
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )
        : null}

      {flow.status === "failed"
        ? (
          <p className="ps-options-status ps-options-status-error" role="alert">
            {flow.message}
          </p>
        )
        : null}
      {statusMessage !== undefined
        ? (
          <p className="ps-options-status" role="status">
            {statusMessage}
          </p>
        )
        : null}

      {agents === undefined
        ? <p>Loading configured agents…</p>
        : agents.length === 0
        ? (
          <p className="ps-agents-empty">
            No agents configured yet. Add a local loopback agent or an HTTPS remote agent above.
          </p>
        )
        : (
          <ul className="ps-agents-list">
            {agents.map((item) => {
              const auth = authBadge(item);
              const isBusy = busyAgentId === item.profile.id;
              const showingConnect = connectingAgentId === item.profile.id &&
                item.securityEvaluation.status === "needs-credentials";
              return (
                <li className="ps-agents-card" key={item.profile.id}>
                  <div className="ps-agents-card__header">
                    <div>
                      <strong>{item.profile.displayName}</strong>
                      {item.profile.description !== undefined
                        ? <p className="ps-agents-card__desc">{item.profile.description}</p>
                        : null}
                    </div>
                    <div className="ps-agents-badges">
                      {item.profile.isDefault ? <Badge>Default</Badge> : null}
                      <Badge tone={auth.tone}>{auth.label}</Badge>
                      <Badge>{item.profile.protocolBinding}</Badge>
                      {item.profile.streaming ? <Badge>Streaming</Badge> : null}
                    </div>
                  </div>
                  <dl className="ps-agents-meta">
                    <dt>Card</dt>
                    <dd className="ps-technical-value">{item.profile.cardUrl}</dd>
                    <dt>Interface</dt>
                    <dd className="ps-technical-value">{item.profile.selectedInterfaceUrl}</dd>
                    <dt>Permission</dt>
                    <dd className="ps-technical-value">{item.permissionPattern}</dd>
                  </dl>
                  <div className="ps-agents-actions">
                    {item.authStatus === "required"
                      ? (
                        <Button
                          disabled={isBusy}
                          onClick={() => setConnectingAgentId(item.profile.id)}
                          size="sm"
                          variant="secondary"
                        >
                          Connect
                        </Button>
                      )
                      : null}
                    <Button
                      disabled={isBusy}
                      onClick={() => onRefresh(item.profile.id)}
                      size="sm"
                      variant="ghost"
                    >
                      Refresh
                    </Button>
                    {!item.profile.isDefault
                      ? (
                        <Button
                          disabled={isBusy}
                          onClick={() => onSetDefault(item.profile.id)}
                          size="sm"
                          variant="ghost"
                        >
                          Set default
                        </Button>
                      )
                      : null}
                    {item.authStatus === "connected" &&
                        item.securityEvaluation.status === "ready"
                      ? (
                        <Button
                          disabled={isBusy}
                          onClick={() => onDisconnect(item.profile.id)}
                          size="sm"
                          variant="ghost"
                        >
                          Disconnect
                        </Button>
                      )
                      : null}
                    <Button
                      disabled={isBusy}
                      onClick={() => onRemove(item.profile.id)}
                      size="sm"
                      variant="danger"
                    >
                      Remove
                    </Button>
                  </div>

                  {showingConnect && item.securityEvaluation.status === "needs-credentials"
                    ? (
                      <div className="ps-agents-inline-connect">
                        {item.securityEvaluation.missingSchemes.map((schemeName) => {
                          const schemeDef = item.card.securitySchemes?.[schemeName];
                          const apiKey = schemeDef?.apiKeySecurityScheme ??
                            schemeDef?.api_key_security_scheme;
                          const scheme: MissingCredentialScheme =
                            apiKey?.location?.toLowerCase() === "header" &&
                              typeof apiKey.name === "string"
                              ? {
                                schemeName,
                                kind: "api-key-header",
                                headerName: apiKey.name,
                              }
                              : { schemeName, kind: "bearer" };
                          return (
                            <div className="ps-agents-credential-row" key={schemeName}>
                              <label
                                className="ps-technical-value"
                                htmlFor={`inline-${item.profile.id}-${schemeName}`}
                              >
                                {schemeName}
                              </label>
                              <div className="ps-agents-form__controls">
                                <input
                                  autoComplete="off"
                                  className="ps-input"
                                  id={`inline-${item.profile.id}-${schemeName}`}
                                  onInput={(e) => {
                                    const val = (e.currentTarget as HTMLInputElement).value;
                                    setSecretInputs((cur) => ({ ...cur, [schemeName]: val }));
                                  }}
                                  placeholder="Paste token or key"
                                  type="password"
                                  value={secretInputs[schemeName] ?? ""}
                                />
                                <Button
                                  disabled={isBusy}
                                  onClick={() => onSaveCredential(item.profile.id, scheme)}
                                  size="sm"
                                  variant="secondary"
                                >
                                  Save
                                </Button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )
                    : null}
                </li>
              );
            })}
          </ul>
        )}
    </div>
  );
}
