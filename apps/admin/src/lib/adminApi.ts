import { CabriCodeAdminApi } from "@t3tools/contracts/cabricodeAdmin";
import { CabriCodeSignInApi } from "@t3tools/contracts/cabricodeSignIn";
import {
  CabriCodeAuthError,
  CabriCodeCloudApi,
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  CabriCodeRateLimitError,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Schema from "effect/Schema";

import { authClient, currentUserId, recheckSession } from "./auth";

/** Well under the 15 minutes the server signs a token for. */
const TOKEN_REUSE_MS = 5 * 60_000;

class SessionTokenError extends Schema.TaggedError<SessionTokenError>()("SessionTokenError", {
  cause: Schema.Defect(),
}) {}

const isAuthError = Schema.is(CabriCodeAuthError);
const isAnswer = Schema.is(
  Schema.Union([
    CabriCodeAuthError,
    CabriCodeConflictError,
    CabriCodeForbiddenError,
    CabriCodeNotFoundError,
    CabriCodeRateLimitError,
    CabriCodeValidationError,
  ]),
);
export const isForbidden = Schema.is(CabriCodeForbiddenError);

/** The API's own words, or a plain sentence when it never answered. */
export const errorMessage = (error: unknown): string =>
  isAnswer(error) ? error.message : "The CabriCode server did not answer. Try again in a moment.";

let session:
  | {
      readonly userId: string | undefined;
      readonly reuseUntil: number;
      readonly token: Promise<string>;
    }
  | undefined;

const mintToken = async () => {
  const { data, error } = await authClient.$fetch<{ token: string }>("/token");
  if (data) return data.token;
  throw error.status === 401
    ? new CabriCodeAuthError({ detail: "Your session has ended. Sign in again." })
    : new SessionTokenError({ cause: error });
};

/** The admin API takes no cookie, so a page on another origin cannot act as the signed-in user. */
const sessionToken = Effect.gen(function* () {
  const now = yield* Clock.currentTimeMillis;
  const userId = currentUserId();
  if (session === undefined || session.userId !== userId || session.reuseUntil <= now) {
    session = { userId, reuseUntil: now + TOKEN_REUSE_MS, token: mintToken() };
  }
  const { token } = session;
  return yield* Effect.tryPromise({
    try: () => token,
    catch: (cause) => (isAuthError(cause) ? cause : new SessionTokenError({ cause })),
  });
}).pipe(Effect.tapError(() => forgetToken));

const forgetToken = Effect.sync(() => {
  session = undefined;
});

const withToken = (token: string) => ({
  baseUrl: window.location.origin,
  transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
});
const makeClient = (token: string) => HttpApiClient.make(CabriCodeAdminApi, withToken(token));
const makeSignInClient = (token: string) =>
  HttpApiClient.make(CabriCodeSignInApi, withToken(token));
type AdminClient = Effect.Success<ReturnType<typeof makeClient>>;
type SignInClient = Effect.Success<ReturnType<typeof makeSignInClient>>;

/** Needs no session: the sign-in page asks for it. */
export const listSignInProviders = (signal: AbortSignal) =>
  HttpApiClient.make(CabriCodeCloudApi, { baseUrl: window.location.origin }).pipe(
    Effect.flatMap((client) => client.ssoDiscovery.list()),
    Effect.provide(FetchHttpClient.layer),
    (effect) => Effect.runPromise(effect, { signal }),
  );

const run = <A, E>(
  call: (token: string) => Effect.Effect<A, E, HttpClient.HttpClient>,
  signal: AbortSignal | undefined,
): Promise<A> => {
  const attempt = sessionToken.pipe(Effect.flatMap(call));
  return attempt.pipe(
    // A token can stop working before it expires; a new one tells that from an ended session.
    Effect.catchIf(isAuthError, () => forgetToken.pipe(Effect.andThen(attempt))),
    Effect.tapError((error) => (isAuthError(error) ? Effect.sync(recheckSession) : Effect.void)),
    Effect.provide(FetchHttpClient.layer),
    (effect) => Effect.runPromise(effect, signal && { signal }),
  );
};

/** Runs one admin call as a query or mutation function; it rejects with the API's typed error. */
export const callAdmin = <A, E>(
  call: (client: AdminClient) => Effect.Effect<A, E>,
  signal?: AbortSignal,
): Promise<A> => run((token) => Effect.flatMap(makeClient(token), call), signal);

/** The same for what decides how people sign in. */
export const callSignInAdmin = <A, E>(
  call: (client: SignInClient) => Effect.Effect<A, E>,
  signal?: AbortSignal,
): Promise<A> => run((token) => Effect.flatMap(makeSignInClient(token), call), signal);
