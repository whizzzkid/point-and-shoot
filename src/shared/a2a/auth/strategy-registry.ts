/**
 * Deterministic A2A v1 agent-level security-requirement evaluator and request-contribution
 * composer.
 *
 * Never downgrades a card with declared `securityRequirements` to unauthenticated delivery and
 * never silently picks among multiple satisfiable alternatives.
 *
 * @module
 */

import type { AgentCard, SecurityRequirement, SecurityScheme } from "../client/mod.ts";
import type { AuthRequestContribution, AuthStrategy } from "../types.ts";

/** One normalized security scheme entry inside a card's requirement alternative. */
export interface EvaluatedScheme {
  readonly schemeName: string;
  readonly schemeKind: string;
  readonly scopes: readonly string[];
  readonly supported: boolean;
  readonly hasCredential: boolean;
}

/** One agent-level security requirement alternative with its stable fingerprint. */
export interface EvaluatedRequirement {
  readonly fingerprint: string;
  readonly schemes: readonly EvaluatedScheme[];
  readonly allSupported: boolean;
  readonly allHaveCredentials: boolean;
}

/** Discriminated evaluation result guiding options UI and send gating. */
export type SecurityEvaluation =
  | { readonly status: "no-auth" }
  | { readonly status: "ready"; readonly requirement: EvaluatedRequirement }
  | {
    readonly status: "needs-selection";
    readonly alternatives: readonly EvaluatedRequirement[];
  }
  | {
    readonly status: "needs-credentials";
    readonly requirement: EvaluatedRequirement;
    readonly missingSchemes: readonly string[];
  }
  | {
    readonly status: "unsupported";
    readonly schemes: readonly { readonly schemeName: string; readonly schemeKind: string }[];
  };

/** Merged request contributions ready for the fetch layer. */
export interface ComposedAuthContributions {
  readonly headers: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  readonly credentials?: "include";
  readonly browserManaged?: "mtls";
}

function classifySchemeKind(scheme: SecurityScheme | undefined): string {
  if (scheme === undefined) return "missing";
  if (scheme.httpAuthSecurityScheme ?? scheme.http_auth_security_scheme) return "http";
  if (scheme.apiKeySecurityScheme ?? scheme.api_key_security_scheme) return "apiKey";
  if (scheme.oauth2SecurityScheme ?? scheme.oauth2_security_scheme) return "oauth2";
  if (scheme.openIdConnectSecurityScheme ?? scheme.open_id_connect_security_scheme) {
    return "openIdConnect";
  }
  if (scheme.mtlsSecurityScheme ?? scheme.mtls_security_scheme) return "mtls";
  return "unknown";
}

function readRequirementSchemes(req: SecurityRequirement): Record<string, readonly string[]> {
  const result: Record<string, readonly string[]> = {};
  const map = req.schemes;
  if (map === undefined) return result;
  for (const [name, entry] of Object.entries(map)) {
    const list = entry?.list;
    result[name] = Array.isArray(list) ? [...list].sort() : [];
  }
  return result;
}

/**
 * Computes a stable, order-independent fingerprint for one agent-level security requirement.
 *
 * @param req - Security requirement object from an Agent Card.
 * @returns Deterministic canonical JSON fingerprint string.
 */
export function computeRequirementFingerprint(req: SecurityRequirement): string {
  const map = readRequirementSchemes(req);
  const sorted = Object.keys(map).sort().map((name) => [name, map[name] ?? []]);
  return JSON.stringify(sorted);
}

/**
 * Evaluates agent-level `securityRequirements` from an Agent Card against registered strategies
 * and session credential availability.
 *
 * @param card - Validated public Agent Card.
 * @param strategies - Registered authentication strategies.
 * @param hasCredential - Predicate reporting whether a credential exists for `schemeName`.
 * @param selectedFingerprint - Previously persisted user choice, if any.
 * @returns Discriminated evaluation result.
 */
export function evaluateSecurityRequirements(
  card: AgentCard,
  strategies: readonly AuthStrategy[],
  hasCredential: (schemeName: string) => boolean,
  selectedFingerprint?: string,
): SecurityEvaluation {
  const requirements = card.securityRequirements ?? [];
  if (requirements.length === 0) {
    return { status: "no-auth" };
  }
  const schemesMap = card.securitySchemes ?? {};

  const evaluated: EvaluatedRequirement[] = requirements.map((req) => {
    const reqSchemes = readRequirementSchemes(req);
    const entries: EvaluatedScheme[] = Object.keys(reqSchemes).sort().map((schemeName) => {
      const def = schemesMap[schemeName];
      const supported = def !== undefined && strategies.some((s) => s.supports(def));
      return {
        schemeName,
        schemeKind: classifySchemeKind(def),
        scopes: reqSchemes[schemeName] ?? [],
        supported,
        hasCredential: supported && hasCredential(schemeName),
      };
    });
    return {
      fingerprint: computeRequirementFingerprint(req),
      schemes: entries,
      allSupported: entries.every((e) => e.supported),
      allHaveCredentials: entries.every((e) => e.hasCredential),
    };
  });

  if (selectedFingerprint !== undefined) {
    const chosen = evaluated.find((r) => r.fingerprint === selectedFingerprint);
    if (chosen === undefined) {
      return {
        status: "unsupported",
        schemes: [{ schemeName: selectedFingerprint, schemeKind: "stale-selection" }],
      };
    }
    if (!chosen.allSupported) {
      return {
        status: "unsupported",
        schemes: chosen.schemes.filter((s) => !s.supported).map((s) => ({
          schemeName: s.schemeName,
          schemeKind: s.schemeKind,
        })),
      };
    }
    if (!chosen.allHaveCredentials) {
      return {
        status: "needs-credentials",
        requirement: chosen,
        missingSchemes: chosen.schemes.filter((s) => !s.hasCredential).map((s) => s.schemeName),
      };
    }
    return { status: "ready", requirement: chosen };
  }

  const ready = evaluated.filter((r) => r.allSupported && r.allHaveCredentials);
  if (ready.length === 1 && ready[0] !== undefined) {
    return { status: "ready", requirement: ready[0] };
  }
  if (ready.length > 1) {
    return { status: "needs-selection", alternatives: ready };
  }

  const supported = evaluated.filter((r) => r.allSupported);
  if (supported.length === 1 && supported[0] !== undefined) {
    return {
      status: "needs-credentials",
      requirement: supported[0],
      missingSchemes: supported[0].schemes.filter((s) => !s.hasCredential).map((s) => s.schemeName),
    };
  }
  if (supported.length > 1) {
    return { status: "needs-selection", alternatives: supported };
  }

  const unsupported = new Map<string, string>();
  for (const req of evaluated) {
    for (const scheme of req.schemes) {
      if (!scheme.supported) unsupported.set(scheme.schemeName, scheme.schemeKind);
    }
  }
  return {
    status: "unsupported",
    schemes: Array.from(unsupported.entries()).map(([schemeName, schemeKind]) => ({
      schemeName,
      schemeKind,
    })),
  };
}

/**
 * Merges contributions from every scheme in a selected security requirement, failing closed on
 * duplicate/conflicting headers (case-insensitive), query keys, or incompatible modes.
 *
 * @param contributions - Ordered list of contributions from active strategies.
 * @returns Merged request contributions.
 * @throws {Error} When two contributions collide on a header or query parameter.
 */
export function composeAuthContributions(
  contributions: readonly AuthRequestContribution[],
): ComposedAuthContributions {
  const headers: Record<string, string> = {};
  const seenHeaders = new Set<string>();
  const query: Record<string, string> = {};
  const seenQuery = new Set<string>();
  let credentials: "include" | undefined;
  let browserManaged: "mtls" | undefined;

  for (const contribution of contributions) {
    switch (contribution.kind) {
      case "headers": {
        for (const [name, value] of Object.entries(contribution.values)) {
          const normalized = name.toLowerCase();
          if (seenHeaders.has(normalized)) {
            throw new Error(`Conflicting authentication header: ${name}`);
          }
          seenHeaders.add(normalized);
          headers[name] = value;
        }
        break;
      }
      case "query": {
        for (const [name, value] of Object.entries(contribution.values)) {
          if (seenQuery.has(name)) {
            throw new Error(`Conflicting authentication query parameter: ${name}`);
          }
          seenQuery.add(name);
          query[name] = value;
        }
        break;
      }
      case "credentials": {
        credentials = contribution.value;
        break;
      }
      case "browser-managed": {
        browserManaged = contribution.mechanism;
        break;
      }
    }
  }

  const composed: {
    headers: Record<string, string>;
    query: Record<string, string>;
    credentials?: "include";
    browserManaged?: "mtls";
  } = { headers, query };
  if (credentials !== undefined) composed.credentials = credentials;
  if (browserManaged !== undefined) composed.browserManaged = browserManaged;
  return composed;
}
