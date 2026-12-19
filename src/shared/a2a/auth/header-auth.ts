/// <reference lib="dom" />
/**
 * HTTP Bearer and header API-key authentication strategies plus a single-refresh authenticated
 * fetch wrapper.
 *
 * Refreshes headers at most once on HTTP `401`, never retries HTTP `403`, fails closed on
 * redirects, and never includes secret values in thrown errors.
 *
 * @module
 */

import type { SecurityScheme } from "../client/mod.ts";
import type { AgentProfile, AuthRequestContribution, AuthStrategy } from "../types.ts";
import type { CredentialVault } from "./credential-vault.ts";

const FORBIDDEN_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "cookie2",
  "host",
  "origin",
  "referer",
  "content-length",
  "content-type",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "upgrade",
  "accept",
  "accept-encoding",
  "a2a-version",
  "a2a-extensions",
]);

/**
 * Validates that a card-declared API key header name is safe to attach from an extension fetch.
 *
 * @param name - Header name declared by `apiKeySecurityScheme.name`.
 * @returns `true` if the header name is syntactically valid and not forbidden/reserved.
 */
export function isAllowedApiKeyHeaderName(name: string): boolean {
  const trimmed = name.trim();
  if (trimmed.length === 0 || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(trimmed)) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (FORBIDDEN_HEADER_NAMES.has(lower)) return false;
  if (lower.startsWith("sec-") || lower.startsWith("proxy-")) return false;
  return true;
}

function originOf(urlString: string): string {
  return new URL(urlString).origin;
}

function getHttpAuthScheme(scheme: SecurityScheme) {
  return scheme.httpAuthSecurityScheme ?? scheme.http_auth_security_scheme;
}

function getApiKeyScheme(scheme: SecurityScheme) {
  return scheme.apiKeySecurityScheme ?? scheme.api_key_security_scheme;
}

/**
 * Creates the HTTP Bearer authentication strategy reading tokens from the session vault.
 *
 * @param vault - Session-only credential vault.
 * @returns Strategy supporting `httpAuthSecurityScheme.scheme === "bearer"` (case-insensitive).
 */
export function createBearerAuthStrategy(vault: CredentialVault): AuthStrategy {
  return {
    supports(scheme) {
      const httpScheme = getHttpAuthScheme(scheme);
      return httpScheme?.scheme?.toLowerCase() === "bearer";
    },
    async prepare(profile: AgentProfile, schemeName: string): Promise<
      readonly AuthRequestContribution[]
    > {
      const record = await vault.getCredential({
        agentId: profile.id,
        schemeName,
        securityRevision: profile.securityRevision,
        origin: originOf(profile.selectedInterfaceUrl),
      });
      if (record === null || record.payload.kind !== "bearer") {
        throw new Error(`Missing Bearer credential for scheme "${schemeName}"`);
      }
      return [{ kind: "headers", values: { Authorization: `Bearer ${record.payload.token}` } }];
    },
  };
}

/**
 * Creates the header API-key authentication strategy reading keys from the session vault.
 *
 * @param vault - Session-only credential vault.
 * @returns Strategy supporting `apiKeySecurityScheme.location === "header"`.
 */
export function createHeaderApiKeyAuthStrategy(vault: CredentialVault): AuthStrategy {
  return {
    supports(scheme) {
      const apiKey = getApiKeyScheme(scheme);
      return apiKey?.location?.toLowerCase() === "header" &&
        typeof apiKey.name === "string" &&
        isAllowedApiKeyHeaderName(apiKey.name);
    },
    async prepare(profile: AgentProfile, schemeName: string): Promise<
      readonly AuthRequestContribution[]
    > {
      const record = await vault.getCredential({
        agentId: profile.id,
        schemeName,
        securityRevision: profile.securityRevision,
        origin: originOf(profile.selectedInterfaceUrl),
      });
      if (record === null || record.payload.kind !== "api-key-header") {
        throw new Error(`Missing API key credential for scheme "${schemeName}"`);
      }
      if (!isAllowedApiKeyHeaderName(record.payload.headerName)) {
        throw new Error(`Disallowed API key header name for scheme "${schemeName}"`);
      }
      return [
        {
          kind: "headers",
          values: { [record.payload.headerName]: record.payload.value },
        },
      ];
    },
  };
}

/** Options for {@link createAuthenticatedFetch}. */
export interface AuthenticatedFetchOptions {
  /** Underlying fetch implementation. */
  readonly fetchImpl: typeof fetch;
  /** Produces auth headers for a request; receives `isRefresh: true` on the single 401 retry. */
  readonly getHeaders: (
    context: { readonly isRefresh: boolean; readonly wwwAuthenticate: string | null },
  ) => Promise<Readonly<Record<string, string>>>;
}

/**
 * Wraps `fetch` to attach extension-managed authentication headers, refuse redirects, refresh
 * headers at most once on HTTP `401`, and never retry HTTP `403`.
 *
 * @param options - Base fetch implementation and header supplier.
 * @returns Authenticated fetch compatible with the portable A2A client.
 */
export function createAuthenticatedFetch(options: AuthenticatedFetchOptions): typeof fetch {
  return async (input, init) => {
    const baseRequest = input instanceof Request && init === undefined
      ? input
      : new Request(input, init);
    const bodyBuffer = baseRequest.method !== "GET" && baseRequest.method !== "HEAD"
      ? await baseRequest.clone().arrayBuffer()
      : undefined;

    const sendOnce = async (
      isRefresh: boolean,
      wwwAuthenticate: string | null,
    ): Promise<Response> => {
      const headers = new Headers(baseRequest.headers);
      const authHeaders = await options.getHeaders({ isRefresh, wwwAuthenticate });
      for (const [name, value] of Object.entries(authHeaders)) {
        headers.set(name, value);
      }
      const reqInit: RequestInit = {
        method: baseRequest.method,
        headers,
        redirect: "manual",
      };
      if (bodyBuffer !== undefined) {
        reqInit.body = bodyBuffer.slice(0);
      }
      if (baseRequest.signal !== undefined) {
        reqInit.signal = baseRequest.signal;
      }
      const response = await options.fetchImpl(new Request(baseRequest.url, reqInit));
      if (
        response.type === "opaqueredirect" ||
        (response.status >= 300 && response.status < 400 && response.status !== 304)
      ) {
        throw new Error(`Authenticated A2A request refused redirect (${response.status})`);
      }
      return response;
    };

    const first = await sendOnce(false, null);
    if (first.status !== 401) {
      return first;
    }
    const wwwAuthenticate = first.headers.get("www-authenticate");
    try {
      await first.body?.cancel();
    } catch {
      // Best-effort cleanup before retrying.
    }
    return await sendOnce(true, wwwAuthenticate);
  };
}
