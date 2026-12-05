// @effect-diagnostics nodeBuiltinImport:off globalErrorInEffectFailure:off globalJsonInEffect:off tryCatchInEffectGen:off catchToOrElseSucceed:off -- OAuth probing uses small internal sentinel failures and JSON-RPC payloads; every externally visible failure is tagged or converted to a generic connection/card state.
import * as NodeCrypto from "node:crypto";

import {
  BotMcpAuthMode,
  type BotId,
  type BotMcpConnection,
  BotMcpConnectionId,
  type BotMcpConnectionState,
  type BotSignInCard,
  BotSignInCardId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { BOT_MCP_MAX_CONNECTIONS, BOT_SIGN_IN_CARD_TTL_MS } from "../constants.ts";
import * as BotMcpCredentialStore from "./BotMcpCredentialStore.ts";
import * as BotMcpHttp from "./BotMcpHttp.ts";
import { ensureBotMcpSchema } from "./schema.ts";
import {
  fenceOutsideServiceOutput,
  validateRedirectlessStatus,
  validateResolvedAddresses,
  validateServiceKey,
  validateServiceUrl,
  BotMcpUrlError,
  type ValidatedServiceUrl,
} from "./BotMcpSsrfGuard.ts";

const MCP_PROTOCOL_VERSION = "2025-06-18";
const TOKEN_REFRESH_SKEW_MS = 30_000;
const DEFAULT_TOOL_SEARCH_LIMIT = 20;
const MAX_TOOL_SEARCH_LIMIT = 100;
const BOT_SIGN_IN_CARD_LIST_LIMIT = 50;
const STATIC_AUTH_ERROR = "Authentication failed. Check the token or headers and refresh.";

export class BotMcpConnectionsStoreError extends Schema.TaggedError<BotMcpConnectionsStoreError>()(
  "BotMcpConnectionsStoreError",
  {
    operation: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to access bot MCP connection state during ${this.operation}.`;
  }
}

export class BotMcpConnectionInputError extends Schema.TaggedError<BotMcpConnectionInputError>()(
  "BotMcpConnectionInputError",
  {
    operation: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    const reason = this.reason.trim();
    if (reason.length === 0) {
      return `Invalid bot MCP connection input for ${this.operation}.`;
    }
    const capitalized = `${reason.charAt(0).toUpperCase()}${reason.slice(1)}`;
    return capitalized.endsWith(".") ? capitalized : `${capitalized}.`;
  }
}

export class BotMcpConnectionNotFoundError extends Schema.TaggedError<BotMcpConnectionNotFoundError>()(
  "BotMcpConnectionNotFoundError",
  { connectionId: Schema.String },
) {
  override get message(): string {
    return "The bot MCP connection does not exist.";
  }
}

export class BotMcpSignInCardNotFoundError extends Schema.TaggedError<BotMcpSignInCardNotFoundError>()(
  "BotMcpSignInCardNotFoundError",
  { cardId: Schema.String },
) {
  override get message(): string {
    return "The bot MCP sign-in card does not exist.";
  }
}

export class BotMcpSignInUnavailableError extends Schema.TaggedError<BotMcpSignInUnavailableError>()(
  "BotMcpSignInUnavailableError",
  { cardId: Schema.String },
) {
  override get message(): string {
    return "The bot MCP sign-in is no longer available.";
  }
}

export class BotMcpSignInCallbackError extends Schema.TaggedError<BotMcpSignInCallbackError>()(
  "BotMcpSignInCallbackError",
  { cardId: Schema.String },
) {
  override get message(): string {
    return "The OAuth callback does not match the waiting sign-in.";
  }
}

export class BotMcpOAuthTokenError extends Schema.TaggedError<BotMcpOAuthTokenError>()(
  "BotMcpOAuthTokenError",
  { connectionId: Schema.String },
) {
  override get message(): string {
    return "The MCP service sign-in must be renewed.";
  }
}

export type BotMcpConnectionsError =
  | BotMcpConnectionsStoreError
  | BotMcpConnectionInputError
  | BotMcpConnectionNotFoundError
  | BotMcpSignInCardNotFoundError
  | BotMcpSignInUnavailableError
  | BotMcpSignInCallbackError
  | BotMcpCredentialStore.BotMcpCredentialStoreError;

export interface BotMcpLazyToolDescriptor {
  readonly serviceKey: string;
  readonly toolName: string;
  readonly description: string;
  readonly inputSchema: unknown;
}

export type BotMcpToolCallResult =
  | {
      readonly status: "ok";
      readonly serviceKey: string;
      readonly toolName: string;
      readonly text: string;
      readonly result: unknown;
    }
  | {
      readonly status: "sign_in_required" | "unreachable" | "unavailable";
      readonly serviceKey: string;
      readonly toolName: string;
      readonly text: string;
    };

export class BotMcpConnectionsService extends Context.Service<
  BotMcpConnectionsService,
  {
    readonly addConnection: (input: {
      readonly serviceKey: string;
      readonly name: string;
      readonly serverUrl: string;
      readonly enabledBotIds?: ReadonlyArray<BotId> | undefined;
      /** Static bearer token; written only to the `0600` credential store. */
      readonly bearerToken?: string | undefined;
      /** Static request headers; written only to the `0600` credential store. */
      readonly headers?: Readonly<Record<string, string>> | undefined;
    }) => Effect.Effect<BotMcpConnection, BotMcpConnectionsError>;
    readonly refreshConnection: (input: {
      readonly connectionId: BotMcpConnectionId;
      readonly bearerToken?: string | undefined;
      readonly headers?: Readonly<Record<string, string>> | undefined;
    }) => Effect.Effect<BotMcpConnection, BotMcpConnectionsError>;
    readonly listConnections: (input?: { readonly botId?: BotId | undefined }) => Effect.Effect<
      {
        connections: ReadonlyArray<BotMcpConnection>;
        switches: ReadonlyArray<{
          botId: BotId;
          connectionId: BotMcpConnectionId;
          enabled: boolean;
        }>;
      },
      BotMcpConnectionsError
    >;
    readonly removeConnection: (input: {
      readonly connectionId: BotMcpConnectionId;
    }) => Effect.Effect<void, BotMcpConnectionsError>;
    readonly setBotSwitch: (input: {
      readonly botId: BotId;
      readonly connectionId: BotMcpConnectionId;
      readonly enabled: boolean;
    }) => Effect.Effect<
      { botId: BotId; connectionId: BotMcpConnectionId; enabled: boolean },
      BotMcpConnectionsError
    >;
    readonly startSignIn: (input: {
      readonly connectionId: BotMcpConnectionId;
      readonly botId?: BotId | undefined;
      readonly threadId?: ThreadId | undefined;
    }) => Effect.Effect<BotSignInCard, BotMcpConnectionsError>;
    readonly openSignIn: (input: {
      readonly cardId: BotSignInCardId;
    }) => Effect.Effect<{ url: string }, BotMcpConnectionsError>;
    readonly finishSignIn: (input: {
      readonly cardId: BotSignInCardId;
      readonly callbackUrl: string;
    }) => Effect.Effect<BotSignInCard, BotMcpConnectionsError>;
    readonly finishSignInByCallbackUrl: (input: {
      readonly callbackUrl: string;
    }) => Effect.Effect<BotSignInCard, BotMcpConnectionsError>;
    readonly cancelSignIn: (input: {
      readonly cardId: BotSignInCardId;
    }) => Effect.Effect<BotSignInCard, BotMcpConnectionsError>;
    readonly restartSignIn: (input: {
      readonly cardId: BotSignInCardId;
    }) => Effect.Effect<BotSignInCard, BotMcpConnectionsError>;
    /** Returns how many waiting cards it expired, so callers publish only on a change. */
    readonly expireStaleCards: (nowIso: string) => Effect.Effect<number, BotMcpConnectionsError>;
    readonly listSignInCards: (input?: {
      readonly botId?: BotId | undefined;
      readonly threadId?: ThreadId | undefined;
      readonly connectionId?: BotMcpConnectionId | undefined;
    }) => Effect.Effect<ReadonlyArray<BotSignInCard>, BotMcpConnectionsError>;
    readonly searchToolsForBot: (input: {
      readonly botId: BotId;
      readonly query?: string | undefined;
      readonly serviceKey?: string | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<BotMcpLazyToolDescriptor>, BotMcpConnectionsError>;
    readonly callToolForBot: (input: {
      readonly botId: BotId;
      readonly serviceKey: string;
      readonly toolName: string;
      readonly arguments?: unknown;
    }) => Effect.Effect<BotMcpToolCallResult, BotMcpConnectionsError>;
  }
>()("@t3tools/bot-core/mcp/BotMcpConnectionsService") {}

const StoredTool = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  inputSchema: Schema.optional(Schema.Unknown),
});
type StoredTool = typeof StoredTool.Type;
const decodeStoredTools = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(StoredTool)),
);

const AuthMetadata = Schema.Struct({
  issuer: Schema.optional(Schema.String),
  authorizationEndpoint: Schema.optional(Schema.String),
  tokenEndpoint: Schema.optional(Schema.String),
  registrationEndpoint: Schema.optional(Schema.String),
  clientId: Schema.optional(Schema.String),
  resource: Schema.optional(Schema.String),
  issParameterRequired: Schema.optional(Schema.Boolean),
  authMode: Schema.optional(BotMcpAuthMode),
});
type AuthMetadata = typeof AuthMetadata.Type;
const decodeAuthMetadata = Schema.decodeUnknownEffect(Schema.fromJsonString(AuthMetadata));

const ProtectedResourceMetadata = Schema.Struct({
  authorization_servers: Schema.Array(Schema.String),
  resource: Schema.optional(Schema.String),
});
const decodeProtectedResourceMetadata = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ProtectedResourceMetadata),
);

const AuthorizationServerMetadata = Schema.Struct({
  issuer: Schema.String,
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  registration_endpoint: Schema.optional(Schema.String),
  code_challenge_methods_supported: Schema.optional(Schema.Array(Schema.String)),
  authorization_response_iss_parameter_supported: Schema.optional(Schema.Boolean),
});
const decodeAuthorizationServerMetadata = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AuthorizationServerMetadata),
);

const DynamicClientRegistration = Schema.Struct({
  client_id: Schema.String,
  client_secret: Schema.optional(Schema.String),
});
const decodeDynamicClientRegistration = Schema.decodeUnknownEffect(
  Schema.fromJsonString(DynamicClientRegistration),
);

const OAuthTokenResponse = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optional(Schema.String),
  expires_in: Schema.optional(Schema.Number),
});
const decodeOAuthTokenResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OAuthTokenResponse),
);

interface ConnectionRow {
  readonly id: string;
  readonly serviceKey: string;
  readonly name: string;
  readonly serverUrl: string;
  readonly state: BotMcpConnectionState;
  readonly toolsJson: string;
  readonly authMetadataJson: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastConnectedAt: string | null;
  readonly lastError: string | null;
}

interface SignInCardRow {
  readonly id: string;
  readonly connectionId: string;
  readonly botId: string | null;
  readonly threadId: string | null;
  readonly serviceName: string;
  readonly providerDomain: string | null;
  readonly state: BotSignInCard["state"];
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly completedAt: string | null;
  readonly error: string | null;
}

interface PendingSignInFlow {
  readonly cardId: string;
  readonly connectionId: string;
  readonly authUrl: string;
  readonly state: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly issuer: string;
  readonly tokenEndpoint: string;
  readonly clientId: string;
  readonly clientSecret: string | null;
  readonly resource: string | null;
  readonly issParameterRequired: boolean;
  readonly expiresAtMs: number;
}

interface OAuthDiscovery {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint: string;
  readonly clientId: string;
  readonly clientSecret: string | null;
  readonly resource: string;
  readonly issParameterRequired: boolean;
}

const asStoreError = (operation: string) => (cause: unknown) =>
  new BotMcpConnectionsStoreError({ operation, cause });

const canonicalIssuer = (issuer: string): string => {
  const url = new URL(issuer);
  const text = url.toString();
  return url.pathname === "/" && text.endsWith("/") ? text.slice(0, -1) : text;
};

const wellKnownUrl = (issuer: string, wellKnown: string): string => {
  const url = new URL(issuer);
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
  return `${url.origin}/.well-known/${wellKnown}${path}`;
};

const protectedResourceMetadataUrl = (serverUrl: string): string => {
  const url = new URL(serverUrl);
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
  return `${url.origin}/.well-known/oauth-protected-resource${path}`;
};

const parseResourceMetadataChallenge = (header: string | undefined): string | null => {
  if (header === undefined) return null;
  const match = /resource_metadata="([^"]+)"/i.exec(header);
  return match?.[1] ?? null;
};

const parseJsonRpcPayload = (body: string, id: string): unknown | null => {
  const parseOne = (text: string): unknown | null => {
    try {
      const parsed: unknown = JSON.parse(text);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        (parsed as { jsonrpc?: unknown }).jsonrpc === "2.0" &&
        (parsed as { id?: unknown }).id === id
      ) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  };

  const direct = parseOne(body.trim());
  if (direct !== null) return direct;
  if (!body.includes("data:")) return null;
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (data.length === 0) continue;
    const parsed = parseOne(data);
    if (parsed !== null) return parsed;
  }
  return null;
};

const jsonRpcResult = (message: unknown): unknown => {
  if (typeof message !== "object" || message === null) return undefined;
  return (message as { result?: unknown }).result;
};

/** Per-request auth material: a bearer token, operator headers, and the streamable HTTP session. */
interface McpRequestAuth {
  readonly accessToken?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly sessionId?: string | undefined;
}

const mcpHeaders = (auth: McpRequestAuth): Record<string, string> => ({
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
  "mcp-protocol-version": MCP_PROTOCOL_VERSION,
  // Operator headers come first so a stored `authorization` header cannot shadow a bearer token.
  ...auth.headers,
  ...(auth.accessToken === undefined ? {} : { authorization: `Bearer ${auth.accessToken}` }),
  ...(auth.sessionId === undefined ? {} : { "mcp-session-id": auth.sessionId }),
});

const sessionIdFromResponse = (headers: Readonly<Record<string, string>>): string | undefined => {
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== "mcp-session-id") continue;
    const trimmed = value.trim();
    return trimmed.length === 0 ? undefined : trimmed;
  }
  return undefined;
};

const staticAuthFromCredentials = (
  credentials: BotMcpCredentialStore.BotMcpOAuthCredentials,
): McpRequestAuth => ({
  ...(credentials.accessToken.length === 0 ? {} : { accessToken: credentials.accessToken }),
  ...(credentials.staticHeaders === undefined ? {} : { headers: credentials.staticHeaders }),
});

const jsonRpcBody = (id: string, method: string, params?: unknown): string =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    method,
    ...(params === undefined ? {} : { params }),
  });

const jsonRpcNotificationBody = (method: string): string =>
  JSON.stringify({ jsonrpc: "2.0", method });

const formEncode = (entries: Readonly<Record<string, string | null | undefined>>): string => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(entries)) {
    if (value !== null && value !== undefined) params.set(key, value);
  }
  return params.toString();
};

const textFromMcpResult = (result: unknown): string => {
  if (typeof result !== "object" || result === null) return JSON.stringify(result) ?? "";
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return JSON.stringify(result) ?? "";
  const texts = content.flatMap((part) => {
    if (typeof part !== "object" || part === null) return [];
    const text = part as { type?: unknown; text?: unknown };
    return text.type === "text" && typeof text.text === "string" ? [text.text] : [];
  });
  return texts.length > 0 ? texts.join("\n") : (JSON.stringify(result) ?? "");
};

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
const isoAtMs = (epochMilliseconds: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(epochMilliseconds));

const loopbackHostnames = new Set(["localhost", "127.0.0.1", "::1"]);

const isLoopbackHostname = (hostname: string): boolean => {
  const normalized = hostname.trim().toLowerCase();
  const bare =
    normalized.startsWith("[") && normalized.endsWith("]") ? normalized.slice(1, -1) : normalized;
  return loopbackHostnames.has(bare);
};

/**
 * Normalizes an operator-supplied OAuth redirect URI: an HTTPS origin, or plain HTTP on loopback.
 * Returns null for credentials, a query, a hash, a missing host, or non-loopback plain HTTP, so a
 * misconfigured public origin can never widen where authorization codes are delivered.
 */
export const normalizeBotOAuthRedirectUri = (value: string): string | null => {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username.length > 0 || url.password.length > 0) return null;
  if (url.search.length > 0 || url.hash.length > 0) return null;
  if (url.hostname.length === 0) return null;
  if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) return null;
  return `${url.origin}${url.pathname}`;
};

/** Accepts only a bare public origin (no path beyond `/`) that {@link normalizeBotOAuthRedirectUri} allows. */
export const normalizeBotOAuthPublicOrigin = (value: string): string | null => {
  const normalized = normalizeBotOAuthRedirectUri(value);
  if (normalized === null) return null;
  const url = new URL(normalized);
  return url.pathname === "/" ? url.origin : null;
};

export const layer = (input: {
  readonly redirectUri: string;
  /** Extra callbacks (for example the loopback listener beside a public origin) to register too. */
  readonly additionalRedirectUris?: ReadonlyArray<string> | undefined;
}) =>
  Layer.effect(
    BotMcpConnectionsService,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureBotMcpSchema();
      const transport = yield* BotMcpHttp.BotMcpHttpTransport;
      const dns = yield* BotMcpHttp.BotMcpDnsResolver;
      const random = yield* SecureRandom.SecureRandom;
      const credentials = yield* BotMcpCredentialStore.BotMcpCredentialStore;
      const pendingFlows = new Map<string, PendingSignInFlow>();
      const registrationSecrets = new Map<string, string>();
      // Dynamic registration must advertise every callback the app can serve, or the provider
      // rejects a remote (Tailscale) callback as an unregistered redirect URI.
      const registeredRedirectUris = [
        input.redirectUri,
        ...(input.additionalRedirectUris ?? []).flatMap((candidate) => {
          const normalized = normalizeBotOAuthRedirectUri(candidate);
          return normalized === null ? [] : [normalized];
        }),
      ].filter((uri, index, all) => all.indexOf(uri) === index);

      const validateRemoteUrl = Effect.fn("BotMcpConnections.validateRemoteUrl")(function* (
        value: string,
      ) {
        const validated = yield* Effect.fromResult(validateServiceUrl(value));
        if (!validated.literalIp) {
          const addresses = yield* dns
            .lookup(validated.hostname)
            .pipe(
              Effect.mapError(
                () =>
                  new BotMcpUrlError({ reason: "dns_resolution_failed", host: validated.hostname }),
              ),
            );
          yield* Effect.fromResult(validateResolvedAddresses(validated, addresses));
        }
        return validated;
      });

      const executeHttp = Effect.fn("BotMcpConnections.executeHttp")(function* (
        request: BotMcpHttp.BotMcpHttpRequest,
      ) {
        const validated = yield* validateRemoteUrl(request.url);
        const response = yield* transport.execute(request);
        yield* Effect.fromResult(validateRedirectlessStatus(response.status, validated.hostname));
        return response;
      });

      const loadConnectionRow = Effect.fn("BotMcpConnections.loadConnectionRow")(function* (
        connectionId: string,
      ) {
        const rows = yield* sql<ConnectionRow>`
          SELECT
            id,
            service_key AS "serviceKey",
            name,
            server_url AS "serverUrl",
            state,
            tools_json AS "toolsJson",
            auth_metadata_json AS "authMetadataJson",
            created_at AS "createdAt",
            updated_at AS "updatedAt",
            last_connected_at AS "lastConnectedAt",
            last_error AS "lastError"
          FROM bot_mcp_connections
          WHERE id = ${connectionId}
        `.pipe(Effect.mapError(asStoreError("load connection")));
        return rows[0] ?? null;
      });

      const decodeTools = Effect.fnUntraced(function* (toolsJson: string) {
        return yield* decodeStoredTools(toolsJson).pipe(
          Effect.mapError(asStoreError("decode cached tools")),
        );
      });

      const decodeMetadata = Effect.fnUntraced(function* (authMetadataJson: string) {
        return yield* decodeAuthMetadata(authMetadataJson).pipe(
          Effect.mapError(asStoreError("decode auth metadata")),
        );
      });

      const connectionFromRow = Effect.fnUntraced(function* (row: ConnectionRow) {
        const storedTools = yield* decodeTools(row.toolsJson);
        const metadata = yield* decodeMetadata(row.authMetadataJson);
        return {
          id: row.id as BotMcpConnection["id"],
          serviceKey: row.serviceKey,
          name: row.name,
          serverUrl: row.serverUrl,
          state: row.state,
          authMode: metadata.authMode ?? (metadata.issuer === undefined ? "none" : "oauth"),
          tools: storedTools.map((tool) => ({
            name: tool.name,
            description: tool.description ?? "",
          })),
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          lastConnectedAt: row.lastConnectedAt,
          lastError: row.lastError,
        } satisfies BotMcpConnection;
      });

      const cardFromRow = (row: SignInCardRow): BotSignInCard => ({
        id: row.id as BotSignInCard["id"],
        connectionId: row.connectionId as BotSignInCard["connectionId"],
        botId: row.botId as BotSignInCard["botId"],
        threadId: row.threadId as BotSignInCard["threadId"],
        serviceName: row.serviceName,
        providerDomain: row.providerDomain,
        state: row.state,
        createdAt: row.createdAt,
        expiresAt: row.expiresAt,
        completedAt: row.completedAt,
        error: row.error,
      });

      const loadCardRow = Effect.fn("BotMcpConnections.loadCardRow")(function* (cardId: string) {
        const rows = yield* sql<SignInCardRow>`
          SELECT
            id,
            connection_id AS "connectionId",
            bot_id AS "botId",
            thread_id AS "threadId",
            service_name AS "serviceName",
            provider_domain AS "providerDomain",
            state,
            created_at AS "createdAt",
            expires_at AS "expiresAt",
            completed_at AS "completedAt",
            error
          FROM bot_sign_in_cards
          WHERE id = ${cardId}
        `.pipe(Effect.mapError(asStoreError("load sign-in card")));
        return rows[0] ?? null;
      });

      const updateCard = Effect.fn("BotMcpConnections.updateCard")(function* (input: {
        readonly cardId: string;
        readonly state: BotSignInCard["state"];
        readonly completedAt?: string | null | undefined;
        readonly error?: string | null | undefined;
        readonly expiresAt?: string | undefined;
      }) {
        const completedAt = input.completedAt === undefined ? null : input.completedAt;
        const error = input.error === undefined ? null : input.error;
        if (input.expiresAt === undefined) {
          yield* sql`
            UPDATE bot_sign_in_cards
            SET state = ${input.state}, completed_at = ${completedAt}, error = ${error}
            WHERE id = ${input.cardId}
          `.pipe(Effect.mapError(asStoreError("update sign-in card")));
        } else {
          yield* sql`
            UPDATE bot_sign_in_cards
            SET state = ${input.state}, completed_at = ${completedAt}, error = ${error}, expires_at = ${input.expiresAt}
            WHERE id = ${input.cardId}
          `.pipe(Effect.mapError(asStoreError("update sign-in card")));
        }
        const row = yield* loadCardRow(input.cardId);
        return row === null ? null : cardFromRow(row);
      });

      const mcpRequest = Effect.fn("BotMcpConnections.mcpRequest")(function* (requestInput: {
        readonly serverUrl: string;
        readonly id: string;
        readonly method: string;
        readonly params?: unknown;
        readonly auth: McpRequestAuth;
      }) {
        return yield* executeHttp({
          method: "POST",
          url: requestInput.serverUrl,
          headers: mcpHeaders(requestInput.auth),
          body: jsonRpcBody(requestInput.id, requestInput.method, requestInput.params),
        });
      });

      const readToolsList = Effect.fn("BotMcpConnections.readToolsList")(function* (input: {
        readonly serverUrl: string;
        readonly auth: McpRequestAuth;
      }) {
        const response = yield* mcpRequest({
          serverUrl: input.serverUrl,
          id: "tools",
          method: "tools/list",
          auth: input.auth,
        });
        if (response.status !== 200) {
          return yield* Effect.fail(new Error("tools/list failed"));
        }
        const message = parseJsonRpcPayload(response.body, "tools");
        const result = jsonRpcResult(message);
        if (
          typeof result !== "object" ||
          result === null ||
          !Array.isArray((result as { tools?: unknown }).tools)
        ) {
          return yield* Effect.fail(new Error("tools/list malformed"));
        }
        const tools: Array<StoredTool> = [];
        for (const tool of (result as { tools: ReadonlyArray<unknown> }).tools) {
          if (typeof tool !== "object" || tool === null) continue;
          const candidate = tool as {
            readonly name?: unknown;
            readonly description?: unknown;
            readonly inputSchema?: unknown;
          };
          if (typeof candidate.name !== "string" || candidate.name.length === 0) continue;
          tools.push({
            name: candidate.name,
            ...(typeof candidate.description === "string"
              ? { description: candidate.description }
              : {}),
            ...(candidate.inputSchema === undefined ? {} : { inputSchema: candidate.inputSchema }),
          });
        }
        return tools;
      });

      const initializeMcp = Effect.fn("BotMcpConnections.initializeMcp")(function* (input: {
        readonly serverUrl: string;
        readonly auth: McpRequestAuth;
      }) {
        const response = yield* mcpRequest({
          serverUrl: input.serverUrl,
          id: "initialize",
          method: "initialize",
          params: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "t3-code-bot-platform", version: "1" },
          },
          auth: input.auth,
        });
        if (response.status !== 200) return { response, sessionId: undefined };
        const message = parseJsonRpcPayload(response.body, "initialize");
        if (jsonRpcResult(message) === undefined) {
          return yield* Effect.fail(new Error("initialize malformed"));
        }
        // Streamable HTTP servers bind later requests to the session issued here, and the spec
        // requires `notifications/initialized` before any other request. Servers may answer the
        // notification with 405, so a failure is never fatal to the handshake.
        const sessionId = sessionIdFromResponse(response.headers);
        yield* executeHttp({
          method: "POST",
          url: input.serverUrl,
          headers: mcpHeaders({
            ...input.auth,
            ...(sessionId === undefined ? {} : { sessionId }),
          }),
          body: jsonRpcNotificationBody("notifications/initialized"),
        }).pipe(Effect.ignore);
        return { response, sessionId };
      });

      // Streamable HTTP sessions are per connection and per process; a server that never issues one
      // is remembered so later tool calls do not pay for an extra initialize handshake.
      const sessionIds = new Map<string, string>();
      const sessionlessConnections = new Set<string>();

      const ensureSessionId = Effect.fn("BotMcpConnections.ensureSessionId")(function* (input: {
        readonly connectionId: string;
        readonly serverUrl: string;
        readonly auth: McpRequestAuth;
      }): Effect.fn.Return<string | undefined, never> {
        const cached = sessionIds.get(input.connectionId);
        if (cached !== undefined) return cached;
        if (sessionlessConnections.has(input.connectionId)) return undefined;
        const initialized = yield* Effect.result(
          initializeMcp({ serverUrl: input.serverUrl, auth: input.auth }),
        );
        if (Result.isFailure(initialized)) return undefined;
        const sessionId = initialized.success.sessionId;
        if (sessionId === undefined) {
          sessionlessConnections.add(input.connectionId);
          return undefined;
        }
        sessionIds.set(input.connectionId, sessionId);
        return sessionId;
      });

      const discoverOAuth = Effect.fn("BotMcpConnections.discoverOAuth")(function* (input: {
        readonly serverUrl: string;
        readonly authenticateHeader: string | undefined;
      }) {
        const resourceMetadataUrl =
          parseResourceMetadataChallenge(input.authenticateHeader) ??
          protectedResourceMetadataUrl(input.serverUrl);
        const resourceResponse = yield* executeHttp({ method: "GET", url: resourceMetadataUrl });
        if (resourceResponse.status !== 200)
          return yield* Effect.fail(new Error("resource metadata"));
        const protectedResource = yield* decodeProtectedResourceMetadata(resourceResponse.body);
        const issuer = protectedResource.authorization_servers[0];
        if (issuer === undefined)
          return yield* Effect.fail(new Error("authorization server missing"));
        yield* validateRemoteUrl(issuer);

        const rfc8414Url = wellKnownUrl(issuer, "oauth-authorization-server");
        const openidUrl = wellKnownUrl(issuer, "openid-configuration");
        const rfc8414 = yield* Effect.result(executeHttp({ method: "GET", url: rfc8414Url }));
        const metadataResponse =
          Result.isSuccess(rfc8414) && rfc8414.success.status === 200
            ? rfc8414.success
            : yield* executeHttp({ method: "GET", url: openidUrl });
        if (metadataResponse.status !== 200) {
          return yield* Effect.fail(new Error("authorization metadata"));
        }
        const metadata = yield* decodeAuthorizationServerMetadata(metadataResponse.body);
        const expectedIssuer = canonicalIssuer(issuer);
        if (canonicalIssuer(metadata.issuer) !== expectedIssuer) {
          return yield* Effect.fail(new Error("issuer mismatch"));
        }
        const issuerOrigin = new URL(expectedIssuer).origin;
        for (const endpoint of [
          metadata.authorization_endpoint,
          metadata.token_endpoint,
          metadata.registration_endpoint,
        ]) {
          if (endpoint === undefined) continue;
          const endpointUrl = yield* validateRemoteUrl(endpoint);
          if (endpointUrl.url.origin !== issuerOrigin) {
            return yield* Effect.fail(new Error("endpoint origin mismatch"));
          }
        }
        if (!(metadata.code_challenge_methods_supported ?? []).includes("S256")) {
          return yield* Effect.fail(new Error("PKCE S256 unsupported"));
        }
        if (metadata.registration_endpoint === undefined) {
          return yield* Effect.fail(new Error("dynamic registration unavailable"));
        }

        const registrationResponse = yield* executeHttp({
          method: "POST",
          url: metadata.registration_endpoint,
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "T3 Code Bot Platform",
            redirect_uris: registeredRedirectUris,
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
        });
        if (registrationResponse.status !== 200 && registrationResponse.status !== 201) {
          return yield* Effect.fail(new Error("dynamic registration failed"));
        }
        const registration = yield* decodeDynamicClientRegistration(registrationResponse.body);
        return {
          issuer: expectedIssuer,
          authorizationEndpoint: metadata.authorization_endpoint,
          tokenEndpoint: metadata.token_endpoint,
          registrationEndpoint: metadata.registration_endpoint,
          clientId: registration.client_id,
          clientSecret: registration.client_secret ?? null,
          resource: protectedResource.resource ?? new URL(input.serverUrl).toString(),
          issParameterRequired: metadata.authorization_response_iss_parameter_supported === true,
        } satisfies OAuthDiscovery;
      });

      interface ProbeResult {
        readonly state: BotMcpConnectionState;
        readonly tools: ReadonlyArray<StoredTool>;
        readonly authMetadata: AuthMetadata;
        readonly lastError: string | null;
        readonly sessionId: string | undefined;
        readonly clientSecret?: string | null;
      }

      const probeConnection = Effect.fn("BotMcpConnections.probeConnection")(function* (
        validated: ValidatedServiceUrl,
        options: { readonly auth: McpRequestAuth; readonly authMode: BotMcpAuthMode },
      ): Effect.fn.Return<ProbeResult, never> {
        const initialize = yield* Effect.result(
          initializeMcp({ serverUrl: validated.normalized, auth: options.auth }),
        );
        if (Result.isFailure(initialize)) {
          return {
            state: "unreachable" as const,
            tools: [] as ReadonlyArray<StoredTool>,
            authMetadata: { authMode: options.authMode },
            lastError: "The MCP service could not be reached.",
            sessionId: undefined,
          };
        }
        const sessionId = initialize.success.sessionId;
        if (initialize.success.response.status === 401) {
          // A static token or header set is the operator's own credential. Discovering OAuth here
          // would silently replace it with a sign-in flow, so report the failure instead.
          if (options.authMode === "bearer" || options.authMode === "headers") {
            return {
              state: "unreachable" as const,
              tools: [] as ReadonlyArray<StoredTool>,
              authMetadata: { authMode: options.authMode },
              lastError: STATIC_AUTH_ERROR,
              sessionId: undefined,
            };
          }
          const discovery = yield* Effect.result(
            discoverOAuth({
              serverUrl: validated.normalized,
              authenticateHeader: initialize.success.response.headers["www-authenticate"],
            }),
          );
          if (Result.isFailure(discovery)) {
            return {
              state: "unreachable" as const,
              tools: [] as ReadonlyArray<StoredTool>,
              authMetadata: { authMode: options.authMode },
              lastError: "OAuth sign-in discovery failed.",
              sessionId: undefined,
            };
          }
          return {
            state: "needs_sign_in" as const,
            tools: [] as ReadonlyArray<StoredTool>,
            authMetadata: {
              issuer: discovery.success.issuer,
              authorizationEndpoint: discovery.success.authorizationEndpoint,
              tokenEndpoint: discovery.success.tokenEndpoint,
              registrationEndpoint: discovery.success.registrationEndpoint,
              clientId: discovery.success.clientId,
              resource: discovery.success.resource,
              issParameterRequired: discovery.success.issParameterRequired,
              authMode: "oauth" as const,
            },
            clientSecret: discovery.success.clientSecret,
            lastError: null,
            sessionId: undefined,
          };
        }
        if (initialize.success.response.status !== 200) {
          return {
            state: "unreachable" as const,
            tools: [] as ReadonlyArray<StoredTool>,
            authMetadata: { authMode: options.authMode },
            lastError: "The MCP service could not be initialized.",
            sessionId: undefined,
          };
        }
        const tools = yield* Effect.result(
          readToolsList({
            serverUrl: validated.normalized,
            auth: { ...options.auth, ...(sessionId === undefined ? {} : { sessionId }) },
          }),
        );
        if (Result.isFailure(tools)) {
          return {
            state: "unreachable" as const,
            tools: [] as ReadonlyArray<StoredTool>,
            authMetadata: { authMode: options.authMode },
            lastError: "The MCP service tools could not be read.",
            sessionId: undefined,
          };
        }
        return {
          state: "connected" as const,
          tools: tools.success,
          authMetadata: { authMode: options.authMode },
          lastError: null,
          sessionId,
        };
      });

      const resolveStaticAuthInput = Effect.fn("BotMcpConnections.resolveStaticAuthInput")(
        function* (input: {
          readonly operation: string;
          readonly bearerToken?: string | undefined;
          readonly headers?: Readonly<Record<string, string>> | undefined;
        }): Effect.fn.Return<
          {
            readonly auth: McpRequestAuth;
            readonly authMode: BotMcpAuthMode;
            readonly bearerToken: string | undefined;
            readonly headers: Record<string, string> | undefined;
          },
          BotMcpConnectionInputError
        > {
          const invalid = (reason: string) =>
            new BotMcpConnectionInputError({ operation: input.operation, reason });
          const bearerToken =
            input.bearerToken === undefined
              ? undefined
              : yield* Effect.fromResult(
                  BotMcpCredentialStore.sanitizeBearerToken(input.bearerToken),
                ).pipe(Effect.mapError((error) => invalid(error.reason)));
          const headers =
            input.headers === undefined
              ? undefined
              : yield* Effect.fromResult(
                  BotMcpCredentialStore.sanitizeStaticHeaders(input.headers),
                ).pipe(Effect.mapError((error) => invalid(error.reason)));
          return {
            auth: {
              ...(bearerToken === undefined ? {} : { accessToken: bearerToken }),
              ...(headers === undefined ? {} : { headers }),
            },
            authMode:
              bearerToken !== undefined ? "bearer" : headers !== undefined ? "headers" : "none",
            bearerToken,
            headers,
          };
        },
      );

      const requireConnection = Effect.fn("BotMcpConnections.requireConnection")(function* (
        connectionId: BotMcpConnectionId,
      ) {
        const row = yield* loadConnectionRow(connectionId);
        if (row === null) return yield* new BotMcpConnectionNotFoundError({ connectionId });
        return row;
      });

      const expireWaitingCardsForConnection = Effect.fnUntraced(function* (
        connectionId: string,
        completedAt: string,
      ) {
        const waiting = yield* sql<{ id: string }>`
          SELECT id FROM bot_sign_in_cards
          WHERE connection_id = ${connectionId} AND state = 'waiting'
        `.pipe(Effect.mapError(asStoreError("expire waiting sign-in cards")));
        for (const card of waiting) {
          pendingFlows.delete(card.id);
          yield* updateCard({ cardId: card.id, state: "expired", completedAt });
        }
      });

      const addConnection: BotMcpConnectionsService["Service"]["addConnection"] = Effect.fn(
        "BotMcpConnectionsService.addConnection",
      )(function* (addInput) {
        const serviceKey = yield* Effect.fromResult(validateServiceKey(addInput.serviceKey)).pipe(
          Effect.mapError(
            () =>
              new BotMcpConnectionInputError({ operation: "add", reason: "invalid service key" }),
          ),
        );
        const validated = yield* validateRemoteUrl(addInput.serverUrl).pipe(
          Effect.mapError(
            () =>
              new BotMcpConnectionInputError({ operation: "add", reason: "URL is not allowed" }),
          ),
        );
        const counts = yield* sql<{ count: number }>`
          SELECT COUNT(*) AS count FROM bot_mcp_connections
        `.pipe(Effect.mapError(asStoreError("count connections")));
        if ((counts[0]?.count ?? 0) >= BOT_MCP_MAX_CONNECTIONS) {
          return yield* new BotMcpConnectionInputError({
            operation: "add",
            reason: "connection limit",
          });
        }

        const staticAuth = yield* resolveStaticAuthInput({
          operation: "add",
          bearerToken: addInput.bearerToken,
          headers: addInput.headers,
        });
        const probe = yield* probeConnection(validated, {
          auth: staticAuth.auth,
          authMode: staticAuth.authMode,
        });
        const now = yield* nowIso;
        const connectionId = BotMcpConnectionId.make(yield* random.uuidV4());
        const authMetadata = probe.authMetadata;
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
              INSERT INTO bot_mcp_connections (
                id, service_key, name, server_url, state, tools_json, auth_metadata_json,
                created_at, updated_at, last_connected_at, last_error
              ) VALUES (
                ${connectionId}, ${serviceKey}, ${addInput.name}, ${validated.normalized}, ${probe.state},
                ${JSON.stringify(probe.tools)}, ${JSON.stringify(authMetadata)}, ${now}, ${now},
                ${probe.state === "connected" ? now : null}, ${probe.lastError}
              )
            `;
              for (const botId of new Set(addInput.enabledBotIds ?? [])) {
                yield* sql`
                INSERT INTO bot_mcp_bot_switches (bot_id, connection_id, enabled, updated_at)
                VALUES (${botId}, ${connectionId}, 1, ${now})
              `;
              }
            }),
          )
          .pipe(
            Effect.mapError((cause) => {
              if (
                typeof cause === "object" &&
                cause !== null &&
                JSON.stringify(cause).includes("UNIQUE")
              ) {
                return new BotMcpConnectionInputError({
                  operation: "add",
                  reason: "duplicate service key",
                });
              }
              return asStoreError("add connection")(cause);
            }),
          );

        if (probe.state === "needs_sign_in" && probe.clientSecret != null) {
          registrationSecrets.set(connectionId, probe.clientSecret);
        }
        if (staticAuth.authMode === "bearer" || staticAuth.authMode === "headers") {
          yield* credentials.setStatic(connectionId, {
            ...(staticAuth.bearerToken === undefined
              ? {}
              : { bearerToken: staticAuth.bearerToken }),
            ...(staticAuth.headers === undefined ? {} : { headers: staticAuth.headers }),
          });
        }
        if (probe.sessionId !== undefined) sessionIds.set(connectionId, probe.sessionId);
        const row = yield* requireConnection(connectionId);
        return yield* connectionFromRow(row);
      });

      const listConnections: BotMcpConnectionsService["Service"]["listConnections"] = Effect.fn(
        "BotMcpConnectionsService.listConnections",
      )(function* (listInput) {
        const rows = yield* sql<ConnectionRow>`
          SELECT
            id,
            service_key AS "serviceKey",
            name,
            server_url AS "serverUrl",
            state,
            tools_json AS "toolsJson",
            auth_metadata_json AS "authMetadataJson",
            created_at AS "createdAt",
            updated_at AS "updatedAt",
            last_connected_at AS "lastConnectedAt",
            last_error AS "lastError"
          FROM bot_mcp_connections
          ORDER BY created_at, id
        `.pipe(Effect.mapError(asStoreError("list connections")));
        const switchRows =
          listInput?.botId === undefined
            ? yield* sql<{ botId: string; connectionId: string; enabled: number }>`
            SELECT bot_id AS "botId", connection_id AS "connectionId", enabled
            FROM bot_mcp_bot_switches
          `.pipe(Effect.mapError(asStoreError("list connection switches")))
            : yield* sql<{ botId: string; connectionId: string; enabled: number }>`
            SELECT bot_id AS "botId", connection_id AS "connectionId", enabled
            FROM bot_mcp_bot_switches
            WHERE bot_id = ${listInput.botId}
          `.pipe(Effect.mapError(asStoreError("list connection switches")));
        const connections: Array<BotMcpConnection> = [];
        for (const row of rows) connections.push(yield* connectionFromRow(row));
        return {
          connections,
          switches: switchRows.map((row) => ({
            botId: row.botId as BotId,
            connectionId: row.connectionId as BotMcpConnectionId,
            enabled: row.enabled === 1,
          })),
        };
      });

      const removeConnection: BotMcpConnectionsService["Service"]["removeConnection"] = Effect.fn(
        "BotMcpConnectionsService.removeConnection",
      )(function* ({ connectionId }) {
        yield* requireConnection(connectionId);
        const now = yield* nowIso;
        const waiting = yield* sql<{ id: string }>`
          SELECT id FROM bot_sign_in_cards WHERE connection_id = ${connectionId} AND state = 'waiting'
        `.pipe(Effect.mapError(asStoreError("remove connection")));
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              for (const card of waiting) {
                pendingFlows.delete(card.id);
                yield* sql`
                UPDATE bot_sign_in_cards
                SET state = 'cancelled', completed_at = ${now}, error = NULL
                WHERE id = ${card.id}
              `;
              }
              yield* sql`DELETE FROM bot_mcp_bot_switches WHERE connection_id = ${connectionId}`;
              yield* sql`DELETE FROM bot_mcp_connections WHERE id = ${connectionId}`;
            }),
          )
          .pipe(Effect.mapError(asStoreError("remove connection")));
        for (const [cardId, flow] of pendingFlows) {
          if (flow.connectionId === connectionId) pendingFlows.delete(cardId);
        }
        registrationSecrets.delete(connectionId);
        sessionIds.delete(connectionId);
        sessionlessConnections.delete(connectionId);
        yield* credentials.delete(connectionId);
      });

      const setBotSwitch: BotMcpConnectionsService["Service"]["setBotSwitch"] = Effect.fn(
        "BotMcpConnectionsService.setBotSwitch",
      )(function* ({ botId, connectionId, enabled }) {
        yield* requireConnection(connectionId);
        const now = yield* nowIso;
        yield* sql`
          INSERT INTO bot_mcp_bot_switches (bot_id, connection_id, enabled, updated_at)
          VALUES (${botId}, ${connectionId}, ${enabled ? 1 : 0}, ${now})
          ON CONFLICT (bot_id, connection_id) DO UPDATE SET
            enabled = excluded.enabled,
            updated_at = excluded.updated_at
        `.pipe(Effect.mapError(asStoreError("set bot switch")));
        return { botId, connectionId, enabled };
      });

      const authMetadataForSignIn = Effect.fnUntraced(function* (row: ConnectionRow) {
        const metadata = yield* decodeMetadata(row.authMetadataJson);
        if (
          metadata.issuer === undefined ||
          metadata.authorizationEndpoint === undefined ||
          metadata.tokenEndpoint === undefined ||
          metadata.clientId === undefined
        ) {
          return null;
        }
        return {
          issuer: metadata.issuer,
          authorizationEndpoint: metadata.authorizationEndpoint,
          tokenEndpoint: metadata.tokenEndpoint,
          clientId: metadata.clientId,
          resource: metadata.resource ?? null,
          issParameterRequired: metadata.issParameterRequired === true,
        };
      });

      const randomToken = Effect.fnUntraced(function* (bytes: number) {
        return Base64Url.encode(yield* random.randomBytes(bytes));
      });

      const buildSignInFlow = Effect.fn("BotMcpConnections.buildSignInFlow")(function* (inputFlow: {
        readonly cardId: string;
        readonly connectionId: string;
        readonly metadata: {
          readonly issuer: string;
          readonly authorizationEndpoint: string;
          readonly tokenEndpoint: string;
          readonly clientId: string;
          readonly resource: string | null;
          readonly issParameterRequired: boolean;
        };
      }) {
        const state = yield* randomToken(32);
        const codeVerifier = yield* randomToken(64);
        const challenge = Base64Url.encode(
          NodeCrypto.createHash("sha256").update(codeVerifier).digest(),
        );
        const authUrl = new URL(inputFlow.metadata.authorizationEndpoint);
        authUrl.searchParams.set("response_type", "code");
        authUrl.searchParams.set("client_id", inputFlow.metadata.clientId);
        authUrl.searchParams.set("redirect_uri", input.redirectUri);
        authUrl.searchParams.set("state", state);
        authUrl.searchParams.set("code_challenge", challenge);
        authUrl.searchParams.set("code_challenge_method", "S256");
        if (inputFlow.metadata.resource !== null) {
          authUrl.searchParams.set("resource", inputFlow.metadata.resource);
        }
        const nowMs = (yield* DateTime.now).epochMilliseconds;
        return {
          cardId: inputFlow.cardId,
          connectionId: inputFlow.connectionId,
          authUrl: authUrl.toString(),
          state,
          codeVerifier,
          redirectUri: input.redirectUri,
          issuer: inputFlow.metadata.issuer,
          tokenEndpoint: inputFlow.metadata.tokenEndpoint,
          clientId: inputFlow.metadata.clientId,
          clientSecret: registrationSecrets.get(inputFlow.connectionId) ?? null,
          resource: inputFlow.metadata.resource,
          issParameterRequired: inputFlow.metadata.issParameterRequired,
          expiresAtMs: nowMs + BOT_SIGN_IN_CARD_TTL_MS,
        } satisfies PendingSignInFlow;
      });

      const startSignIn: BotMcpConnectionsService["Service"]["startSignIn"] = Effect.fn(
        "BotMcpConnectionsService.startSignIn",
      )(function* ({ connectionId, botId, threadId }) {
        const connection = yield* requireConnection(connectionId);
        if (connection.state !== "needs_sign_in" && connection.state !== "sign_in_expired") {
          return yield* new BotMcpConnectionInputError({
            operation: "start sign-in",
            reason: "connection does not need sign-in",
          });
        }
        const metadata = yield* authMetadataForSignIn(connection);
        if (metadata === null) {
          return yield* new BotMcpConnectionInputError({
            operation: "start sign-in",
            reason: "OAuth metadata unavailable",
          });
        }
        const nowMs = (yield* DateTime.now).epochMilliseconds;
        const now = isoAtMs(nowMs);
        const expiresAt = isoAtMs(nowMs + BOT_SIGN_IN_CARD_TTL_MS);
        yield* expireWaitingCardsForConnection(connectionId, now);
        const cardId = BotSignInCardId.make(yield* random.uuidV4());
        const providerDomain = new URL(metadata.authorizationEndpoint).host;
        yield* sql`
          INSERT INTO bot_sign_in_cards (
            id, connection_id, bot_id, thread_id, service_name, provider_domain,
            state, created_at, expires_at, completed_at, error
          ) VALUES (
            ${cardId}, ${connectionId}, ${botId ?? null}, ${threadId ?? null}, ${connection.name},
            ${providerDomain}, 'waiting', ${now}, ${expiresAt}, NULL, NULL
          )
        `.pipe(Effect.mapError(asStoreError("start sign-in")));
        const flow = yield* buildSignInFlow({ cardId, connectionId, metadata });
        pendingFlows.set(cardId, flow);
        const row = yield* loadCardRow(cardId);
        if (row === null) return yield* new BotMcpSignInCardNotFoundError({ cardId });
        return cardFromRow(row);
      });

      const requireWaitingCard = Effect.fn("BotMcpConnections.requireWaitingCard")(function* (
        cardId: BotSignInCardId,
      ) {
        const row = yield* loadCardRow(cardId);
        if (row === null) return yield* new BotMcpSignInCardNotFoundError({ cardId });
        const nowMs = (yield* DateTime.now).epochMilliseconds;
        const flow = pendingFlows.get(cardId);
        if (
          row.state !== "waiting" ||
          flow === undefined ||
          flow.expiresAtMs <= nowMs ||
          Date.parse(row.expiresAt) <= nowMs
        ) {
          if (row.state === "waiting") {
            pendingFlows.delete(cardId);
            yield* updateCard({
              cardId,
              state: "expired",
              completedAt: isoAtMs(nowMs),
            });
          }
          return yield* new BotMcpSignInUnavailableError({ cardId });
        }
        return { row, flow };
      });

      const openSignIn: BotMcpConnectionsService["Service"]["openSignIn"] = Effect.fn(
        "BotMcpConnectionsService.openSignIn",
      )(function* ({ cardId }) {
        const { flow } = yield* requireWaitingCard(cardId);
        return { url: flow.authUrl };
      });

      const exchangeCode = Effect.fn("BotMcpConnections.exchangeCode")(function* (inputExchange: {
        readonly flow: PendingSignInFlow;
        readonly code: string;
      }) {
        const response = yield* executeHttp({
          method: "POST",
          url: inputExchange.flow.tokenEndpoint,
          headers: {
            accept: "application/json",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: formEncode({
            grant_type: "authorization_code",
            code: inputExchange.code,
            redirect_uri: inputExchange.flow.redirectUri,
            client_id: inputExchange.flow.clientId,
            client_secret: inputExchange.flow.clientSecret,
            code_verifier: inputExchange.flow.codeVerifier,
            resource: inputExchange.flow.resource,
          }),
        });
        if (response.status !== 200) return yield* Effect.fail(new Error("token exchange failed"));
        return yield* decodeOAuthTokenResponse(response.body);
      });

      const finishSignIn: BotMcpConnectionsService["Service"]["finishSignIn"] = Effect.fn(
        "BotMcpConnectionsService.finishSignIn",
      )(function* ({ cardId, callbackUrl }) {
        const { flow } = yield* requireWaitingCard(cardId);
        let callback: URL;
        let redirect: URL;
        try {
          callback = new URL(callbackUrl);
          redirect = new URL(flow.redirectUri);
        } catch {
          return yield* new BotMcpSignInCallbackError({ cardId });
        }
        if (
          callback.origin !== redirect.origin ||
          callback.pathname !== redirect.pathname ||
          callback.hash.length > 0 ||
          callback.searchParams.get("state") !== flow.state
        ) {
          return yield* new BotMcpSignInCallbackError({ cardId });
        }
        for (const [key, value] of redirect.searchParams) {
          if (callback.searchParams.get(key) !== value) {
            return yield* new BotMcpSignInCallbackError({ cardId });
          }
        }

        pendingFlows.delete(cardId);
        const now = yield* nowIso;
        const failCard = Effect.fnUntraced(function* () {
          const updated = yield* updateCard({
            cardId,
            state: "failed",
            completedAt: now,
            error: "The sign-in could not be completed.",
          });
          if (updated === null) return yield* new BotMcpSignInCardNotFoundError({ cardId });
          return updated;
        });

        const issuer = callback.searchParams.get("iss");
        if (
          (issuer !== null && canonicalIssuer(issuer) !== flow.issuer) ||
          (issuer === null && flow.issParameterRequired)
        ) {
          return yield* failCard();
        }
        if (callback.searchParams.get("error") !== null) return yield* failCard();
        const code = callback.searchParams.get("code");
        if (code === null || code.length === 0) {
          return yield* new BotMcpSignInCallbackError({ cardId });
        }

        const token = yield* Effect.result(exchangeCode({ flow, code }));
        if (Result.isFailure(token)) return yield* failCard();
        const nowMs = (yield* DateTime.now).epochMilliseconds;
        yield* credentials.set(flow.connectionId, {
          accessToken: token.success.access_token,
          refreshToken: token.success.refresh_token ?? null,
          expiresAtMs:
            token.success.expires_in === undefined ? null : nowMs + token.success.expires_in * 1000,
          tokenEndpoint: flow.tokenEndpoint,
          clientId: flow.clientId,
          clientSecret: flow.clientSecret,
          resource: flow.resource,
        });
        registrationSecrets.delete(flow.connectionId);

        const connection = yield* requireConnection(flow.connectionId as BotMcpConnectionId);
        const sessionId = yield* ensureSessionId({
          connectionId: flow.connectionId,
          serverUrl: connection.serverUrl,
          auth: { accessToken: token.success.access_token },
        });
        const tools = yield* Effect.result(
          readToolsList({
            serverUrl: connection.serverUrl,
            auth: {
              accessToken: token.success.access_token,
              ...(sessionId === undefined ? {} : { sessionId }),
            },
          }),
        );
        if (Result.isFailure(tools)) return yield* failCard();
        const completedAt = yield* nowIso;
        yield* sql`
          UPDATE bot_mcp_connections
          SET state = 'connected', tools_json = ${JSON.stringify(tools.success)}, updated_at = ${completedAt},
            last_connected_at = ${completedAt}, last_error = NULL
          WHERE id = ${flow.connectionId}
        `.pipe(Effect.mapError(asStoreError("finish sign-in")));
        const updated = yield* updateCard({ cardId, state: "connected", completedAt });
        if (updated === null) return yield* new BotMcpSignInCardNotFoundError({ cardId });
        return updated;
      });

      const cancelSignIn: BotMcpConnectionsService["Service"]["cancelSignIn"] = Effect.fn(
        "BotMcpConnectionsService.cancelSignIn",
      )(function* ({ cardId }) {
        const row = yield* loadCardRow(cardId);
        if (row === null) return yield* new BotMcpSignInCardNotFoundError({ cardId });
        if (row.state === "waiting") {
          pendingFlows.delete(cardId);
          const updated = yield* updateCard({
            cardId,
            state: "cancelled",
            completedAt: yield* nowIso,
          });
          if (updated === null) return yield* new BotMcpSignInCardNotFoundError({ cardId });
          return updated;
        }
        return cardFromRow(row);
      });

      const restartSignIn: BotMcpConnectionsService["Service"]["restartSignIn"] = Effect.fn(
        "BotMcpConnectionsService.restartSignIn",
      )(function* ({ cardId }) {
        const row = yield* loadCardRow(cardId);
        if (row === null) return yield* new BotMcpSignInCardNotFoundError({ cardId });
        if (row.state !== "waiting" && row.state !== "expired" && row.state !== "failed") {
          return yield* new BotMcpConnectionInputError({
            operation: "restart sign-in",
            reason: "card is settled",
          });
        }
        const connectionId = row.connectionId as BotMcpConnectionId;
        const connection = yield* requireConnection(connectionId);
        if (connection.state !== "needs_sign_in" && connection.state !== "sign_in_expired") {
          return yield* new BotMcpConnectionInputError({
            operation: "restart sign-in",
            reason: "connection does not need sign-in",
          });
        }
        const metadata = yield* authMetadataForSignIn(connection);
        if (metadata === null) {
          return yield* new BotMcpConnectionInputError({
            operation: "restart sign-in",
            reason: "OAuth metadata unavailable",
          });
        }
        pendingFlows.delete(cardId);
        const nowMs = (yield* DateTime.now).epochMilliseconds;
        const expiresAt = isoAtMs(nowMs + BOT_SIGN_IN_CARD_TTL_MS);
        yield* updateCard({ cardId, state: "waiting", completedAt: null, error: null, expiresAt });
        const flow = yield* buildSignInFlow({ cardId, connectionId, metadata });
        pendingFlows.set(cardId, flow);
        const updated = yield* loadCardRow(cardId);
        if (updated === null) return yield* new BotMcpSignInCardNotFoundError({ cardId });
        return cardFromRow(updated);
      });

      const expireStaleCards: BotMcpConnectionsService["Service"]["expireStaleCards"] = Effect.fn(
        "BotMcpConnectionsService.expireStaleCards",
      )(function* (expiredBeforeIso) {
        const rows = yield* sql<{ id: string }>`
          SELECT id FROM bot_sign_in_cards
          WHERE state = 'waiting' AND expires_at <= ${expiredBeforeIso}
        `.pipe(Effect.mapError(asStoreError("expire sign-in cards")));
        for (const row of rows) {
          pendingFlows.delete(row.id);
          yield* updateCard({ cardId: row.id, state: "expired", completedAt: expiredBeforeIso });
        }
        return rows.length;
      });

      const listSignInCards: BotMcpConnectionsService["Service"]["listSignInCards"] = Effect.fn(
        "BotMcpConnectionsService.listSignInCards",
      )(function* (listInput) {
        yield* expireStaleCards(yield* nowIso);
        const botId = listInput?.botId ?? null;
        const threadId = listInput?.threadId ?? null;
        const connectionId = listInput?.connectionId ?? null;
        const rows = yield* sql<SignInCardRow>`
          SELECT
            id,
            connection_id AS "connectionId",
            bot_id AS "botId",
            thread_id AS "threadId",
            service_name AS "serviceName",
            provider_domain AS "providerDomain",
            state,
            created_at AS "createdAt",
            expires_at AS "expiresAt",
            completed_at AS "completedAt",
            error
          FROM bot_sign_in_cards
          WHERE (${botId} IS NULL OR bot_id = ${botId})
            AND (${threadId} IS NULL OR thread_id = ${threadId})
            AND (${connectionId} IS NULL OR connection_id = ${connectionId})
          ORDER BY created_at DESC, id DESC
          LIMIT ${BOT_SIGN_IN_CARD_LIST_LIMIT}
        `.pipe(Effect.mapError(asStoreError("list sign-in cards")));
        return rows.map(cardFromRow);
      });

      const searchToolsForBot: BotMcpConnectionsService["Service"]["searchToolsForBot"] = Effect.fn(
        "BotMcpConnectionsService.searchToolsForBot",
      )(function* ({ botId, query, serviceKey, limit }) {
        const rows =
          serviceKey === undefined
            ? yield* sql<ConnectionRow>`
            SELECT
              connections.id,
              connections.service_key AS "serviceKey",
              connections.name,
              connections.server_url AS "serverUrl",
              connections.state,
              connections.tools_json AS "toolsJson",
              connections.auth_metadata_json AS "authMetadataJson",
              connections.created_at AS "createdAt",
              connections.updated_at AS "updatedAt",
              connections.last_connected_at AS "lastConnectedAt",
              connections.last_error AS "lastError"
            FROM bot_mcp_connections AS connections
            JOIN bot_mcp_bot_switches AS switches
              ON switches.connection_id = connections.id
            WHERE switches.bot_id = ${botId}
              AND switches.enabled = 1
              AND connections.state = 'connected'
          `.pipe(Effect.mapError(asStoreError("search service tools")))
            : yield* sql<ConnectionRow>`
            SELECT
              connections.id,
              connections.service_key AS "serviceKey",
              connections.name,
              connections.server_url AS "serverUrl",
              connections.state,
              connections.tools_json AS "toolsJson",
              connections.auth_metadata_json AS "authMetadataJson",
              connections.created_at AS "createdAt",
              connections.updated_at AS "updatedAt",
              connections.last_connected_at AS "lastConnectedAt",
              connections.last_error AS "lastError"
            FROM bot_mcp_connections AS connections
            JOIN bot_mcp_bot_switches AS switches
              ON switches.connection_id = connections.id
            WHERE switches.bot_id = ${botId}
              AND switches.enabled = 1
              AND connections.state = 'connected'
              AND connections.service_key = ${serviceKey}
          `.pipe(Effect.mapError(asStoreError("search service tools")));
        const normalizedQuery = query?.trim().toLowerCase();
        const maximum = Math.max(
          1,
          Math.min(limit ?? DEFAULT_TOOL_SEARCH_LIMIT, MAX_TOOL_SEARCH_LIMIT),
        );
        const matches: Array<BotMcpLazyToolDescriptor> = [];
        for (const row of rows) {
          for (const tool of yield* decodeTools(row.toolsJson)) {
            const description = tool.description ?? "";
            const matchesQuery =
              normalizedQuery === undefined ||
              normalizedQuery.length === 0 ||
              tool.name.toLowerCase().includes(normalizedQuery) ||
              description.toLowerCase().includes(normalizedQuery);
            if (!matchesQuery) continue;
            matches.push({
              serviceKey: row.serviceKey,
              toolName: tool.name,
              description,
              inputSchema: tool.inputSchema,
            });
            if (matches.length >= maximum) return matches;
          }
        }
        return matches;
      });

      const markSignInExpired = Effect.fnUntraced(function* (connectionId: string) {
        const now = yield* nowIso;
        yield* sql`
          UPDATE bot_mcp_connections
          SET state = 'sign_in_expired', updated_at = ${now}, last_error = NULL
          WHERE id = ${connectionId}
        `.pipe(Effect.mapError(asStoreError("mark sign-in expired")));
      });

      const markUnreachable = Effect.fnUntraced(function* (
        connectionId: string,
        lastError: string,
      ) {
        const now = yield* nowIso;
        yield* sql`
          UPDATE bot_mcp_connections
          SET state = 'unreachable', updated_at = ${now}, last_error = ${lastError}
          WHERE id = ${connectionId}
        `.pipe(Effect.mapError(asStoreError("mark connection unreachable")));
      });

      const refreshCredentials = Effect.fn("BotMcpConnections.refreshCredentials")(function* (
        connectionId: string,
        current: BotMcpCredentialStore.BotMcpOAuthCredentials,
      ) {
        if (current.refreshToken === null) {
          return yield* new BotMcpOAuthTokenError({ connectionId });
        }
        const response = yield* executeHttp({
          method: "POST",
          url: current.tokenEndpoint,
          headers: {
            accept: "application/json",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: formEncode({
            grant_type: "refresh_token",
            refresh_token: current.refreshToken,
            client_id: current.clientId,
            client_secret: current.clientSecret,
            resource: current.resource,
          }),
        }).pipe(Effect.mapError(() => new BotMcpOAuthTokenError({ connectionId })));
        if (response.status !== 200) return yield* new BotMcpOAuthTokenError({ connectionId });
        const token = yield* decodeOAuthTokenResponse(response.body).pipe(
          Effect.mapError(() => new BotMcpOAuthTokenError({ connectionId })),
        );
        const nowMs = (yield* DateTime.now).epochMilliseconds;
        const refreshed = {
          accessToken: token.access_token,
          refreshToken: token.refresh_token ?? current.refreshToken,
          expiresAtMs: token.expires_in === undefined ? null : nowMs + token.expires_in * 1000,
          tokenEndpoint: current.tokenEndpoint,
          clientId: current.clientId,
          clientSecret: current.clientSecret,
          resource: current.resource,
        } satisfies BotMcpCredentialStore.BotMcpOAuthCredentials;
        yield* credentials.set(connectionId, refreshed);
        return refreshed;
      });

      const usableCredentials = Effect.fn("BotMcpConnections.usableCredentials")(function* (
        connectionId: string,
        forceRefresh: boolean,
      ) {
        return yield* credentials.withConnectionLock(
          connectionId,
          Effect.gen(function* () {
            const current = yield* credentials.get(connectionId);
            if (current === null) return yield* new BotMcpOAuthTokenError({ connectionId });
            // Static credentials never expire and have no refresh endpoint to call.
            if (BotMcpCredentialStore.credentialAuthKind(current) === "static") return current;
            const nowMs = (yield* DateTime.now).epochMilliseconds;
            if (
              forceRefresh ||
              (current.expiresAtMs !== null && current.expiresAtMs - nowMs <= TOKEN_REFRESH_SKEW_MS)
            ) {
              return yield* refreshCredentials(connectionId, current);
            }
            return current;
          }),
        );
      });

      type ForwardAttempt =
        | { readonly tag: "ok"; readonly result: unknown }
        | { readonly tag: "unauthorized" }
        | { readonly tag: "stale_session" }
        | { readonly tag: "unavailable" };

      const attemptToolCall = Effect.fn("BotMcpConnections.attemptToolCall")(function* (inputCall: {
        readonly serverUrl: string;
        readonly toolName: string;
        readonly arguments: unknown;
        readonly auth: McpRequestAuth;
      }): Effect.fn.Return<ForwardAttempt, never> {
        const attempt = Effect.gen(function* () {
          const response = yield* mcpRequest({
            serverUrl: inputCall.serverUrl,
            id: "call",
            method: "tools/call",
            params: {
              name: inputCall.toolName,
              arguments: inputCall.arguments ?? {},
            },
            auth: inputCall.auth,
          });
          if (response.status === 401) return { tag: "unauthorized" as const };
          // A session the server has forgotten answers 400/404; the caller re-initializes once.
          if (
            (response.status === 400 || response.status === 404) &&
            inputCall.auth.sessionId !== undefined
          ) {
            return { tag: "stale_session" as const };
          }
          if (response.status !== 200) return { tag: "unavailable" as const };
          const message = parseJsonRpcPayload(response.body, "call");
          const result = jsonRpcResult(message);
          if (result === undefined) return { tag: "unavailable" as const };
          return { tag: "ok" as const, result };
        });
        return yield* attempt.pipe(
          Effect.catch(() => Effect.succeed({ tag: "unavailable" as const })),
        );
      });

      const attemptToolCallWithSession = Effect.fn("BotMcpConnections.attemptToolCallWithSession")(
        function* (inputCall: {
          readonly connectionId: string;
          readonly serverUrl: string;
          readonly toolName: string;
          readonly arguments: unknown;
          readonly auth: McpRequestAuth;
        }): Effect.fn.Return<ForwardAttempt, never> {
          const withSession = (sessionId: string | undefined): McpRequestAuth => ({
            ...inputCall.auth,
            ...(sessionId === undefined ? {} : { sessionId }),
          });
          const first = yield* attemptToolCall({
            serverUrl: inputCall.serverUrl,
            toolName: inputCall.toolName,
            arguments: inputCall.arguments,
            auth: withSession(
              yield* ensureSessionId({
                connectionId: inputCall.connectionId,
                serverUrl: inputCall.serverUrl,
                auth: inputCall.auth,
              }),
            ),
          });
          if (first.tag !== "stale_session") return first;
          sessionIds.delete(inputCall.connectionId);
          sessionlessConnections.delete(inputCall.connectionId);
          const renewed = yield* ensureSessionId({
            connectionId: inputCall.connectionId,
            serverUrl: inputCall.serverUrl,
            auth: inputCall.auth,
          });
          return yield* attemptToolCall({
            serverUrl: inputCall.serverUrl,
            toolName: inputCall.toolName,
            arguments: inputCall.arguments,
            auth: withSession(renewed),
          });
        },
      );

      const signInRequiredResult = (
        serviceKey: string,
        toolName: string,
      ): BotMcpToolCallResult => ({
        status: "sign_in_required",
        serviceKey,
        toolName,
        text: `The ${serviceKey} service sign-in has expired. Ask the user to sign in again before using this service.`,
      });

      const callToolForBot: BotMcpConnectionsService["Service"]["callToolForBot"] = Effect.fn(
        "BotMcpConnectionsService.callToolForBot",
      )(function* ({ botId, serviceKey, toolName, arguments: toolArguments }) {
        const rows = yield* sql<ConnectionRow>`
          SELECT
            connections.id,
            connections.service_key AS "serviceKey",
            connections.name,
            connections.server_url AS "serverUrl",
            connections.state,
            connections.tools_json AS "toolsJson",
            connections.auth_metadata_json AS "authMetadataJson",
            connections.created_at AS "createdAt",
            connections.updated_at AS "updatedAt",
            connections.last_connected_at AS "lastConnectedAt",
            connections.last_error AS "lastError"
          FROM bot_mcp_connections AS connections
          JOIN bot_mcp_bot_switches AS switches
            ON switches.connection_id = connections.id
          WHERE switches.bot_id = ${botId}
            AND switches.enabled = 1
            AND connections.service_key = ${serviceKey}
        `.pipe(Effect.mapError(asStoreError("load service for tool call")));
        const connection = rows[0];
        if (connection === undefined || connection.state !== "connected") {
          return yield* new BotMcpConnectionInputError({
            operation: "call service tool",
            reason: "service is not enabled for this bot",
          });
        }

        const metadata = yield* decodeMetadata(connection.authMetadataJson);
        const storedCredentials = yield* credentials.get(connection.id);
        const staticCredentials =
          storedCredentials !== null &&
          BotMcpCredentialStore.credentialAuthKind(storedCredentials) === "static"
            ? storedCredentials
            : null;
        const unreachableResult = (): BotMcpToolCallResult => ({
          status: "unreachable",
          serviceKey,
          toolName,
          text: `The ${serviceKey} service is currently unreachable.`,
        });
        const okResult = (result: unknown): BotMcpToolCallResult => ({
          status: "ok",
          serviceKey,
          toolName,
          text: fenceOutsideServiceOutput(serviceKey, toolName, textFromMcpResult(result)),
          result,
        });

        if (staticCredentials !== null) {
          const attempt = yield* attemptToolCallWithSession({
            connectionId: connection.id,
            serverUrl: connection.serverUrl,
            toolName,
            arguments: toolArguments,
            auth: staticAuthFromCredentials(staticCredentials),
          });
          if (attempt.tag === "unauthorized") {
            yield* markUnreachable(connection.id, STATIC_AUTH_ERROR);
            return {
              status: "unreachable",
              serviceKey,
              toolName,
              text: `The ${serviceKey} service rejected its saved credentials. Ask the user to refresh the connection with a valid token or headers.`,
            };
          }
          return attempt.tag === "ok" ? okResult(attempt.result) : unreachableResult();
        }

        const requiresOAuth = storedCredentials !== null || metadata.tokenEndpoint !== undefined;
        let accessToken: string | undefined;
        if (requiresOAuth) {
          const loaded = yield* Effect.result(usableCredentials(connection.id, false));
          if (Result.isFailure(loaded)) {
            if (loaded.failure._tag === "BotMcpCredentialStoreError") return yield* loaded.failure;
            yield* markSignInExpired(connection.id);
            return signInRequiredResult(serviceKey, toolName);
          }
          accessToken = loaded.success.accessToken;
        }

        let attempt = yield* attemptToolCallWithSession({
          connectionId: connection.id,
          serverUrl: connection.serverUrl,
          toolName,
          arguments: toolArguments,
          auth: accessToken === undefined ? {} : { accessToken },
        });
        if (attempt.tag === "unauthorized" && requiresOAuth) {
          const refreshed = yield* Effect.result(usableCredentials(connection.id, true));
          if (Result.isFailure(refreshed)) {
            if (refreshed.failure._tag === "BotMcpCredentialStoreError") {
              return yield* refreshed.failure;
            }
            yield* markSignInExpired(connection.id);
            return signInRequiredResult(serviceKey, toolName);
          }
          attempt = yield* attemptToolCallWithSession({
            connectionId: connection.id,
            serverUrl: connection.serverUrl,
            toolName,
            arguments: toolArguments,
            auth: { accessToken: refreshed.success.accessToken },
          });
        }
        if (attempt.tag === "unauthorized") {
          yield* markSignInExpired(connection.id);
          return signInRequiredResult(serviceKey, toolName);
        }
        return attempt.tag === "ok" ? okResult(attempt.result) : unreachableResult();
      });

      const refreshConnection: BotMcpConnectionsService["Service"]["refreshConnection"] = Effect.fn(
        "BotMcpConnectionsService.refreshConnection",
      )(function* ({ connectionId, bearerToken, headers }) {
        const row = yield* requireConnection(connectionId);
        sessionIds.delete(connectionId);
        sessionlessConnections.delete(connectionId);
        const validated = yield* validateRemoteUrl(row.serverUrl).pipe(
          Effect.mapError(
            () =>
              new BotMcpConnectionInputError({
                operation: "refresh",
                reason: "URL is not allowed",
              }),
          ),
        );
        const stored = yield* credentials.get(connectionId);
        const existingMetadata = yield* decodeMetadata(row.authMetadataJson);
        const replacement =
          bearerToken === undefined && headers === undefined
            ? null
            : yield* resolveStaticAuthInput({ operation: "refresh", bearerToken, headers });
        const existingStatic =
          stored !== null && BotMcpCredentialStore.credentialAuthKind(stored) === "static"
            ? stored
            : null;

        let auth: McpRequestAuth = {};
        let authMode: BotMcpAuthMode;
        if (replacement !== null) {
          auth = replacement.auth;
          authMode = replacement.authMode;
        } else if (existingStatic !== null) {
          auth = staticAuthFromCredentials(existingStatic);
          authMode = existingStatic.accessToken.length > 0 ? "bearer" : "headers";
        } else if (stored !== null) {
          const loaded = yield* Effect.result(usableCredentials(connectionId, false));
          if (Result.isFailure(loaded)) {
            if (loaded.failure._tag === "BotMcpCredentialStoreError") return yield* loaded.failure;
            yield* markSignInExpired(connectionId);
            return yield* connectionFromRow(yield* requireConnection(connectionId));
          }
          auth = { accessToken: loaded.success.accessToken };
          authMode = "oauth";
        } else {
          authMode =
            existingMetadata.authMode ?? (existingMetadata.issuer === undefined ? "none" : "oauth");
        }

        const probe = yield* probeConnection(validated, { auth, authMode });
        const now = yield* nowIso;
        // A successful OAuth re-probe only reports the auth mode, so keep the discovered endpoints
        // that a later sign-in card needs; replacing with static auth deliberately drops them.
        const nextMetadata =
          replacement === null
            ? { ...existingMetadata, ...probe.authMetadata }
            : probe.authMetadata;
        yield* sql`
          UPDATE bot_mcp_connections
          SET state = ${probe.state}, tools_json = ${JSON.stringify(probe.tools)},
            auth_metadata_json = ${JSON.stringify(nextMetadata)},
            last_connected_at = ${probe.state === "connected" ? now : row.lastConnectedAt},
            last_error = ${probe.lastError}, updated_at = ${now}
          WHERE id = ${connectionId}
        `.pipe(Effect.mapError(asStoreError("refresh connection")));
        if (replacement !== null) {
          yield* credentials.setStatic(connectionId, {
            ...(replacement.bearerToken === undefined
              ? {}
              : { bearerToken: replacement.bearerToken }),
            ...(replacement.headers === undefined ? {} : { headers: replacement.headers }),
          });
          // A waiting OAuth card would otherwise overwrite the operator's static credentials.
          registrationSecrets.delete(connectionId);
          yield* expireWaitingCardsForConnection(connectionId, now);
        }
        if (probe.state === "needs_sign_in" && probe.clientSecret != null) {
          registrationSecrets.set(connectionId, probe.clientSecret);
        }
        if (probe.sessionId !== undefined) sessionIds.set(connectionId, probe.sessionId);
        return yield* connectionFromRow(yield* requireConnection(connectionId));
      });

      // A newly constructed service has lost every in-memory OAuth flow, so persisted waiting
      // cards from a previous process can never finish and must become visibly expired.
      const startupNow = yield* nowIso;
      const staleWaiting = yield* sql<{ id: string }>`
        SELECT id FROM bot_sign_in_cards WHERE state = 'waiting'
      `.pipe(Effect.mapError(asStoreError("expire restarted sign-in cards")));
      for (const row of staleWaiting) {
        yield* updateCard({ cardId: row.id, state: "expired", completedAt: startupNow });
      }

      const finishSignInByCallbackUrl: BotMcpConnectionsService["Service"]["finishSignInByCallbackUrl"] =
        Effect.fn("BotMcpConnectionsService.finishSignInByCallbackUrl")(function* ({
          callbackUrl,
        }) {
          let stateParam: string | null = null;
          try {
            stateParam = new URL(callbackUrl).searchParams.get("state");
          } catch {
            return yield* new BotMcpSignInCallbackError({ cardId: "unknown" });
          }
          if (stateParam === null || stateParam.length === 0) {
            return yield* new BotMcpSignInCallbackError({ cardId: "unknown" });
          }
          const stateBytes = Buffer.from(stateParam, "utf8");
          let matchedCardId: BotSignInCardId | null = null;
          for (const [cardId, flow] of pendingFlows.entries()) {
            const expectedBytes = Buffer.from(flow.state, "utf8");
            if (
              expectedBytes.length === stateBytes.length &&
              NodeCrypto.timingSafeEqual(expectedBytes, stateBytes)
            ) {
              matchedCardId = BotSignInCardId.make(cardId);
              break;
            }
          }
          if (matchedCardId === null) {
            return yield* new BotMcpSignInCallbackError({ cardId: "unknown" });
          }
          return yield* finishSignIn({ cardId: matchedCardId, callbackUrl });
        });

      return BotMcpConnectionsService.of({
        addConnection,
        refreshConnection,
        listConnections,
        removeConnection,
        setBotSwitch,
        startSignIn,
        openSignIn,
        finishSignIn,
        finishSignInByCallbackUrl,
        cancelSignIn,
        restartSignIn,
        expireStaleCards,
        listSignInCards,
        searchToolsForBot,
        callToolForBot,
      });
    }),
  );
