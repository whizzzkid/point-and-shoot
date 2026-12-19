/// <reference lib="dom" />
/**
 * Background message handlers for safe A2A target summaries, panel routing, and options navigation.
 *
 * Content scripts only ever pass a stored `agentId` — never an arbitrary remote URL — and never
 * receive Agent Card JSON, run history, or credential material.
 *
 * @module
 */

import { getAgent, listAgentTargetSummaries } from "../shared/a2a/agent-repository.ts";
import { createCredentialVault } from "../shared/a2a/auth/credential-vault.ts";
import {
  createBearerAuthStrategy,
  createHeaderApiKeyAuthStrategy,
} from "../shared/a2a/auth/header-auth.ts";
import { evaluateSecurityRequirements } from "../shared/a2a/auth/strategy-registry.ts";
import type { AgentCard } from "../shared/a2a/client/mod.ts";
import { normalizeRemoteOrigin } from "../shared/a2a/remote-access.ts";
import type { AgentAuthenticationStatus, AgentProfile } from "../shared/a2a/types.ts";
import type { BrowserShim } from "../shared/browser.ts";
import {
  isOpenPlanForAgentRequest,
  LIST_AGENT_TARGETS_MESSAGE,
  type ListAgentTargetsResponse,
  OPEN_AGENTS_SETTINGS_MESSAGE,
  PENDING_AGENT_TARGET_SESSION_KEY,
} from "../shared/messages.ts";

function parseCard(json: string): AgentCard {
  try {
    return JSON.parse(json) as AgentCard;
  } catch {
    return {};
  }
}

async function resolveAuthStatus(
  browser: Pick<BrowserShim, "storage">,
  profile: AgentProfile,
): Promise<AgentAuthenticationStatus> {
  const vault = createCredentialVault(browser.storage.session);
  const card = parseCard(profile.publicCardJson);
  const origin = normalizeRemoteOrigin(profile.selectedInterfaceUrl).origin;
  const available = new Set<string>();
  for (const schemeName of Object.keys(card.securitySchemes ?? {})) {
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
    [createBearerAuthStrategy(vault), createHeaderApiKeyAuthStrategy(vault)],
    (name) => available.has(name),
    profile.selectedSecurityRequirementFingerprint,
  );
  if (evaluation.status === "no-auth" || evaluation.status === "ready") return "connected";
  if (evaluation.status === "unsupported") return "unsupported";
  return "required";
}

/**
 * Registers background listeners serving non-secret agent target summaries and panel routing.
 *
 * @param browser Normalized extension browser shim.
 */
export function registerAgentTargetHandlers(browser: BrowserShim): void {
  const listener = (
    message: unknown,
    sender: { readonly tab?: { readonly id?: number } },
    sendResponse: (response?: unknown) => void,
  ): boolean | void => {
    if (message === LIST_AGENT_TARGETS_MESSAGE) {
      void listAgentTargetSummaries((profile) => resolveAuthStatus(browser, profile))
        .then((targets) => {
          const response: ListAgentTargetsResponse = { ok: true, targets };
          sendResponse(response);
        })
        .catch((error: unknown) => {
          const response: ListAgentTargetsResponse = {
            ok: false,
            error: {
              message: error instanceof Error ? error.message : "Could not load agent targets.",
            },
          };
          sendResponse(response);
        });
      return true;
    }

    if (isOpenPlanForAgentRequest(message)) {
      const tabId = sender.tab?.id;
      void (async () => {
        try {
          const profile = await getAgent(message.agentId);
          if (profile !== null && profile.deletedAt === undefined) {
            await browser.storage.session.set({
              [PENDING_AGENT_TARGET_SESSION_KEY]: profile.id,
            });
          } else {
            await browser.storage.session.remove(PENDING_AGENT_TARGET_SESSION_KEY);
          }
          await browser.openPanel(tabId);
          sendResponse({ ok: true });
        } catch (error: unknown) {
          sendResponse({
            ok: false,
            error: {
              message: error instanceof Error ? error.message : "Could not open notes panel.",
            },
          });
        }
      })();
      return true;
    }

    if (message === OPEN_AGENTS_SETTINGS_MESSAGE) {
      void browser.runtime.openOptionsPage()
        .then(() => sendResponse({ ok: true }))
        .catch((error: unknown) =>
          sendResponse({
            ok: false,
            error: {
              message: error instanceof Error ? error.message : "Could not open settings.",
            },
          })
        );
      return true;
    }

    return undefined;
  };

  browser.runtime.onMessage.addListener(listener);
}
