import { CabriCodeAdminApi } from "@t3tools/contracts/cabricodeAdmin";
import { CabriCodeAuthError } from "@t3tools/contracts/cabricodeCloud";
import { createAuthClient } from "better-auth/react";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

const authClient = createAuthClient({ baseURL: `${window.location.origin}/api/auth` });

/** The admin API takes no cookie, so a page on another origin cannot act as the signed-in user. */
const sessionJwt = Effect.promise(() => authClient.$fetch<{ token: string }>("/token")).pipe(
  Effect.flatMap(({ data, error }) =>
    data
      ? Effect.succeed(data.token)
      : Effect.fail(
          new CabriCodeAuthError({
            detail:
              error.status === 401
                ? "Sign in to continue."
                : "The CabriCode server did not answer.",
          }),
        ),
  ),
);

const makeClient = (token: string) =>
  HttpApiClient.make(CabriCodeAdminApi, {
    baseUrl: window.location.origin,
    transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
  });
type AdminClient = Effect.Success<ReturnType<typeof makeClient>>;

/**
 * Runs one admin call as a query or mutation function; it rejects with the API's typed error.
 * shortcut: mints a JWT per call; cache it once a page makes enough calls to notice.
 */
export const callAdmin = <A, E>(
  call: (client: AdminClient) => Effect.Effect<A, E>,
  signal?: AbortSignal,
): Promise<A> =>
  sessionJwt.pipe(
    Effect.flatMap(makeClient),
    Effect.flatMap(call),
    Effect.provide(FetchHttpClient.layer),
    (effect) => Effect.runPromise(effect, signal && { signal }),
  );
