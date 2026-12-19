/// <reference lib="dom" />
/**
 * Side-panel controller coordinating configured A2A target selection, session-vault auth header
 * resolution, live streaming delivery, and task reconciliation.
 *
 * Keeps secrets strictly inside `browser.storage.session` and never persists credentials into
 * IndexedDB or UI component state.
 *
 * @module
 */

import { getAgent, listAgents } from "../shared/a2a/agent-repository.ts";
import {
  createCredentialVault,
  type CredentialVault,
} from "../shared/a2a/auth/credential-vault.ts";
import {
  createAuthenticatedFetch,
  createBearerAuthStrategy,
  createHeaderApiKeyAuthStrategy,
} from "../shared/a2a/auth/header-auth.ts";
import {
  composeAuthContributions,
  evaluateSecurityRequirements,
} from "../shared/a2a/auth/strategy-registry.ts";
import type { AgentCard } from "../shared/a2a/client/mod.ts";
import { sendAgentPrompt } from "../shared/a2a/delivery.ts";
import { reconcileRun, refreshVisibleRuns } from "../shared/a2a/reconciliation.ts";
import { normalizeRemoteOrigin } from "../shared/a2a/remote-access.ts";
import { type MaterializedRunOutput, materializeRunOutput } from "../shared/a2a/run-reducer.ts";
import { listRunEvents } from "../shared/a2a/run-repository.ts";
import { createExtensionAgentTransport } from "../shared/a2a/transport.ts";
import type {
  AgentAuthenticationStatus,
  AgentDeliveryMode,
  AgentProfile,
  AgentRun,
  AuthRequestContribution,
} from "../shared/a2a/types.ts";
import type { BrowserShim, StorageArea } from "../shared/browser.ts";
import { PENDING_AGENT_TARGET_SESSION_KEY } from "../shared/messages.ts";

/** Active configured agent projected for side-panel delivery selectors. */
export interface SidePanelAgentTarget {
  readonly profile: AgentProfile;
  readonly origin: string;
  readonly authStatus: AgentAuthenticationStatus;
}

/** Snapshot update emitted while a run streams, reconciles, or settles. */
export interface SidePanelRunUpdate {
  readonly run: AgentRun;
  readonly output: MaterializedRunOutput;
  readonly streaming: boolean;
}

/** Parameters passed to {@link SidePanelAgentController.send}. */
export interface SendFromSidePanelOptions {
  readonly sessionId: string;
  readonly agentId: string;
  readonly deliveryMode: AgentDeliveryMode;
  readonly selectedNoteIds: readonly string[];
  readonly requestText: string;
  readonly onUpdate: (update: SidePanelRunUpdate) => void;
}

/** Target list plus any one-shot agent preselection queued by the injected toolbar. */
export interface LoadedAgentTargets {
  readonly items: readonly SidePanelAgentTarget[];
  readonly pendingAgentId?: string;
}

/** Public contract used by `PlanView`, `HandoverSheet`, `HistoryView`, and `RunDetailView`. */
export interface SidePanelAgentController {
  loadTargets(): Promise<LoadedAgentTargets>;
  send(options: SendFromSidePanelOptions): Promise<AgentRun>;
  reconcile(run: AgentRun, onUpdate: (update: SidePanelRunUpdate) => void): Promise<AgentRun>;
  refreshVisible(runs: readonly AgentRun[]): Promise<readonly AgentRun[]>;
  abort(): void;
  openAgentSettings(): Promise<void>;
}

/** Dependencies injected into {@link createSidePanelAgentController}. */
export interface SidePanelAgentControllerDependencies {
  readonly permissions: BrowserShim["permissions"];
  readonly sessionStorage: StorageArea;
  readonly openOptionsPage: () => Promise<void>;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => string;
}

function parseCard(json: string): AgentCard {
  try {
    return JSON.parse(json) as AgentCard;
  } catch {
    return {};
  }
}

function safeOrigin(url: string): string {
  try {
    return normalizeRemoteOrigin(url).origin;
  } catch {
    return url;
  }
}

async function evaluateAuthStatus(
  profile: AgentProfile,
  vault: CredentialVault,
): Promise<AgentAuthenticationStatus> {
  const card = parseCard(profile.publicCardJson);
  const bearer = createBearerAuthStrategy(vault);
  const apiKey = createHeaderApiKeyAuthStrategy(vault);
  const origin = safeOrigin(profile.selectedInterfaceUrl);
  const available = new Set<string>();
  for (const schemeName of Object.keys(card.securitySchemes ?? {})) {
    const present = await vault.hasCredential({
      agentId: profile.id,
      schemeName,
      securityRevision: profile.securityRevision,
      origin,
    });
    if (present) available.add(schemeName);
  }
  const evaluation = evaluateSecurityRequirements(
    card,
    [bearer, apiKey],
    (name) => available.has(name),
    profile.selectedSecurityRequirementFingerprint,
  );
  if (evaluation.status === "no-auth" || evaluation.status === "ready") {
    return "connected";
  }
  if (evaluation.status === "unsupported") {
    return "unsupported";
  }
  return "required";
}

/**
 * Resolves composed HTTP authentication headers for one agent profile from the session vault.
 *
 * Returns `undefined` for agents that declare no `securityRequirements`, and throws a clear
 * non-secret error when a declared requirement is unselected, unsupported, or missing credentials.
 *
 * @param profile - Target agent profile whose security revision binds stored credentials.
 * @param vault - Session-only credential vault.
 * @returns Header map ready for the transport layer, or `undefined` when unauthenticated.
 */
export async function resolveAgentAuthHeaders(
  profile: AgentProfile,
  vault: CredentialVault,
): Promise<Readonly<Record<string, string>> | undefined> {
  const card = parseCard(profile.publicCardJson);
  const bearer = createBearerAuthStrategy(vault);
  const apiKey = createHeaderApiKeyAuthStrategy(vault);
  const strategies = [bearer, apiKey];
  const origin = safeOrigin(profile.selectedInterfaceUrl);
  const available = new Set<string>();
  for (const schemeName of Object.keys(card.securitySchemes ?? {})) {
    const present = await vault.hasCredential({
      agentId: profile.id,
      schemeName,
      securityRevision: profile.securityRevision,
      origin,
    });
    if (present) available.add(schemeName);
  }

  const evaluation = evaluateSecurityRequirements(
    card,
    strategies,
    (name) => available.has(name),
    profile.selectedSecurityRequirementFingerprint,
  );
  if (evaluation.status === "no-auth") return undefined;
  if (evaluation.status === "needs-selection") {
    throw new Error("Select an authentication option for this agent in Settings.");
  }
  if (evaluation.status === "unsupported") {
    throw new Error("This agent requires an unsupported authentication scheme.");
  }
  if (evaluation.status === "needs-credentials") {
    throw new Error(
      `Missing session credential for ${evaluation.missingSchemes.join(", ")}. ` +
        "Reconnect this agent in Settings.",
    );
  }

  const schemesMap = card.securitySchemes ?? {};
  const contributions: AuthRequestContribution[] = [];
  for (const scheme of evaluation.requirement.schemes) {
    const def = schemesMap[scheme.schemeName];
    const strategy = def !== undefined ? strategies.find((s) => s.supports(def)) : undefined;
    if (strategy === undefined) {
      throw new Error(`Unsupported authentication scheme: ${scheme.schemeName}`);
    }
    const items = await strategy.prepare(profile, scheme.schemeName);
    contributions.push(...items);
  }
  const composed = composeAuthContributions(contributions);
  return Object.keys(composed.headers).length > 0 ? composed.headers : undefined;
}

async function materializeForRun(runId: string): Promise<MaterializedRunOutput> {
  const { events } = await listRunEvents(runId);
  return materializeRunOutput(events);
}

/**
 * Creates a {@link SidePanelAgentController} wired to browser permissions, session storage,
 * and the durable IndexedDB run ledger.
 *
 * @param deps - Browser adapters and optional fetch/clock overrides for tests.
 * @returns Controller coordinating target lookup, sends, reconciliation, and cancellation.
 */
export function createSidePanelAgentController(
  deps: SidePanelAgentControllerDependencies,
): SidePanelAgentController {
  const now = deps.now ?? (() => new Date().toISOString());
  const baseFetch: typeof fetch = deps.fetchImpl ?? ((input, init) => fetch(input, init));
  const vault = createCredentialVault(deps.sessionStorage, now);
  let activeAbort: AbortController | null = null;

  const createTransportForProfile = (profile: AgentProfile) => {
    const authFetch = createAuthenticatedFetch({
      fetchImpl: baseFetch,
      getHeaders: async () => (await resolveAgentAuthHeaders(profile, vault)) ?? {},
    });
    return createExtensionAgentTransport({
      fetchImpl: authFetch,
      permissions: deps.permissions,
    });
  };

  const replaceActiveAbort = (): AbortController => {
    activeAbort?.abort();
    const controller = new AbortController();
    activeAbort = controller;
    return controller;
  };

  return {
    async loadTargets(): Promise<LoadedAgentTargets> {
      const profiles = await listAgents();
      const items: SidePanelAgentTarget[] = [];
      for (const profile of profiles) {
        items.push({
          profile,
          origin: safeOrigin(profile.selectedInterfaceUrl),
          authStatus: await evaluateAuthStatus(profile, vault),
        });
      }

      const stored = await deps.sessionStorage.get(PENDING_AGENT_TARGET_SESSION_KEY);
      const rawPending = stored[PENDING_AGENT_TARGET_SESSION_KEY];
      let pendingAgentId: string | undefined;
      if (rawPending !== undefined) {
        await deps.sessionStorage.remove(PENDING_AGENT_TARGET_SESSION_KEY);
        if (
          typeof rawPending === "string" &&
          items.some((item) => item.profile.id === rawPending)
        ) {
          pendingAgentId = rawPending;
        }
      }

      return pendingAgentId !== undefined ? { items, pendingAgentId } : { items };
    },

    async send(options: SendFromSidePanelOptions): Promise<AgentRun> {
      const profile = await getAgent(options.agentId);
      if (profile === null || profile.deletedAt !== undefined) {
        throw new Error("Selected agent is no longer available.");
      }
      const abortController = replaceActiveAbort();
      const transport = createTransportForProfile(profile);
      let latest: AgentRun | null = null;
      try {
        for await (
          const run of sendAgentPrompt({
            sessionId: options.sessionId,
            profile,
            deliveryMode: options.deliveryMode,
            selectedNoteIds: options.selectedNoteIds,
            requestText: options.requestText,
            transport,
            signal: abortController.signal,
            resolveHeaders: (targetProfile) => resolveAgentAuthHeaders(targetProfile, vault),
            now,
          })
        ) {
          latest = run;
          const output = await materializeForRun(run.id);
          const streaming = run.connectionState === "queued" ||
            run.connectionState === "connecting" ||
            run.connectionState === "streaming";
          options.onUpdate({ run, output, streaming });
        }
      } finally {
        if (activeAbort === abortController) {
          activeAbort = null;
        }
      }
      if (latest === null) {
        throw new Error("The run was removed before delivery finished.");
      }
      return latest;
    },

    async reconcile(
      run: AgentRun,
      onUpdate: (update: SidePanelRunUpdate) => void,
    ): Promise<AgentRun> {
      const profile = await getAgent(run.agentId);
      if (profile === null || profile.deletedAt !== undefined) {
        throw new Error("The configured agent for this run has been removed.");
      }
      const abortController = replaceActiveAbort();
      const transport = createTransportForProfile(profile);
      let headers: Readonly<Record<string, string>> | undefined;
      try {
        headers = await resolveAgentAuthHeaders(profile, vault);
      } catch (cause) {
        if (activeAbort === abortController) activeAbort = null;
        throw cause;
      }

      let latest: AgentRun = run;
      try {
        const reconcileOptions: {
          run: AgentRun;
          profile: AgentProfile;
          transport: ReturnType<typeof createExtensionAgentTransport>;
          signal: AbortSignal;
          headers?: Readonly<Record<string, string>>;
          now: () => string;
        } = {
          run,
          profile,
          transport,
          signal: abortController.signal,
          now,
        };
        if (headers !== undefined) reconcileOptions.headers = headers;

        for await (const next of reconcileRun(reconcileOptions)) {
          latest = next;
          const output = await materializeForRun(next.id);
          const streaming = next.connectionState === "reconciling" ||
            next.connectionState === "streaming";
          onUpdate({ run: next, output, streaming });
        }
      } finally {
        if (activeAbort === abortController) {
          activeAbort = null;
        }
      }
      return latest;
    },

    async refreshVisible(runs: readonly AgentRun[]): Promise<readonly AgentRun[]> {
      const abortController = replaceActiveAbort();
      const transport = createExtensionAgentTransport({
        fetchImpl: baseFetch,
        permissions: deps.permissions,
      });
      try {
        return await refreshVisibleRuns(
          runs,
          getAgent,
          transport,
          abortController.signal,
          (profile) => resolveAgentAuthHeaders(profile, vault),
          now,
        );
      } finally {
        if (activeAbort === abortController) {
          activeAbort = null;
        }
      }
    },

    abort(): void {
      activeAbort?.abort();
      activeAbort = null;
    },

    async openAgentSettings(): Promise<void> {
      await deps.openOptionsPage();
    },
  };
}
