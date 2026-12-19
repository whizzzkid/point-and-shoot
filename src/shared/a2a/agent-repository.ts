/// <reference lib="dom" />
/**
 * IndexedDB repository for configured public A2A Agent Card profiles.
 *
 * Opens a fresh connection per operation (matching the rest of the extension) so upgrades and
 * concurrent context writes never deadlock on stale handles.
 *
 * @module
 */

import {
  AGENTS_STORE,
  isQuotaExceeded,
  openStore,
  promisifyRequest,
  promisifyTransaction,
  QuotaExceededError,
  RecordValidationError,
} from "../store.ts";
import type { AgentAuthenticationStatus, AgentProfile, AgentTargetSummary } from "./types.ts";
import { validateAgentProfile } from "./validation.ts";

/** Options controlling whether soft-deleted profiles are returned by {@link listAgents}. */
export interface ListAgentsOptions {
  /** When `true`, includes soft-deleted profiles kept for historical run lookup. */
  readonly includeDeleted?: boolean;
}

/**
 * Lists stored agent profiles, newest update first. Active profiles are returned by default.
 *
 * @param options - Controls inclusion of soft-deleted profiles.
 * @returns Validated agent profiles sorted by `updatedAt` descending, then `id`.
 */
export async function listAgents(options: ListAgentsOptions = {}): Promise<AgentProfile[]> {
  const db = await openStore();
  try {
    const tx = db.transaction(AGENTS_STORE, "readonly");
    const raws = await promisifyRequest(tx.objectStore(AGENTS_STORE).getAll());
    const profiles: AgentProfile[] = [];
    for (const raw of raws) {
      const result = validateAgentProfile(raw);
      if (!result.valid) continue;
      if (!options.includeDeleted && result.value.deletedAt !== undefined) continue;
      profiles.push(result.value);
    }
    return profiles.sort((a, b) =>
      Number(b.isDefault) - Number(a.isDefault) ||
      b.updatedAt.localeCompare(a.updatedAt) ||
      a.id.localeCompare(b.id)
    );
  } finally {
    db.close();
  }
}

/**
 * Reads a single agent profile by id (including soft-deleted profiles for historical runs).
 *
 * @param id - Profile identifier.
 * @returns Validated profile or `null` when absent.
 */
export async function getAgent(id: string): Promise<AgentProfile | null> {
  const db = await openStore();
  try {
    const tx = db.transaction(AGENTS_STORE, "readonly");
    const raw = await promisifyRequest(tx.objectStore(AGENTS_STORE).get(id));
    if (raw === undefined) return null;
    const result = validateAgentProfile(raw);
    if (!result.valid) throw new RecordValidationError(result.error);
    return result.value;
  } finally {
    db.close();
  }
}

/**
 * Inserts or updates an agent profile, enforcing one active profile per `cardUrl` and at most
 * one active default profile in a single transaction.
 *
 * @param profile - Validated profile to store.
 * @throws {Error} When another active profile already exists for the same normalized `cardUrl`.
 * @throws {QuotaExceededError} When browser storage quota is exhausted.
 */
export async function putAgent(profile: AgentProfile): Promise<void> {
  const validation = validateAgentProfile(profile);
  if (!validation.valid) {
    throw new RecordValidationError(validation.error);
  }
  const db = await openStore();
  try {
    const tx = db.transaction(AGENTS_STORE, "readwrite");
    const store = tx.objectStore(AGENTS_STORE);
    const existing = await promisifyRequest(store.getAll());

    const activeDuplicate = existing.find((raw) => {
      const parsed = validateAgentProfile(raw);
      return parsed.valid &&
        parsed.value.deletedAt === undefined &&
        parsed.value.id !== profile.id &&
        parsed.value.cardUrl === profile.cardUrl;
    });
    if (activeDuplicate !== undefined && profile.deletedAt === undefined) {
      tx.abort();
      throw new Error(`An active agent profile already exists for ${profile.cardUrl}`);
    }

    if (profile.isDefault && profile.deletedAt === undefined) {
      for (const raw of existing) {
        const parsed = validateAgentProfile(raw);
        if (
          parsed.valid &&
          parsed.value.id !== profile.id &&
          parsed.value.isDefault
        ) {
          store.put({ ...parsed.value, isDefault: false, updatedAt: profile.updatedAt });
        }
      }
    }

    store.put(validation.value);
    await promisifyTransaction(tx);
  } catch (error) {
    if (isQuotaExceeded(error)) throw new QuotaExceededError(error);
    throw error;
  } finally {
    db.close();
  }
}

/**
 * Atomically marks one active profile as the default agent and clears all other defaults.
 *
 * @param id - Identifier of the active profile to promote.
 * @param now - Optional ISO timestamp override.
 * @throws {Error} When the target profile does not exist or has been soft-deleted.
 */
export async function setDefaultAgent(id: string, now = new Date().toISOString()): Promise<void> {
  const db = await openStore();
  try {
    const tx = db.transaction(AGENTS_STORE, "readwrite");
    const store = tx.objectStore(AGENTS_STORE);
    const all = await promisifyRequest(store.getAll());

    let found = false;
    for (const raw of all) {
      const parsed = validateAgentProfile(raw);
      if (!parsed.valid) continue;
      if (parsed.value.id === id) {
        if (parsed.value.deletedAt !== undefined) {
          tx.abort();
          throw new Error(`Cannot set deleted agent ${id} as default`);
        }
        found = true;
        if (!parsed.value.isDefault) {
          store.put({ ...parsed.value, isDefault: true, updatedAt: now });
        }
      } else if (parsed.value.isDefault) {
        store.put({ ...parsed.value, isDefault: false, updatedAt: now });
      }
    }
    if (!found) {
      tx.abort();
      throw new Error(`Agent profile ${id} not found`);
    }
    await promisifyTransaction(tx);
  } finally {
    db.close();
  }
}

/**
 * Soft-deletes an agent profile so historical runs retain their foreign key and target snapshot.
 * If the deleted profile was the default, promotes the most recently updated remaining active
 * profile to keep selection predictable when another agent exists.
 *
 * @param id - Identifier of the profile to soft-delete.
 * @param now - Optional ISO timestamp override.
 * @returns The soft-deleted profile, or `null` if it did not exist.
 */
export async function softDeleteAgent(
  id: string,
  now = new Date().toISOString(),
): Promise<AgentProfile | null> {
  const db = await openStore();
  try {
    const tx = db.transaction(AGENTS_STORE, "readwrite");
    const store = tx.objectStore(AGENTS_STORE);
    const all = await promisifyRequest(store.getAll());

    let target: AgentProfile | null = null;
    const remaining: AgentProfile[] = [];
    for (const raw of all) {
      const parsed = validateAgentProfile(raw);
      if (!parsed.valid) continue;
      if (parsed.value.id === id) {
        target = parsed.value;
      } else if (parsed.value.deletedAt === undefined) {
        remaining.push(parsed.value);
      }
    }
    if (target === null) {
      await promisifyTransaction(tx);
      return null;
    }

    const updated: AgentProfile = {
      ...target,
      isDefault: false,
      deletedAt: target.deletedAt ?? now,
      updatedAt: now,
    };
    store.put(updated);

    if (target.isDefault && !remaining.some((item) => item.isDefault) && remaining.length > 0) {
      remaining.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
      const replacement = remaining[0];
      if (replacement !== undefined) {
        store.put({ ...replacement, isDefault: true, updatedAt: now });
      }
    }

    await promisifyTransaction(tx);
    return updated;
  } finally {
    db.close();
  }
}

/**
 * Projects active agent profiles into non-secret target summaries safe for background routing
 * and content-script menus.
 *
 * @param getAuthStatus - Optional callback resolving live session auth status per profile.
 * @returns Non-secret target summaries sorted with the default agent first, then by name.
 */
export async function listAgentTargetSummaries(
  getAuthStatus: (profile: AgentProfile) =>
    | AgentAuthenticationStatus
    | Promise<
      AgentAuthenticationStatus
    > = () => "connected",
): Promise<AgentTargetSummary[]> {
  const profiles = await listAgents();
  const summaries: AgentTargetSummary[] = [];
  for (const profile of profiles) {
    let origin = profile.selectedInterfaceUrl;
    try {
      origin = new URL(profile.selectedInterfaceUrl).origin;
    } catch {
      // Preserve raw string only when a stored record was created with an unparseable URL.
    }
    summaries.push({
      id: profile.id,
      name: profile.displayName,
      isDefault: profile.isDefault,
      authentication: await getAuthStatus(profile),
      origin,
    });
  }
  return summaries.sort((a, b) =>
    Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name)
  );
}
