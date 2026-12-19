/// <reference lib="dom" />
/**
 * Public Agent Card discovery, conditional caching, interface selection, and security-revision
 * computation for extension-managed A2A agents.
 *
 * Never requests browser permissions internally and never follows HTTP redirects.
 *
 * @module
 */

import {
  A2AClientError,
  type A2AClientLimits,
  type AgentCard,
  createA2AClientFactory,
} from "./client/mod.ts";
import { normalizeRemoteOrigin, type RemoteOriginGrant } from "./remote-access.ts";
import type { AgentCardCacheMetadata, AgentProfile, AgentTransportBinding } from "./types.ts";

/** Default well-known path for discovering an A2A public Agent Card. */
export const WELL_KNOWN_AGENT_CARD_PATH = "/.well-known/agent-card.json";

/** Conservative runtime budgets settled in `docs/specs/a2a-client.md`. */
export const A2A_CLIENT_LIMITS: A2AClientLimits = {
  cardBytes: 64 * 1024,
  jsonBytes: 2 * 1024 * 1024,
  sseFrameBytes: 256 * 1024,
  requestMs: 10_000,
  firstByteMs: 5_000,
  streamIdleMs: 30_000,
};

/** Default browser-supported transport preference order. */
export const DEFAULT_TRANSPORT_PREFERENCE: readonly AgentTransportBinding[] = [
  "JSONRPC",
  "HTTP+JSON",
];

/** Input parameters for {@link discoverAgent}. */
export interface DiscoverAgentRequest {
  /** Base origin/URL or explicit public Agent Card URL entered by the user. */
  readonly cardUrl: string;
  /** Caller-owned cancellation signal. */
  readonly signal: AbortSignal;
  /** Fetch implementation (defaults to `globalThis.fetch`). */
  readonly fetchImpl?: typeof fetch;
  /** Ordered transport preference (defaults to JSON-RPC, then HTTP+JSON). */
  readonly preferredTransports?: readonly AgentTransportBinding[];
  /** Explicit limits (defaults to {@link A2A_CLIENT_LIMITS}). */
  readonly limits?: A2AClientLimits;
  /** Origins already granted by the user; used to compute `additionalOrigins`. */
  readonly grantedOrigins?: ReadonlySet<string>;
  /** Profile id to assign when creating a new profile. */
  readonly id?: string;
  /** Whether the new profile should be the default agent. */
  readonly isDefault?: boolean;
  /** Optional clock override for deterministic tests. */
  readonly now?: () => string;
}

/** Result returned by {@link discoverAgent}. */
export interface DiscoverAgentResult {
  readonly profile: AgentProfile;
  readonly card: AgentCard;
  readonly additionalOrigins: readonly RemoteOriginGrant[];
}

/** Result returned by {@link refreshAgentCard}. */
export type RefreshAgentResult =
  | { readonly status: "not-modified"; readonly profile: AgentProfile }
  | {
    readonly status: "updated";
    readonly profile: AgentProfile;
    readonly card: AgentCard;
    readonly securityRevisionChanged: boolean;
    readonly additionalOrigins: readonly RemoteOriginGrant[];
  };

/**
 * Normalizes a user-entered origin, base URL, or explicit Agent Card URL into a canonical HTTPS
 * or loopback-HTTP public Agent Card URL.
 *
 * @param candidate - Raw URL or origin string entered by the user.
 * @returns Normalized absolute Agent Card URL string.
 * @throws {TypeError} When the URL fails {@link normalizeRemoteOrigin} validation.
 */
export function normalizeAgentCardUrl(candidate: string): string {
  const trimmed = candidate.trim();
  const grant = normalizeRemoteOrigin(trimmed);
  const url = new URL(trimmed);
  if (url.pathname === "" || url.pathname === "/") {
    url.pathname = WELL_KNOWN_AGENT_CARD_PATH;
    url.search = "";
  }
  return `${grant.origin}${url.pathname}${url.search}`;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Computes a deterministic SHA-256 fingerprint binding credentials to the selected interface
 * origin, public security schemes, agent-level requirements, and chosen requirement fingerprint.
 *
 * @param card - Validated public Agent Card.
 * @param selectedInterfaceOrigin - Exact origin of the chosen A2A interface.
 * @param selectedRequirementFingerprint - Optional user-selected requirement fingerprint.
 * @returns Lowercase hex SHA-256 digest.
 */
export async function computeSecurityRevision(
  card: AgentCard,
  selectedInterfaceOrigin: string,
  selectedRequirementFingerprint?: string,
): Promise<string> {
  const payload = canonicalJson({
    selectedInterfaceOrigin,
    selectedRequirementFingerprint: selectedRequirementFingerprint ?? null,
    securitySchemes: card.securitySchemes ?? {},
    securityRequirements: card.securityRequirements ?? [],
  });
  const bytes = new TextEncoder().encode(payload);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function parseCacheMetadata(headers: Headers, nowIso: string): AgentCardCacheMetadata {
  const cache: { etag?: string; lastModified?: string; expiresAt?: string } = {};
  const etag = headers.get("etag");
  if (etag !== null && etag.trim() !== "") cache.etag = etag.trim();
  const lastModified = headers.get("last-modified");
  if (lastModified !== null && lastModified.trim() !== "") {
    cache.lastModified = lastModified.trim();
  }
  const cacheControl = headers.get("cache-control");
  if (cacheControl !== null) {
    const match = cacheControl.match(/max-age=(\d+)/i);
    if (match?.[1] !== undefined) {
      const seconds = Number(match[1]);
      if (Number.isFinite(seconds) && seconds >= 0) {
        const expiresMs = Date.parse(nowIso) + seconds * 1000;
        cache.expiresAt = new Date(expiresMs).toISOString();
      }
    }
  }
  return cache;
}

class NotModifiedError extends Error {
  constructor() {
    super("Agent Card not modified");
    this.name = "NotModifiedError";
  }
}

function isRedirectResponse(response: Response): boolean {
  return response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400 &&
    response.status !== 304);
}

/**
 * Discovers and validates a public Agent Card without requesting browser permissions.
 *
 * @param request - Discovery URL, signal, injected fetch, and optional overrides.
 * @returns The constructed {@link AgentProfile}, validated card, and any additional origins that
 * still require an explicit user grant before connecting.
 */
export async function discoverAgent(request: DiscoverAgentRequest): Promise<DiscoverAgentResult> {
  const normalizedCardUrl = normalizeAgentCardUrl(request.cardUrl);
  const cardGrant = normalizeRemoteOrigin(normalizedCardUrl);
  const fetchImpl = request.fetchImpl ?? globalThis.fetch;
  const nowIso = (request.now ?? (() => new Date().toISOString()))();
  let capturedCache: AgentCardCacheMetadata = {};

  const guardedFetch: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const targetGrant = normalizeRemoteOrigin(req.url);
    if (targetGrant.origin !== cardGrant.origin) {
      throw new A2AClientError("Discovery request origin mismatch", { code: "invalid-request" });
    }
    const response = await fetchImpl(new Request(req, { redirect: "manual" }));
    if (isRedirectResponse(response)) {
      throw new A2AClientError("Agent Card discovery refuses HTTP redirects", {
        code: "invalid-response",
        status: response.status,
      });
    }
    if (response.ok) {
      capturedCache = parseCacheMetadata(response.headers, nowIso);
    }
    return response;
  };

  const factory = createA2AClientFactory({
    fetch: guardedFetch,
    preferredTransports: request.preferredTransports ?? DEFAULT_TRANSPORT_PREFERENCE,
    limits: request.limits ?? A2A_CLIENT_LIMITS,
  });

  const card = await factory.resolve(new URL(normalizedCardUrl), request.signal);
  const target = factory.select(card);
  const interfaceGrant = normalizeRemoteOrigin(target.url.toString());

  const granted = request.grantedOrigins ?? new Set([cardGrant.origin]);
  const additionalOrigins: RemoteOriginGrant[] = [];
  if (interfaceGrant.origin !== cardGrant.origin && !granted.has(interfaceGrant.origin)) {
    additionalOrigins.push(interfaceGrant);
  }

  const securityRevision = await computeSecurityRevision(card, interfaceGrant.origin);
  const displayName = card.name?.trim() || new URL(normalizedCardUrl).hostname;

  const profile: {
    id: string;
    cardUrl: string;
    displayName: string;
    description?: string;
    selectedInterfaceUrl: string;
    protocolBinding: AgentTransportBinding;
    protocolVersion: "1.0";
    securityRevision: string;
    tenant?: string;
    streaming: boolean;
    defaultInputModes: string[];
    defaultOutputModes: string[];
    isDefault: boolean;
    publicCardJson: string;
    cache: AgentCardCacheMetadata;
    createdAt: string;
    updatedAt: string;
  } = {
    id: request.id ?? crypto.randomUUID(),
    cardUrl: normalizedCardUrl,
    displayName,
    selectedInterfaceUrl: target.url.toString(),
    protocolBinding: target.transport,
    protocolVersion: "1.0",
    securityRevision,
    streaming: card.capabilities?.streaming === true,
    defaultInputModes: card.defaultInputModes ?? card.default_input_modes ?? [],
    defaultOutputModes: card.defaultOutputModes ?? card.default_output_modes ?? [],
    isDefault: request.isDefault ?? false,
    publicCardJson: JSON.stringify(card),
    cache: capturedCache,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  if (card.description !== undefined && card.description.trim() !== "") {
    profile.description = card.description.trim();
  }
  if (target.tenant !== undefined) {
    profile.tenant = target.tenant;
  }

  return { profile, card, additionalOrigins };
}

/**
 * Refreshes an existing agent profile's public Agent Card using conditional HTTP headers.
 * Preserves the stored profile on `304 Not Modified` and flags security-revision changes so
 * callers can disconnect stale credentials.
 *
 * @param profile - Previously saved agent profile.
 * @param options - Signal, fetch override, transport preference, and limits.
 * @returns Either `not-modified` with the existing profile or `updated` with the new profile.
 */
export async function refreshAgentCard(
  profile: AgentProfile,
  options: {
    readonly signal: AbortSignal;
    readonly fetchImpl?: typeof fetch;
    readonly preferredTransports?: readonly AgentTransportBinding[];
    readonly limits?: A2AClientLimits;
    readonly grantedOrigins?: ReadonlySet<string>;
    readonly now?: () => string;
  },
): Promise<RefreshAgentResult> {
  const cardGrant = normalizeRemoteOrigin(profile.cardUrl);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const nowIso = (options.now ?? (() => new Date().toISOString()))();
  let capturedCache: AgentCardCacheMetadata = profile.cache;
  let notModified = false;

  const conditionalFetch: typeof fetch = async (input, init) => {
    const baseReq = input instanceof Request ? input : new Request(input, init);
    const targetGrant = normalizeRemoteOrigin(baseReq.url);
    if (targetGrant.origin !== cardGrant.origin) {
      throw new A2AClientError("Refresh request origin mismatch", { code: "invalid-request" });
    }
    const headers = new Headers(baseReq.headers);
    if (profile.cache.etag !== undefined) {
      headers.set("If-None-Match", profile.cache.etag);
    }
    if (profile.cache.lastModified !== undefined) {
      headers.set("If-Modified-Since", profile.cache.lastModified);
    }
    const response = await fetchImpl(new Request(baseReq, { headers, redirect: "manual" }));
    if (isRedirectResponse(response)) {
      throw new A2AClientError("Agent Card refresh refuses HTTP redirects", {
        code: "invalid-response",
        status: response.status,
      });
    }
    if (response.status === 304) {
      notModified = true;
      throw new NotModifiedError();
    }
    if (response.ok) {
      capturedCache = parseCacheMetadata(response.headers, nowIso);
    }
    return response;
  };

  const factory = createA2AClientFactory({
    fetch: conditionalFetch,
    preferredTransports: options.preferredTransports ?? DEFAULT_TRANSPORT_PREFERENCE,
    limits: options.limits ?? A2A_CLIENT_LIMITS,
  });

  let card: AgentCard;
  try {
    card = await factory.resolve(new URL(profile.cardUrl), options.signal);
  } catch (error) {
    if (notModified || error instanceof NotModifiedError) {
      return { status: "not-modified", profile };
    }
    throw error;
  }

  const target = factory.select(card);
  const interfaceGrant = normalizeRemoteOrigin(target.url.toString());
  const granted = options.grantedOrigins ?? new Set([cardGrant.origin]);
  const additionalOrigins: RemoteOriginGrant[] = [];
  if (interfaceGrant.origin !== cardGrant.origin && !granted.has(interfaceGrant.origin)) {
    additionalOrigins.push(interfaceGrant);
  }

  const nextRevision = await computeSecurityRevision(
    card,
    interfaceGrant.origin,
    profile.selectedSecurityRequirementFingerprint,
  );
  const securityRevisionChanged = nextRevision !== profile.securityRevision;

  const updated: {
    id: string;
    cardUrl: string;
    displayName: string;
    description?: string;
    selectedInterfaceUrl: string;
    protocolBinding: AgentTransportBinding;
    protocolVersion: "1.0";
    securityRevision: string;
    selectedSecurityRequirementFingerprint?: string;
    tenant?: string;
    streaming: boolean;
    defaultInputModes: string[];
    defaultOutputModes: string[];
    isDefault: boolean;
    publicCardJson: string;
    cache: AgentCardCacheMetadata;
    createdAt: string;
    updatedAt: string;
  } = {
    id: profile.id,
    cardUrl: profile.cardUrl,
    displayName: card.name?.trim() || profile.displayName,
    selectedInterfaceUrl: target.url.toString(),
    protocolBinding: target.transport,
    protocolVersion: "1.0",
    securityRevision: nextRevision,
    streaming: card.capabilities?.streaming === true,
    defaultInputModes: card.defaultInputModes ?? card.default_input_modes ?? [],
    defaultOutputModes: card.defaultOutputModes ?? card.default_output_modes ?? [],
    isDefault: profile.isDefault,
    publicCardJson: JSON.stringify(card),
    cache: capturedCache,
    createdAt: profile.createdAt,
    updatedAt: nowIso,
  };
  const description = card.description?.trim();
  if (description !== undefined && description !== "") {
    updated.description = description;
  }
  if (!securityRevisionChanged && profile.selectedSecurityRequirementFingerprint !== undefined) {
    updated.selectedSecurityRequirementFingerprint = profile.selectedSecurityRequirementFingerprint;
  }
  if (target.tenant !== undefined) {
    updated.tenant = target.tenant;
  }

  return {
    status: "updated",
    profile: updated,
    card,
    securityRevisionChanged,
    additionalOrigins,
  };
}
