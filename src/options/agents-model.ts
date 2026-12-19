/// <reference lib="dom" />
/**
 * State controller for configuring multiple A2A agents in the options page.
 *
 * Keeps browser permission requests strictly inside originating user-click call stacks and never
 * echoes stored credential values back into UI state.
 *
 * @module
 */

import {
  getAgent,
  listAgents,
  putAgent,
  setDefaultAgent,
  softDeleteAgent,
} from "../shared/a2a/agent-repository.ts";
import {
  createCredentialVault,
  type CredentialVault,
} from "../shared/a2a/auth/credential-vault.ts";
import {
  createBearerAuthStrategy,
  createHeaderApiKeyAuthStrategy,
  isAllowedApiKeyHeaderName,
} from "../shared/a2a/auth/header-auth.ts";
import {
  evaluateSecurityRequirements,
  type SecurityEvaluation,
} from "../shared/a2a/auth/strategy-registry.ts";
import type { AgentCard } from "../shared/a2a/client/mod.ts";
import {
  computeSecurityRevision,
  discoverAgent,
  normalizeAgentCardUrl,
  refreshAgentCard,
} from "../shared/a2a/discovery.ts";
import {
  normalizeRemoteOrigin,
  type RemoteOriginGrant,
  requestRemoteOrigin,
} from "../shared/a2a/remote-access.ts";
import type { AgentAuthenticationStatus, AgentProfile } from "../shared/a2a/types.ts";
import type { BrowserShim, StorageArea } from "../shared/browser.ts";

/** One active agent profile enriched with live session-auth evaluation for display. */
export interface AgentListItem {
  readonly profile: AgentProfile;
  readonly origin: string;
  readonly permissionPattern: string;
  readonly authStatus: AgentAuthenticationStatus;
  readonly securityEvaluation: SecurityEvaluation;
  readonly card: AgentCard;
}

/** Pending multi-origin discovery awaiting a second explicit user gesture. */
export interface PendingInterfaceOrigin {
  readonly profile: AgentProfile;
  readonly card: AgentCard;
  readonly grant: RemoteOriginGrant;
}

/** Scheme input descriptor surfaced to the options UI when credentials are required. */
export interface MissingCredentialScheme {
  readonly schemeName: string;
  readonly kind: "bearer" | "api-key-header";
  readonly headerName?: string;
}

/** Explicit state machine for the Add-agent workflow. */
export type AddAgentFlowState =
  | { readonly status: "idle" }
  | { readonly status: "requesting-card-origin"; readonly origin: string; readonly pattern: string }
  | { readonly status: "discovering"; readonly cardUrl: string }
  | { readonly status: "needs-interface-origin"; readonly pending: PendingInterfaceOrigin }
  | {
    readonly status: "needs-auth-selection";
    readonly profile: AgentProfile;
    readonly evaluation: Extract<SecurityEvaluation, { readonly status: "needs-selection" }>;
  }
  | {
    readonly status: "needs-credentials";
    readonly profile: AgentProfile;
    readonly missingSchemes: readonly MissingCredentialScheme[];
  }
  | { readonly status: "failed"; readonly message: string };

/** Result returned by {@link AgentsController.refreshAgent}. */
export type RefreshAgentUiResult =
  | { readonly status: "not-modified" }
  | { readonly status: "updated"; readonly securityRevisionChanged: boolean };

/** Operations exposed to the Options page Agents section. */
export interface AgentsController {
  loadAgents(): Promise<readonly AgentListItem[]>;
  beginAddAgent(rawUrl: string): Promise<AddAgentFlowState>;
  grantAdditionalOrigin(pending: PendingInterfaceOrigin): Promise<AddAgentFlowState>;
  selectSecurityRequirement(agentId: string, fingerprint: string): Promise<AddAgentFlowState>;
  connectHeaderCredential(
    agentId: string,
    schemeName: string,
    secret: string,
    headerName?: string,
  ): Promise<void>;
  refreshAgent(agentId: string): Promise<RefreshAgentUiResult>;
  setDefault(agentId: string): Promise<void>;
  disconnectAgent(agentId: string): Promise<void>;
  removeAgent(agentId: string): Promise<void>;
}

/** Dependencies for {@link createAgentsController}. */
export interface AgentsControllerDependencies {
  readonly permissions: BrowserShim["permissions"];
  readonly sessionStorage: StorageArea;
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

function patternFor(permissions: BrowserShim["permissions"], grant: RemoteOriginGrant): string {
  return permissions.engine === "chrome" ? grant.chromePattern : grant.firefoxPattern;
}

function describeMissingSchemes(
  card: AgentCard,
  missingNames: readonly string[],
): MissingCredentialScheme[] {
  const schemesMap = card.securitySchemes ?? {};
  const result: MissingCredentialScheme[] = [];
  for (const schemeName of missingNames) {
    const def = schemesMap[schemeName];
    const httpScheme = def?.httpAuthSecurityScheme ?? def?.http_auth_security_scheme;
    if (httpScheme?.scheme?.toLowerCase() === "bearer") {
      result.push({ schemeName, kind: "bearer" });
      continue;
    }
    const apiKey = def?.apiKeySecurityScheme ?? def?.api_key_security_scheme;
    if (
      apiKey?.location?.toLowerCase() === "header" &&
      typeof apiKey.name === "string" &&
      isAllowedApiKeyHeaderName(apiKey.name)
    ) {
      result.push({ schemeName, kind: "api-key-header", headerName: apiKey.name });
    }
  }
  return result;
}

async function evaluateProfile(
  profile: AgentProfile,
  card: AgentCard,
  vault: CredentialVault,
): Promise<{ authStatus: AgentAuthenticationStatus; evaluation: SecurityEvaluation }> {
  const bearer = createBearerAuthStrategy(vault);
  const apiKey = createHeaderApiKeyAuthStrategy(vault);
  const origin = normalizeRemoteOrigin(profile.selectedInterfaceUrl).origin;

  const schemes = card.securitySchemes ?? {};
  const available = new Set<string>();
  for (const schemeName of Object.keys(schemes)) {
    const has = await vault.hasCredential({
      agentId: profile.id,
      schemeName,
      securityRevision: profile.securityRevision,
      origin,
    });
    if (has) available.add(schemeName);
  }

  const evaluation = evaluateSecurityRequirements(
    card,
    [bearer, apiKey],
    (name) => available.has(name),
    profile.selectedSecurityRequirementFingerprint,
  );
  const authStatus: AgentAuthenticationStatus =
    evaluation.status === "no-auth" || evaluation.status === "ready"
      ? "connected"
      : evaluation.status === "unsupported"
      ? "unsupported"
      : "required";
  return { authStatus, evaluation };
}

function nextFlowAfterSave(
  profile: AgentProfile,
  card: AgentCard,
  evaluation: SecurityEvaluation,
): AddAgentFlowState {
  if (evaluation.status === "needs-selection") {
    return { status: "needs-auth-selection", profile, evaluation };
  }
  if (evaluation.status === "needs-credentials") {
    return {
      status: "needs-credentials",
      profile,
      missingSchemes: describeMissingSchemes(card, evaluation.missingSchemes),
    };
  }
  return { status: "idle" };
}

/**
 * Creates the multi-agent management controller for the extension options page.
 *
 * @param deps - Browser permissions, session storage, and optional fetch/clock overrides.
 * @returns Controller coordinating discovery, grants, credentials, refresh, and removal.
 */
export function createAgentsController(deps: AgentsControllerDependencies): AgentsController {
  const now = deps.now ?? (() => new Date().toISOString());
  const vault = createCredentialVault(deps.sessionStorage, now);

  const finalizeProfileSave = async (
    profile: AgentProfile,
    card: AgentCard,
  ): Promise<AddAgentFlowState> => {
    const active = await listAgents();
    const isFirst = active.length === 0;
    const toSave: AgentProfile = isFirst ? { ...profile, isDefault: true } : profile;
    await putAgent(toSave);
    const { evaluation } = await evaluateProfile(toSave, card, vault);
    return nextFlowAfterSave(toSave, card, evaluation);
  };

  return {
    async loadAgents() {
      const profiles = await listAgents();
      const items: AgentListItem[] = [];
      for (const profile of profiles) {
        const card = parseCard(profile.publicCardJson);
        const grant = normalizeRemoteOrigin(profile.selectedInterfaceUrl);
        const { authStatus, evaluation } = await evaluateProfile(profile, card, vault);
        items.push({
          profile,
          origin: grant.origin,
          permissionPattern: patternFor(deps.permissions, grant),
          authStatus,
          securityEvaluation: evaluation,
          card,
        });
      }
      return items;
    },

    async beginAddAgent(rawUrl) {
      let cardUrl: string;
      let cardGrant: RemoteOriginGrant;
      try {
        cardUrl = normalizeAgentCardUrl(rawUrl);
        cardGrant = normalizeRemoteOrigin(cardUrl);
      } catch (error) {
        return {
          status: "failed",
          message: error instanceof Error ? error.message : "Enter a valid HTTPS or loopback URL.",
        };
      }

      // Must run inside the originating user-click stack.
      const granted = await requestRemoteOrigin(deps.permissions, cardGrant);
      if (!granted) {
        return {
          status: "failed",
          message: `Permission was denied for ${cardGrant.origin}.`,
        };
      }

      try {
        const controller = new AbortController();
        const result = await discoverAgent({
          cardUrl,
          signal: controller.signal,
          grantedOrigins: new Set([cardGrant.origin]),
          now,
          ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
        });
        if (result.additionalOrigins.length > 0 && result.additionalOrigins[0] !== undefined) {
          return {
            status: "needs-interface-origin",
            pending: {
              profile: result.profile,
              card: result.card,
              grant: result.additionalOrigins[0],
            },
          };
        }
        return await finalizeProfileSave(result.profile, result.card);
      } catch (error) {
        return {
          status: "failed",
          message: error instanceof Error ? error.message : "Could not discover Agent Card.",
        };
      }
    },

    async grantAdditionalOrigin(pending) {
      const granted = await requestRemoteOrigin(deps.permissions, pending.grant);
      if (!granted) {
        return {
          status: "failed",
          message: `Permission was denied for interface origin ${pending.grant.origin}.`,
        };
      }
      try {
        return await finalizeProfileSave(pending.profile, pending.card);
      } catch (error) {
        return {
          status: "failed",
          message: error instanceof Error ? error.message : "Could not save agent profile.",
        };
      }
    },

    async selectSecurityRequirement(agentId, fingerprint) {
      const profile = await getAgent(agentId);
      if (profile === null || profile.deletedAt !== undefined) {
        return { status: "failed", message: "Agent profile not found." };
      }
      const card = parseCard(profile.publicCardJson);
      const origin = normalizeRemoteOrigin(profile.selectedInterfaceUrl).origin;
      const securityRevision = await computeSecurityRevision(card, origin, fingerprint);
      const updated: AgentProfile = {
        ...profile,
        securityRevision,
        selectedSecurityRequirementFingerprint: fingerprint,
        updatedAt: now(),
      };
      await putAgent(updated);
      const { evaluation } = await evaluateProfile(updated, card, vault);
      return nextFlowAfterSave(updated, card, evaluation);
    },

    async connectHeaderCredential(agentId, schemeName, secret, headerName) {
      const profile = await getAgent(agentId);
      if (profile === null || profile.deletedAt !== undefined) {
        throw new Error("Agent profile not found.");
      }
      const card = parseCard(profile.publicCardJson);
      const origin = normalizeRemoteOrigin(profile.selectedInterfaceUrl).origin;
      const scheme = card.securitySchemes?.[schemeName];
      const httpScheme = scheme?.httpAuthSecurityScheme ?? scheme?.http_auth_security_scheme;
      const apiKey = scheme?.apiKeySecurityScheme ?? scheme?.api_key_security_scheme;

      const key = {
        agentId: profile.id,
        schemeName,
        securityRevision: profile.securityRevision,
        origin,
      };
      if (httpScheme?.scheme?.toLowerCase() === "bearer") {
        await vault.setCredential(key, { kind: "bearer", token: secret });
        return;
      }
      const resolvedHeader = headerName ?? apiKey?.name;
      if (
        apiKey?.location?.toLowerCase() === "header" &&
        typeof resolvedHeader === "string" &&
        isAllowedApiKeyHeaderName(resolvedHeader)
      ) {
        await vault.setCredential(key, {
          kind: "api-key-header",
          headerName: resolvedHeader,
          value: secret,
        });
        return;
      }
      throw new Error(`Unsupported authentication scheme: ${schemeName}`);
    },

    async refreshAgent(agentId) {
      const profile = await getAgent(agentId);
      if (profile === null || profile.deletedAt !== undefined) {
        throw new Error("Agent profile not found.");
      }
      const result = await refreshAgentCard(profile, {
        signal: new AbortController().signal,
        now,
        ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
      });
      if (result.status === "not-modified") {
        return { status: "not-modified" };
      }
      if (result.securityRevisionChanged) {
        await vault.clearAgentCredentials(agentId);
      }
      await putAgent(result.profile);
      return { status: "updated", securityRevisionChanged: result.securityRevisionChanged };
    },

    async setDefault(agentId) {
      await setDefaultAgent(agentId, now());
    },

    async disconnectAgent(agentId) {
      await vault.clearAgentCredentials(agentId);
    },

    async removeAgent(agentId) {
      const removed = await softDeleteAgent(agentId, now());
      await vault.clearAgentCredentials(agentId);
      if (removed === null) return;

      const remaining = await listAgents();
      const stillUsedPatterns = new Set<string>();
      for (const profile of remaining) {
        stillUsedPatterns.add(
          patternFor(deps.permissions, normalizeRemoteOrigin(profile.cardUrl)),
        );
        stillUsedPatterns.add(
          patternFor(deps.permissions, normalizeRemoteOrigin(profile.selectedInterfaceUrl)),
        );
      }

      const candidatePatterns = new Set<string>([
        patternFor(deps.permissions, normalizeRemoteOrigin(removed.cardUrl)),
        patternFor(deps.permissions, normalizeRemoteOrigin(removed.selectedInterfaceUrl)),
      ]);
      const toRevoke = [...candidatePatterns].filter((p) => !stillUsedPatterns.has(p));
      if (toRevoke.length > 0) {
        await deps.permissions.remove({ origins: toRevoke });
      }
    },
  };
}
