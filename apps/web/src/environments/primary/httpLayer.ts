import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import { readDesktopPrimaryBearerToken, refreshDesktopPrimaryBearerToken } from "./desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "./target";

function isSameOriginBrowserPrimary(): boolean {
  if (
    typeof window === "undefined" ||
    window.desktopBridge !== undefined ||
    !window.location.origin.startsWith("http")
  ) {
    return false;
  }

  return new URL(resolvePrimaryEnvironmentHttpUrl("/")).origin === window.location.origin;
}

const CREDENTIAL_EXCHANGE_PATH = /\/(?:oauth\/token|api\/auth\/browser-session)(?:\?|$)/;

// Connect routes also answer 401 for a rejected relay credential, and credential exchanges for a
// bad pairing code. Refreshing then would replace a healthy session and close its socket.
const isBearerRejected = (response: HttpClientResponse.HttpClientResponse) =>
  response.status !== 401 || CREDENTIAL_EXCHANGE_PATH.test(response.request.url)
    ? Effect.succeed(false)
    : response.json.pipe(
        Effect.map(Predicate.isTagged("EnvironmentAuthInvalidError")),
        Effect.orElseSucceed(() => false),
      );

function withPrimaryBearerToken(client: HttpClient.HttpClient): HttpClient.HttpClient {
  const loadBearerToken = (
    request: HttpClientRequest.HttpClientRequest,
    load: () => Promise<string | null>,
  ) =>
    Effect.tryPromise({
      try: load,
      catch: (cause) =>
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request, cause }),
        }),
    });

  return HttpClient.makeWith(
    (requestEffect: Effect.Effect<HttpClientRequest.HttpClientRequest>) =>
      Effect.flatMap(requestEffect, (request) =>
        Effect.gen(function* () {
          const bearerToken = yield* loadBearerToken(request, readDesktopPrimaryBearerToken);
          const authorizedRequest = bearerToken
            ? HttpClientRequest.bearerToken(request, bearerToken)
            : request;
          const response = yield* client.execute(authorizedRequest);
          if (
            !bearerToken ||
            request.body._tag === "Stream" ||
            !(yield* isBearerRejected(response))
          ) {
            return response;
          }
          const refreshedToken = yield* loadBearerToken(request, () =>
            refreshDesktopPrimaryBearerToken(bearerToken),
          ).pipe(Effect.orElseSucceed(() => null));
          if (!refreshedToken || refreshedToken === bearerToken) {
            return response;
          }
          return yield* client.execute(HttpClientRequest.bearerToken(request, refreshedToken));
        }),
      ),
    Effect.succeed,
  );
}

export function layerForCurrentOrigin() {
  return Layer.unwrap(
    Effect.sync(() => {
      const layerBase = layerRemoteHttpClient(globalThis.fetch);
      if (isSameOriginBrowserPrimary()) {
        return Layer.merge(
          layerBase,
          Layer.succeed(FetchHttpClient.RequestInit, { credentials: "include" }),
        );
      }

      const layerBearerClient = Layer.effect(
        HttpClient.HttpClient,
        Effect.map(HttpClient.HttpClient, withPrimaryBearerToken),
      ).pipe(Layer.provide(layerBase));

      return Layer.merge(
        layerBearerClient,
        Layer.succeed(FetchHttpClient.RequestInit, { credentials: "omit" }),
      );
    }),
  );
}

export const layer = layerForCurrentOrigin();
