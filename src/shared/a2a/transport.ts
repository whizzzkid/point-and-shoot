/// <reference lib="dom" />
/**
 * Extension-owned A2A transport adapter wrapping the portable browser client strictly through
 * `src/shared/a2a/client/mod.ts`.
 *
 * Enforces exact origin allowlists, optional runtime permission checks, tenant propagation,
 * input-mode negotiation, and manual-redirect refusal.
 *
 * @module
 */

import type { BrowserShim } from "../browser.ts";
import {
  A2AClientError,
  type A2AClientLimits,
  type A2AClientTarget,
  type AgentCard,
  createA2AClientFactory,
  type Message,
  type StreamResponse,
  type Task,
} from "./client/mod.ts";
import { A2A_CLIENT_LIMITS, DEFAULT_TRANSPORT_PREFERENCE } from "./discovery.ts";
import { normalizeRemoteOrigin } from "./remote-access.ts";
import type {
  AgentInputMode,
  AgentProfile,
  AgentSendRequest,
  AgentTaskRequest,
  AgentTransport,
  AgentTransportBinding,
} from "./types.ts";

/** Dependencies for {@link createExtensionAgentTransport}. */
export interface ExtensionTransportOptions {
  /** Fetch implementation (typically wrapped by auth/policy middleware). */
  readonly fetchImpl: typeof fetch;
  /** Optional browser permission adapter verified before every outbound call. */
  readonly permissions?: BrowserShim["permissions"];
  /** Explicit remote-input and timeout budgets (defaults to {@link A2A_CLIENT_LIMITS}). */
  readonly limits?: A2AClientLimits;
  /** Preferred transport order (defaults to {@link DEFAULT_TRANSPORT_PREFERENCE}). */
  readonly preferredTransports?: readonly AgentTransportBinding[];
}

/**
 * Selects the outbound text media type advertised by an Agent Card.
 *
 * @param card - Validated public Agent Card (or subset with `defaultInputModes`).
 * @returns `"text/markdown"` when supported, otherwise `"text/plain"`.
 * @throws {Error} When the card explicitly lists input modes accepting neither Markdown nor plain text.
 */
export function negotiateInputMode(
  card: Pick<AgentCard, "defaultInputModes" | "default_input_modes">,
): AgentInputMode {
  const modes = card.defaultInputModes ?? card.default_input_modes ?? [];
  if (modes.length === 0) return "text/markdown";
  const normalized = modes.map((m) => m.toLowerCase().trim());
  if (normalized.includes("text/markdown") || normalized.includes("text/*")) {
    return "text/markdown";
  }
  if (normalized.includes("text/plain")) {
    return "text/plain";
  }
  throw new Error(
    `Agent does not accept text/markdown or text/plain input (advertised: ${modes.join(", ")})`,
  );
}

async function assertOriginPermitted(
  profile: AgentProfile,
  permissions: BrowserShim["permissions"] | undefined,
): Promise<A2AClientTarget> {
  const grant = normalizeRemoteOrigin(profile.selectedInterfaceUrl);
  if (permissions !== undefined) {
    const pattern = permissions.engine === "chrome" ? grant.chromePattern : grant.firefoxPattern;
    const allowed = await permissions.contains({ origins: [pattern] });
    if (!allowed) {
      throw new A2AClientError(`Host permission not granted for ${grant.origin}`, {
        code: "invalid-request",
        transport: profile.protocolBinding,
      });
    }
  }
  const target: {
    url: URL;
    transport: AgentTransportBinding;
    protocolVersion: "1.0";
    tenant?: string;
  } = {
    url: new URL(profile.selectedInterfaceUrl),
    transport: profile.protocolBinding,
    protocolVersion: "1.0",
  };
  if (profile.tenant !== undefined && profile.tenant.trim() !== "") {
    target.tenant = profile.tenant;
  }
  return target;
}

/**
 * Creates the extension {@link AgentTransport} adapter backed by the portable A2A v1 client.
 *
 * @param options - Fetch implementation, optional permission checker, and limits.
 * @returns Transport implementing `send`, `getTask`, and `subscribe`.
 */
export function createExtensionAgentTransport(options: ExtensionTransportOptions): AgentTransport {
  const limits = options.limits ?? A2A_CLIENT_LIMITS;
  const preferredTransports = options.preferredTransports ?? DEFAULT_TRANSPORT_PREFERENCE;

  const createBoundClient = async (profile: AgentProfile) => {
    const target = await assertOriginPermitted(profile, options.permissions);
    const allowedOrigin = normalizeRemoteOrigin(profile.selectedInterfaceUrl).origin;
    const guardedFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request && init === undefined ? input : new Request(input, init);
      const reqOrigin = normalizeRemoteOrigin(req.url).origin;
      if (reqOrigin !== allowedOrigin) {
        throw new A2AClientError("Transport refused request outside configured agent origin", {
          code: "invalid-request",
          transport: profile.protocolBinding,
        });
      }
      const response = await options.fetchImpl(new Request(req, { redirect: "manual" }));
      if (
        response.type === "opaqueredirect" ||
        (response.status >= 300 && response.status < 400 && response.status !== 304)
      ) {
        throw new A2AClientError("A2A transport refused HTTP redirect", {
          code: "invalid-response",
          status: response.status,
          transport: profile.protocolBinding,
        });
      }
      return response;
    };
    const factory = createA2AClientFactory({
      fetch: guardedFetch,
      preferredTransports,
      limits,
    });
    return factory.create(target);
  };

  return {
    async *send(request: AgentSendRequest, signal: AbortSignal): AsyncIterable<StreamResponse> {
      const client = await createBoundClient(request.profile);
      const message: {
        messageId: string;
        role: "ROLE_USER";
        parts: Array<{ text: string }>;
        contextId?: string;
      } = {
        messageId: request.messageId,
        role: "ROLE_USER",
        parts: [{ text: request.text }],
      };
      if (request.contextId !== undefined) {
        message.contextId = request.contextId;
      }

      const sendRequest = {
        message: message as Message,
        configuration: {
          acceptedOutputModes: request.outputModes.length > 0
            ? [...request.outputModes]
            : ["text/plain"],
        },
        ...(request.profile.tenant !== undefined ? { tenant: request.profile.tenant } : {}),
      };

      const reqOptions: {
        signal: AbortSignal;
        serviceParameters?: Readonly<Record<string, string>>;
      } = { signal };
      if (request.headers !== undefined) {
        reqOptions.serviceParameters = request.headers;
      }

      if (request.profile.streaming) {
        for await (const event of client.sendMessageStream(sendRequest, reqOptions)) {
          yield event;
        }
        return;
      }

      const single = await client.sendMessage(sendRequest, reqOptions);
      if (single.task !== undefined) {
        yield { task: single.task };
      } else if (single.message !== undefined) {
        yield { message: single.message };
      }
    },

    async getTask(request: AgentTaskRequest, signal: AbortSignal): Promise<Task> {
      const client = await createBoundClient(request.profile);
      const reqOptions: {
        signal: AbortSignal;
        serviceParameters?: Readonly<Record<string, string>>;
      } = { signal };
      if (request.headers !== undefined) {
        reqOptions.serviceParameters = request.headers;
      }
      return await client.getTask(
        {
          id: request.taskId,
          ...(request.profile.tenant !== undefined ? { tenant: request.profile.tenant } : {}),
        },
        reqOptions,
      );
    },

    async *subscribe(
      request: AgentTaskRequest,
      signal: AbortSignal,
    ): AsyncIterable<StreamResponse> {
      const client = await createBoundClient(request.profile);
      const reqOptions: {
        signal: AbortSignal;
        serviceParameters?: Readonly<Record<string, string>>;
      } = { signal };
      if (request.headers !== undefined) {
        reqOptions.serviceParameters = request.headers;
      }
      for await (
        const event of client.subscribeToTask(
          {
            id: request.taskId,
            ...(request.profile.tenant !== undefined ? { tenant: request.profile.tenant } : {}),
          },
          reqOptions,
        )
      ) {
        yield event;
      }
    },
  };
}
