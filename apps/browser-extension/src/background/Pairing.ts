import {
  exchangeRemoteDpopAccessToken,
  issueRemoteDpopWebSocketTicket,
} from "@t3tools/client-runtime/authorization";
import {
  environmentEndpointUrl,
  fetchRemoteEnvironmentDescriptor,
} from "@t3tools/client-runtime/environment";
import {
  AuthAccessTokenType,
  AuthBrowserHostServeScope,
  EXTERNAL_BROWSER_WS_ROUTE,
} from "@t3tools/contracts";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { resolveRemotePairingTarget } from "@t3tools/shared/remote";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { Dpop } from "./Dpop.ts";
import type { PairedEnvironment } from "./WorkerState.ts";

/** A token this close to its end is renewed before it is used. */
export const RENEW_BEFORE_EXPIRY_MS = 5 * 60_000;

export class PairingError extends Schema.TaggedError<PairingError>()("PairingError", {
  message: Schema.String,
  /** The environment refused the credential itself, so trying again cannot help. */
  refused: Schema.Boolean,
  cause: Schema.optional(Schema.Defect()),
}) {}

const fromRequestError = (error: { readonly _tag: string; readonly message: string }) =>
  new PairingError({
    message: error.message,
    refused:
      error._tag === "EnvironmentAuthInvalidError" ||
      error._tag === "EnvironmentScopeRequiredError" ||
      error._tag === "EnvironmentOperationForbiddenError",
    cause: error,
  });

/** A proof from this browser's key; failing to make one is not the environment's refusal. */
const proof = Effect.fnUntraced(function* (input: Parameters<Dpop["Service"]["createProof"]>[0]) {
  const dpop = yield* Dpop;
  return yield* dpop
    .createProof(input)
    .pipe(
      Effect.mapError(
        (cause) => new PairingError({ message: cause.message, refused: false, cause }),
      ),
    );
});

const tokenUrl = (httpBaseUrl: string) => environmentEndpointUrl(httpBaseUrl, "/oauth/token");

/** Trades a pairing link's one-time credential for a session that may only serve previews. */
export const pair = Effect.fn("Pairing.pair")(function* (input: {
  readonly link: string;
  readonly clientLabel: string;
  readonly os: string;
}) {
  const target = yield* Effect.try({
    try: () => resolveRemotePairingTarget({ pairingUrl: input.link }),
    catch: (cause) =>
      new PairingError({
        message: cause instanceof Error ? cause.message : "That is not a pairing link.",
        refused: true,
        cause,
      }),
  });
  // Asked first, so the one-time credential is never sent to something that is not T3 Code.
  const descriptor = yield* fetchRemoteEnvironmentDescriptor({
    httpBaseUrl: target.httpBaseUrl,
  }).pipe(Effect.mapError(fromRequestError));
  const access = yield* exchangeRemoteDpopAccessToken({
    httpBaseUrl: target.httpBaseUrl,
    credential: target.credential,
    scopes: [AuthBrowserHostServeScope],
    clientMetadata: { label: input.clientLabel, deviceType: "desktop", os: input.os },
    dpopProof: yield* proof({ method: "POST", url: tokenUrl(target.httpBaseUrl) }),
  }).pipe(Effect.mapError(fromRequestError));
  return {
    environmentId: descriptor.environmentId,
    label: descriptor.label,
    httpBaseUrl: target.httpBaseUrl,
    wsBaseUrl: target.wsBaseUrl,
    accessToken: access.access_token,
    expiresAtMs: (yield* Clock.currentTimeMillis) + access.expires_in * 1_000,
    enabled: true,
    revoked: false,
    loopbackShared: isLocalLoopbackHost(new URL(target.httpBaseUrl).hostname),
    allowedOrigins: [],
  } satisfies PairedEnvironment;
});

/** The environment's token, renewed when it is about to end. */
export const renew = Effect.fn("Pairing.renew")(function* (environment: PairedEnvironment) {
  const now = yield* Clock.currentTimeMillis;
  if (environment.expiresAtMs - RENEW_BEFORE_EXPIRY_MS > now) return environment;
  const access = yield* exchangeRemoteDpopAccessToken({
    httpBaseUrl: environment.httpBaseUrl,
    credential: environment.accessToken,
    credentialType: AuthAccessTokenType,
    dpopProof: yield* proof({ method: "POST", url: tokenUrl(environment.httpBaseUrl) }),
  }).pipe(Effect.mapError(fromRequestError));
  return {
    ...environment,
    accessToken: access.access_token,
    expiresAtMs: (yield* Clock.currentTimeMillis) + access.expires_in * 1_000,
  } satisfies PairedEnvironment;
});

/**
 * The address of the environment's browser socket. A WebSocket cannot carry headers, so a
 * single-use ticket and a proof for it ride in the query.
 */
export const socketUrl = Effect.fn("Pairing.socketUrl")(function* (environment: PairedEnvironment) {
  const { accessToken, httpBaseUrl } = environment;
  const issued = yield* issueRemoteDpopWebSocketTicket({
    httpBaseUrl,
    accessToken,
    use: "browser-host",
    dpopProof: yield* proof({
      method: "POST",
      url: environmentEndpointUrl(httpBaseUrl, "/api/auth/websocket-ticket/browser-host"),
      accessToken,
    }),
  }).pipe(Effect.mapError(fromRequestError));
  const ticket = Redacted.value(issued.ticket);
  const url = new URL(environment.wsBaseUrl);
  url.pathname = EXTERNAL_BROWSER_WS_ROUTE;
  url.searchParams.set("wsTicket", ticket);
  url.searchParams.set(
    "dpop",
    yield* proof({
      method: "GET",
      url: environmentEndpointUrl(httpBaseUrl, EXTERNAL_BROWSER_WS_ROUTE),
      accessToken: ticket,
    }),
  );
  return url.toString();
});
