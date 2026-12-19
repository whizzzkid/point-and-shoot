/**
 * Browser-session-only credential vault for A2A authentication material.
 *
 * Credentials are stored exclusively in `browser.storage.session` under keys bound to
 * `(agentId, securityRevision, schemeName)` so refreshing an Agent Card into a different security
 * revision immediately disconnects stale credentials without touching IndexedDB or `storage.local`.
 *
 * @module
 */

import type { StorageArea } from "../../browser.ts";

/** Discriminated credential payload accepted in Phase 1/2 header authentication. */
export type StoredCredentialPayload =
  | { readonly kind: "bearer"; readonly token: string }
  | { readonly kind: "api-key-header"; readonly headerName: string; readonly value: string };

/** One session-scoped credential record bound to an agent's exact origin and security revision. */
export interface StoredCredentialRecord {
  readonly agentId: string;
  readonly schemeName: string;
  readonly securityRevision: string;
  readonly origin: string;
  readonly payload: StoredCredentialPayload;
  readonly updatedAt: string;
}

/** Lookup key identifying a single bound credential record. */
export interface CredentialKey {
  readonly agentId: string;
  readonly schemeName: string;
  readonly securityRevision: string;
  readonly origin: string;
}

/** Public contract for managing session-only A2A credentials. */
export interface CredentialVault {
  setCredential(
    key: CredentialKey,
    payload: StoredCredentialPayload,
  ): Promise<void>;
  getCredential(key: CredentialKey): Promise<StoredCredentialRecord | null>;
  hasCredential(key: CredentialKey): Promise<boolean>;
  clearAgentCredentials(agentId: string): Promise<void>;
  clearAllCredentials(): Promise<void>;
}

const KEY_PREFIX = "a2a:cred:";

function encodeStorageKey(agentId: string, securityRevision: string, schemeName: string): string {
  return `${KEY_PREFIX}${encodeURIComponent(agentId)}:${encodeURIComponent(securityRevision)}:${
    encodeURIComponent(schemeName)
  }`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCredentialRecord(raw: unknown): StoredCredentialRecord | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.agentId !== "string" ||
    typeof raw.schemeName !== "string" ||
    typeof raw.securityRevision !== "string" ||
    typeof raw.origin !== "string" ||
    typeof raw.updatedAt !== "string" ||
    !isRecord(raw.payload)
  ) {
    return null;
  }
  const payload = raw.payload;
  let parsedPayload: StoredCredentialPayload | null = null;
  if (payload.kind === "bearer" && typeof payload.token === "string" && payload.token.length > 0) {
    parsedPayload = { kind: "bearer", token: payload.token };
  } else if (
    payload.kind === "api-key-header" &&
    typeof payload.headerName === "string" &&
    payload.headerName.length > 0 &&
    typeof payload.value === "string" &&
    payload.value.length > 0
  ) {
    parsedPayload = {
      kind: "api-key-header",
      headerName: payload.headerName,
      value: payload.value,
    };
  }
  if (parsedPayload === null) return null;
  return {
    agentId: raw.agentId,
    schemeName: raw.schemeName,
    securityRevision: raw.securityRevision,
    origin: raw.origin,
    payload: parsedPayload,
    updatedAt: raw.updatedAt,
  };
}

/**
 * Creates a {@link CredentialVault} backed solely by the provided `storage.session` area.
 *
 * @param sessionStorage - `BrowserShim["storage"]["session"]` adapter.
 * @param now - Optional clock override for deterministic tests.
 * @returns Session-scoped credential vault.
 */
export function createCredentialVault(
  sessionStorage: StorageArea,
  now: () => string = () => new Date().toISOString(),
): CredentialVault {
  return {
    async setCredential(key, payload) {
      if (
        key.agentId.length === 0 ||
        key.schemeName.length === 0 ||
        key.securityRevision.length === 0 ||
        key.origin.length === 0
      ) {
        throw new Error("Credential key fields must be non-empty");
      }
      if (payload.kind === "bearer" && payload.token.trim().length === 0) {
        throw new Error("Bearer credential value must be non-empty");
      }
      if (
        payload.kind === "api-key-header" &&
        (payload.headerName.trim().length === 0 || payload.value.trim().length === 0)
      ) {
        throw new Error("API key credential header name and value must be non-empty");
      }
      const storageKey = encodeStorageKey(key.agentId, key.securityRevision, key.schemeName);
      const record: StoredCredentialRecord = {
        agentId: key.agentId,
        schemeName: key.schemeName,
        securityRevision: key.securityRevision,
        origin: key.origin,
        payload,
        updatedAt: now(),
      };
      await sessionStorage.set({ [storageKey]: record });
    },

    async getCredential(key) {
      const storageKey = encodeStorageKey(key.agentId, key.securityRevision, key.schemeName);
      const items = await sessionStorage.get(storageKey);
      const parsed = parseCredentialRecord(items[storageKey]);
      if (parsed === null) return null;
      if (
        parsed.agentId !== key.agentId ||
        parsed.schemeName !== key.schemeName ||
        parsed.securityRevision !== key.securityRevision ||
        parsed.origin !== key.origin
      ) {
        return null;
      }
      return parsed;
    },

    async hasCredential(key) {
      return (await this.getCredential(key)) !== null;
    },

    async clearAgentCredentials(agentId) {
      const all = await sessionStorage.get(null);
      const prefix = `${KEY_PREFIX}${encodeURIComponent(agentId)}:`;
      const keysToRemove = Object.keys(all).filter((k) => k.startsWith(prefix));
      if (keysToRemove.length > 0) {
        await sessionStorage.remove(keysToRemove);
      }
    },

    async clearAllCredentials() {
      const all = await sessionStorage.get(null);
      const keysToRemove = Object.keys(all).filter((k) => k.startsWith(KEY_PREFIX));
      if (keysToRemove.length > 0) {
        await sessionStorage.remove(keysToRemove);
      }
    },
  };
}
