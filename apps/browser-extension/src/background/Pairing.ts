import {
  exchangeRemoteDpopAccessToken,
  issueRemoteDpopWebSocketTicket,
} from "@t3tools/client-runtime/authorization";
import {
  environmentEndpointUrl,
  fetchRemoteEnvironmentDescriptor,
} from "@t3tools/client-runtime/environment";
import { AuthAccessTokenType, AuthBrowserHostServeScope } from "@t3tools/contracts/auth";
import { EXTERNAL_BROWSER_WS_ROUTE } from "@t3tools/contracts/externalBrowser";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { resolveRemotePairingTarget } from "@t3tools/shared/remote";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as Dpop from "./Dpop.ts";
import type { PairedEnvironment } from "./WorkerState.ts";

/** A token this close to its end is renewed before it is used. */
export const RENEW_BEFORE_EXPIRY_MS = 5 * 60_000;

export class PairingError extends Schema.TaggedError<PairingError>()("PairingError", {
  message: Schema.String,
  /** The environment ended the session, so only pairing again can help. */
  revoked: Schema.Boolean,
  /**
   * The environment refused this request's credential or proof. A clock that jumped or a
   * proof seen twice does that to a session that is still good, so a new token is worth a try.
   */
  unauthorized: Schema.Boolean,
  cause: Schema.optional(Schema.Defect()),
}) {}

const failed = (message: string, cause: unknown) =>
  new PairingError({ message, revoked: false, unauthorized: false, cause });

const ENDED_SESSION: ReadonlyArray<unknown> = ["session_revoked", "session_expired"];

const fromRequestError = (error: {
  readonly _tag: string;
  readonly message: string;
  readonly credentialFailureReason?: unknown;
}) => {
  const unauthorized = error._tag === "EnvironmentAuthInvalidError";
  return new PairingError({
    message: error.message,
    revoked:
      (unauthorized && ENDED_SESSION.includes(error.credentialFailureReason)) ||
      error._tag === "EnvironmentScopeRequiredError" ||
      error._tag === "EnvironmentOperationForbiddenError",
    unauthorized,
    cause: error,
  });
};

/** A proof from this browser's key; failing to make one is not the environment's refusal. */
const proof = Effect.fnUntraced(function* (
  input: Parameters<Dpop.Dpop["Service"]["createProof"]>[0],
) {
  const dpop = yield* Dpop.Dpop;
  return yield* dpop
    .createProof(input)
    .pipe(Effect.mapError((cause) => failed(cause.message, cause)));
});

const tokenUrl = (httpBaseUrl: string) => environmentEndpointUrl(httpBaseUrl, "/oauth/token");

/** Trades a pairing link's one-time credential for a session that may only serve previews. */
export const pair = Effect.fn("Pairing.pair")(function* (input: {
  readonly link: string;
  readonly clientLabel: string;
  readonly os: string;
  /** The environments this browser is paired with. */
  readonly known: ReadonlyArray<PairedEnvironment>;
}) {
  const target = yield* Effect.try({
    try: () => resolveRemotePairingTarget({ pairingUrl: input.link }),
    catch: (cause) =>
      failed(cause instanceof Error ? cause.message : "That is not a pairing link.", cause),
  });
  // Asked first, so the one-time credential is never sent to something that is not T3 Code.
  const descriptor = yield* fetchRemoteEnvironmentDescriptor({
    httpBaseUrl: target.httpBaseUrl,
  }).pipe(Effect.mapError(fromRequestError));
  // An environment names itself, so a server can claim to be one the user already trusts.
  // What the user allowed belongs to the address they allowed it for: the same name from
  // another address is refused, before it is given a credential or takes the other's place.
  const origin = new URL(target.httpBaseUrl).origin;
  const previous = input.known.find((known) => known.environmentId === descriptor.environmentId);
  if (previous !== undefined && new URL(previous.httpBaseUrl).origin !== origin) {
    return yield* failed(
      `This browser is already paired with "${previous.label}" at ${new URL(previous.httpBaseUrl).origin}, and ${origin} says it is the same environment. If it moved, remove it here first, then pair again.`,
      undefined,
    );
  }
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
    // Pairing again keeps what the user chose for this environment at this address.
    localNetwork:
      previous?.localNetwork ?? isLocalLoopbackHost(new URL(target.httpBaseUrl).hostname),
    allowedOrigins: previous?.allowedOrigins ?? [],
  } satisfies PairedEnvironment;
});

/** The environment's token, renewed when it is about to end, or now when `force` is set. */
export const renew = Effect.fn("Pairing.renew")(function* (
  environment: PairedEnvironment,
  force = false,
) {
  const now = yield* Clock.currentTimeMillis;
  if (!force && environment.expiresAtMs - RENEW_BEFORE_EXPIRY_MS > now) return environment;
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
