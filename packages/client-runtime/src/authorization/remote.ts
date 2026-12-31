import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
  type AuthClientPresentationMetadata,
  type AuthEnvironmentScope,
  type AuthWebSocketTicketResult,
  type AuthWebSocketTicketUse,
} from "@t3tools/contracts/auth";
import type { ClientConnectionMethod } from "@t3tools/contracts/baseSchemas";
import { encodeOAuthScope } from "@t3tools/shared/oauthScope";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import {
  executeEnvironmentHttpRequest,
  hedgeIdempotentRequest,
  makeEnvironmentHttpApiGroupClient,
  RemoteEnvironmentAuthUndeclaredStatusError,
  type RemoteEnvironmentRequestError,
} from "../rpc/http.ts";

export { RemoteEnvironmentAuthUndeclaredStatusError } from "../rpc/http.ts";
export type RemoteEnvironmentAuthError = RemoteEnvironmentRequestError;

const DEFAULT_REMOTE_REQUEST_TIMEOUT_MS = 10_000;
const isUndeclaredStatusError = Schema.is(RemoteEnvironmentAuthUndeclaredStatusError);

const clientMetadataTokenExchangeFields = (
  clientMetadata: AuthClientPresentationMetadata | undefined,
) => {
  const displayOs = clientMetadata?.os;
  return {
    ...(clientMetadata?.label ? { client_label: clientMetadata.label } : {}),
    ...(clientMetadata?.deviceType ? { client_device_type: clientMetadata.deviceType } : {}),
    ...(displayOs && displayOs !== "unknown" && displayOs !== "other"
      ? { client_os: displayOs }
      : {}),
  };
};

const CLIENT_ANALYTICS_PARAMS = [
  "clientSurface",
  "clientAppVersion",
  "clientDeviceType",
  "clientOs",
  "clientWebDeployment",
  "clientBrowser",
  "clientOsMajorVersion",
  "clientDeviceModel",
  "connectionMethod",
  "clientLabs",
  "clientOwner",
  "clientDevice",
] as const;

/** Only analytics uses these fields. A remote host can have a different telemetry level. */
export const appendClientAnalyticsParams = Effect.fnUntraced(function* (
  url: URL,
  clientMetadata: AuthClientPresentationMetadata | undefined,
  connectionMethod?: ClientConnectionMethod,
) {
  const analytics = yield* ClientCapabilities.AnalyticsDevice;
  if (analytics.enabled?.() === false) return;
  const set = (name: (typeof CLIENT_ANALYTICS_PARAMS)[number], value: string) =>
    url.searchParams.set(name, value);
  const session = yield* Effect.serviceOption(ClientCapabilities.CloudSession);
  const account = Option.isSome(session) ? yield* session.value.identity : Option.none();
  const device = yield* analytics.id;
  // The user may have turned telemetry off while the device read secure storage.
  if (analytics.enabled?.() === false) return;

  if (clientMetadata?.surface) {
    set("clientSurface", clientMetadata.surface);
  }
  if (clientMetadata?.appVersion) {
    set("clientAppVersion", clientMetadata.appVersion);
  }
  if (clientMetadata?.deviceType) {
    const deviceType =
      clientMetadata.deviceType === "mobile"
        ? "phone"
        : clientMetadata.deviceType === "desktop" || clientMetadata.deviceType === "tablet"
          ? clientMetadata.deviceType
          : "unknown";
    set("clientDeviceType", deviceType);
  }
  if (clientMetadata?.os) {
    set("clientOs", clientMetadata.os);
  }
  if (clientMetadata?.surface === "web") {
    if (clientMetadata.webDeployment) {
      set("clientWebDeployment", clientMetadata.webDeployment);
    }
    if (clientMetadata.browser) {
      set("clientBrowser", clientMetadata.browser);
    }
  }
  if (clientMetadata?.surface === "mobile") {
    if (clientMetadata.osMajorVersion !== undefined) {
      set("clientOsMajorVersion", String(clientMetadata.osMajorVersion));
    }
    if (clientMetadata.deviceModel) {
      set("clientDeviceModel", clientMetadata.deviceModel);
    }
  }
  if (connectionMethod) {
    set("connectionMethod", connectionMethod);
  }
  const labs = analytics.labs?.() ?? [];
  if (labs.length > 0) {
    set("clientLabs", labs.join(","));
  }
  if (Option.isSome(account)) {
    set("clientOwner", hashTelemetryId(account.value.accountId));
  }
  if (Option.isSome(device)) {
    set("clientDevice", hashTelemetryId(device.value));
  }
});

/**
 * A socket URL as this device's telemetry level allows it now. The level can drop between the
 * time the URL is built and the time the socket opens.
 */
export const currentClientAnalyticsParams = Effect.fnUntraced(function* (socketUrl: string) {
  const analytics = yield* ClientCapabilities.AnalyticsDevice;
  const url = new URL(socketUrl);
  if (analytics.enabled?.() === false) {
    for (const name of CLIENT_ANALYTICS_PARAMS) url.searchParams.delete(name);
  } else {
    // The toggles can change after the URL is built, so the list is the current one.
    const labs = analytics.labs?.() ?? [];
    if (labs.length > 0) url.searchParams.set("clientLabs", labs.join(","));
    else url.searchParams.delete("clientLabs");
  }
  return url.toString();
});

export const exchangeRemoteDpopAccessToken = Effect.fn(
  "clientRuntime.authorization.exchangeRemoteDpopAccessToken",
)(function* (input: {
  readonly httpBaseUrl: string;
  readonly credential: string;
  /** An access token renews its own session on hosts that advertise `accessTokenRenewal`. */
  readonly credentialType?: typeof AuthEnvironmentBootstrapTokenType | typeof AuthAccessTokenType;
  /** The account sign-in a new T3 Connect session comes from. */
  readonly accountSession?: string;
  /** Proves that sign-in is live. Only for renewing a T3 Connect session, and only over HTTPS. */
  readonly accountToken?: string;
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly clientMetadata?: AuthClientPresentationMetadata;
  readonly dpopProof: string;
  readonly websocketTicketUse?: "rpc";
  readonly timeoutMs?: number;
}) {
  const client = yield* makeEnvironmentHttpApiGroupClient(input.httpBaseUrl, "auth");
  const response = yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(input.httpBaseUrl, "/oauth/token"),
    input.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
    client.token({
      headers: { dpop: input.dpopProof },
      payload: {
        grant_type: AuthTokenExchangeGrantType,
        subject_token: input.credential,
        subject_token_type: input.credentialType ?? AuthEnvironmentBootstrapTokenType,
        requested_token_type: AuthAccessTokenType,
        ...(input.accountSession === undefined ? {} : { account_session: input.accountSession }),
        ...(input.accountToken === undefined ? {} : { account_token: input.accountToken }),
        ...(input.scopes ? { scope: encodeOAuthScope(input.scopes) } : {}),
        ...(input.websocketTicketUse === undefined
          ? {}
          : { websocket_ticket_use: input.websocketTicketUse }),
        ...clientMetadataTokenExchangeFields(input.clientMetadata),
      },
    }),
  );
  return response;
});

export const bootstrapRemoteBearerSession = Effect.fn(
  "clientRuntime.authorization.bootstrapRemoteBearerSession",
)(function* (input: {
  readonly httpBaseUrl: string;
  readonly credential: string;
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly clientMetadata?: AuthClientPresentationMetadata;
  readonly timeoutMs?: number;
}) {
  const client = yield* makeEnvironmentHttpApiGroupClient(input.httpBaseUrl, "auth");
  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(input.httpBaseUrl, "/oauth/token"),
    input.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
    client.token({
      headers: {},
      payload: {
        grant_type: AuthTokenExchangeGrantType,
        subject_token: input.credential,
        subject_token_type: AuthEnvironmentBootstrapTokenType,
        requested_token_type: AuthAccessTokenType,
        ...(input.scopes ? { scope: encodeOAuthScope(input.scopes) } : {}),
        ...clientMetadataTokenExchangeFields(input.clientMetadata),
      },
    }),
  );
});

export const fetchRemoteSessionState = Effect.fn(
  "clientRuntime.authorization.fetchRemoteSessionState",
)(function* (input: {
  readonly httpBaseUrl: string;
  readonly bearerToken: string;
  readonly timeoutMs?: number;
}) {
  const client = yield* makeEnvironmentHttpApiGroupClient(input.httpBaseUrl, "auth");
  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(input.httpBaseUrl, "/api/auth/session"),
    input.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
    client.session({
      headers: {
        authorization: `Bearer ${input.bearerToken}`,
      },
    }),
  );
});

const webSocketTicketPath = (use: AuthWebSocketTicketUse | undefined) =>
  use === undefined ? "/api/auth/websocket-ticket" : `/api/auth/websocket-ticket/${use}`;

/**
 * A server that predates ticket audiences has no `/:use` route and answers 404.
 * Its tickets are the unbound kind it always issued, so the bare path is the
 * right request there, not an error.
 */
export const issueWebSocketTicketWithFallback = <E, R>(
  use: AuthWebSocketTicketUse | undefined,
  issue: (
    use: AuthWebSocketTicketUse | undefined,
  ) => Effect.Effect<AuthWebSocketTicketResult, E, R>,
  canFallBack = true,
) =>
  use === undefined || !canFallBack
    ? issue(use)
    : issue(use).pipe(
        Effect.catchIf(
          (error) => isUndeclaredStatusError(error) && error.status === 404,
          () => issue(undefined),
        ),
      );

export const issueRemoteWebSocketTicket = Effect.fn(
  "clientRuntime.authorization.issueRemoteWebSocketTicket",
)(function* (input: {
  readonly httpBaseUrl: string;
  readonly bearerToken: string;
  readonly use?: AuthWebSocketTicketUse;
  readonly timeoutMs?: number;
}) {
  const client = yield* makeEnvironmentHttpApiGroupClient(input.httpBaseUrl, "auth");
  const headers = { authorization: `Bearer ${input.bearerToken}` };
  return yield* issueWebSocketTicketWithFallback(input.use, (use) =>
    executeEnvironmentHttpRequest(
      environmentEndpointUrl(input.httpBaseUrl, webSocketTicketPath(use)),
      input.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
      // Bearer tickets are stateless and short-lived, so an unused duplicate is harmless.
      // DPoP tickets are not hedged: the server rejects a replayed proof.
      hedgeIdempotentRequest(
        use === undefined
          ? client.webSocketTicket({ headers })
          : client.webSocketTicketFor({ headers, params: { use } }),
      ),
    ),
  );
});

export const issueRemoteDpopWebSocketTicket = Effect.fn(
  "clientRuntime.authorization.issueRemoteDpopWebSocketTicket",
)(function* <E = never>(input: {
  readonly httpBaseUrl: string;
  readonly accessToken: string;
  readonly dpopProof: string;
  readonly use?: AuthWebSocketTicketUse;
  /** Proof for the bare path, used only when the server lacks the `/:use` route. */
  readonly fallbackProof?: Effect.Effect<string, E>;
  readonly timeoutMs?: number;
}) {
  const client = yield* makeEnvironmentHttpApiGroupClient(input.httpBaseUrl, "auth");
  const fallbackProof = input.fallbackProof;
  return yield* issueWebSocketTicketWithFallback(
    input.use,
    (use) =>
      Effect.gen(function* () {
        // The proof names the path it signs, so the fallback request needs its own.
        const dpopProof =
          use === input.use || fallbackProof === undefined ? input.dpopProof : yield* fallbackProof;
        const headers = { authorization: `DPoP ${input.accessToken}`, dpop: dpopProof };
        return yield* executeEnvironmentHttpRequest(
          environmentEndpointUrl(input.httpBaseUrl, webSocketTicketPath(use)),
          input.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
          use === undefined
            ? client.webSocketTicket({ headers })
            : client.webSocketTicketFor({ headers, params: { use } }),
        );
      }),
    fallbackProof !== undefined,
  );
});

export function rpcSocketUrl(wsBaseUrl: string): URL {
  const url = new URL(wsBaseUrl);
  if (url.pathname === "" || url.pathname === "/") {
    url.pathname = "/ws";
  }
  return url;
}

export const resolveDirectBearerWebSocketConnection = Effect.fn(
  "clientRuntime.authorization.resolveDirectBearerWebSocketConnection",
)(function* (input: {
  readonly wsBaseUrl: string;
  readonly bearerToken: string;
  readonly clientMetadata?: AuthClientPresentationMetadata;
  readonly connectionMethod?: ClientConnectionMethod;
}) {
  const url = rpcSocketUrl(input.wsBaseUrl);
  yield* appendClientAnalyticsParams(url, input.clientMetadata, input.connectionMethod);
  return {
    socketUrl: url.toString(),
    socketHeaders: { authorization: `Bearer ${input.bearerToken}` },
  };
});

/** The HTTP request a server sees for an upgrade, which is what a DPoP proof signs. */
const upgradeRequestUrl = (url: URL) =>
  `${url.protocol === "wss:" ? "https:" : "http:"}//${url.host}${url.pathname}`;

/** Where a direct socket opens, without any credential. */
export const directWebSocketUrl = Effect.fnUntraced(function* (input: {
  readonly wsBaseUrl: string;
  readonly clientMetadata?: AuthClientPresentationMetadata;
}) {
  const url = rpcSocketUrl(input.wsBaseUrl);
  yield* appendClientAnalyticsParams(url, input.clientMetadata, "direct");
  return url;
});

/**
 * Where the socket can set headers, a DPoP client authenticates the upgrade as
 * it does any HTTP request, without waiting for a ticket.
 */
export const resolveDirectDpopWebSocketConnection = Effect.fn(
  "clientRuntime.authorization.resolveDirectDpopWebSocketConnection",
)(function* <E>(input: {
  readonly url: URL;
  readonly accessToken: string;
  readonly createProof: (input: {
    readonly method: "GET";
    readonly url: string;
    readonly accessToken: string;
  }) => Effect.Effect<string, E>;
}) {
  const upgradeProof = yield* input.createProof({
    method: "GET",
    url: upgradeRequestUrl(input.url),
    accessToken: input.accessToken,
  });
  return {
    socketUrl: input.url.toString(),
    socketHeaders: { authorization: `DPoP ${input.accessToken}`, dpop: upgradeProof },
  };
});

export const resolveRemoteWebSocketConnectionUrl = Effect.fn(
  "clientRuntime.authorization.resolveRemoteWebSocketConnectionUrl",
)(function* (input: {
  readonly wsBaseUrl: string;
  readonly httpBaseUrl: string;
  readonly bearerToken: string;
  readonly clientMetadata?: AuthClientPresentationMetadata;
  readonly connectionMethod?: ClientConnectionMethod;
  readonly timeoutMs?: number;
}) {
  const issued = yield* issueRemoteWebSocketTicket({
    httpBaseUrl: input.httpBaseUrl,
    bearerToken: input.bearerToken,
    use: "rpc",
    ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
  });

  const url = rpcSocketUrl(input.wsBaseUrl);
  url.searchParams.set("wsTicket", Redacted.value(issued.ticket));
  yield* appendClientAnalyticsParams(url, input.clientMetadata, input.connectionMethod);
  return url.toString();
});

/**
 * A DPoP client's RPC ticket is bound to its key, so the upgrade carries a
 * fresh proof too. A WebSocket cannot set headers, so it rides in the `dpop` query
 * parameter and names the socket URL as the HTTP request the server sees.
 */
export const buildRemoteDpopWebSocketConnectionUrl = Effect.fn(
  "clientRuntime.authorization.buildRemoteDpopWebSocketConnectionUrl",
)(function* <E>(input: {
  readonly wsBaseUrl: string;
  readonly ticket: AuthWebSocketTicketResult["ticket"];
  readonly createProof: (input: {
    readonly method: "GET";
    readonly url: string;
    readonly accessToken: string;
  }) => Effect.Effect<string, E>;
  readonly clientMetadata?: AuthClientPresentationMetadata;
  readonly connectionMethod?: ClientConnectionMethod;
}) {
  const url = rpcSocketUrl(input.wsBaseUrl);
  const ticket = Redacted.value(input.ticket);
  const upgradeProof = yield* input.createProof({
    method: "GET",
    url: upgradeRequestUrl(url),
    accessToken: ticket,
  });
  url.searchParams.set("wsTicket", ticket);
  url.searchParams.set("dpop", upgradeProof);
  yield* appendClientAnalyticsParams(url, input.clientMetadata, input.connectionMethod);
  return url.toString();
});

export const resolveRemoteDpopWebSocketConnectionUrl = Effect.fn(
  "clientRuntime.authorization.resolveRemoteDpopWebSocketConnectionUrl",
)(function* <E>(input: {
  readonly wsBaseUrl: string;
  readonly httpBaseUrl: string;
  readonly accessToken: string;
  readonly createProof: (input: {
    readonly method: "GET" | "POST";
    readonly url: string;
    readonly accessToken: string;
  }) => Effect.Effect<string, E>;
  readonly clientMetadata?: AuthClientPresentationMetadata;
  readonly connectionMethod?: ClientConnectionMethod;
  readonly timeoutMs?: number;
}) {
  const ticketProof = yield* input.createProof({
    method: "POST",
    url: environmentEndpointUrl(input.httpBaseUrl, webSocketTicketPath("rpc")),
    accessToken: input.accessToken,
  });
  const issued = yield* issueRemoteDpopWebSocketTicket({
    httpBaseUrl: input.httpBaseUrl,
    accessToken: input.accessToken,
    dpopProof: ticketProof,
    use: "rpc",
    fallbackProof: Effect.suspend(() =>
      input.createProof({
        method: "POST",
        url: environmentEndpointUrl(input.httpBaseUrl, webSocketTicketPath(undefined)),
        accessToken: input.accessToken,
      }),
    ),
    ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
  });
  return yield* buildRemoteDpopWebSocketConnectionUrl({
    wsBaseUrl: input.wsBaseUrl,
    ticket: issued.ticket,
    createProof: input.createProof,
    ...(input.clientMetadata === undefined ? {} : { clientMetadata: input.clientMetadata }),
    ...(input.connectionMethod === undefined ? {} : { connectionMethod: input.connectionMethod }),
  });
});
