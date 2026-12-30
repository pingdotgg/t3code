/** Calls to the CabriCode cloud as the signed-in person. */
import { CabriCodeAuthError, CabriCodeCloudApi } from "@t3tools/contracts/cabricodeCloud";
import { CabriCodeSignInApi } from "@t3tools/contracts/cabricodeSignIn";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import { ManagedRelayUrlInvalidError } from "../relay/managedRelay.ts";
import type { ManagedRelaySession } from "../relay/managedRelayState.ts";

const clientOptions = Effect.fnUntraced(function* (relayUrl: string, token: string | null) {
  const baseUrl = normalizeSecureRelayUrl(relayUrl);
  if (baseUrl === null) return yield* new ManagedRelayUrlInvalidError({ relayUrl });
  return {
    baseUrl,
    ...(token === null
      ? {}
      : { transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)) }),
  };
});

export const makeCloudClient = (relayUrl: string, token: string | null) =>
  clientOptions(relayUrl, token).pipe(
    Effect.flatMap((options) => HttpApiClient.make(CabriCodeCloudApi, options)),
  );

export const makeSignInClient = (relayUrl: string, token: string) =>
  clientOptions(relayUrl, token).pipe(
    Effect.flatMap((options) => HttpApiClient.make(CabriCodeSignInApi, options)),
  );

export const signedInTarget = Effect.fnUntraced(function* (
  relayUrl: string,
  session: ManagedRelaySession | null,
) {
  const token = session && (yield* session.readClerkToken());
  if (!token) return yield* new CabriCodeAuthError({ detail: "Sign in to CabriCode Cloud." });
  return { relayUrl, sessionJwt: token };
});
