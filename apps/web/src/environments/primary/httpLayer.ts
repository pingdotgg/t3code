import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";

import { randomUUID } from "../../lib/utils";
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

function parseUrl(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

// The session endpoint answers an expired bearer with 200 authenticated:false, not 401.
// Reading the body here is safe: the response caches it for the caller.
const isRejected = (response: HttpClientResponse.HttpClientResponse) =>
  response.status === 401
    ? Effect.succeed(true)
    : response.status === 200 &&
        parseUrl(response.request.url)?.pathname.endsWith("/api/auth/session")
      ? response.json.pipe(
          Effect.map(
            (body) =>
              typeof body === "object" &&
              body !== null &&
              "authenticated" in body &&
              body.authenticated === false,
          ),
          Effect.orElseSucceed(() => false),
        )
      : Effect.succeed(false);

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
          if (!bearerToken || request.body._tag === "Stream" || !(yield* isRejected(response))) {
            return response;
          }
          const refreshedToken = yield* loadBearerToken(request, () =>
            refreshDesktopPrimaryBearerToken(bearerToken),
          );
          if (!refreshedToken || refreshedToken === bearerToken) {
            return response;
          }
          return yield* client.execute(HttpClientRequest.bearerToken(request, refreshedToken));
        }),
      ),
    Effect.succeed,
  );
}

let desktopPrimaryBearerHandle: { readonly value: string; readonly origin: string } | undefined;

// Connection state holds this per-renderer reference instead of the desktop primary bearer, so a
// refreshed token never leaves a stale copy behind. Only requests to the bound origin expand it.
export function bindDesktopPrimaryBearerHandle(httpBaseUrl: string): string {
  desktopPrimaryBearerHandle = {
    value: desktopPrimaryBearerHandle?.value ?? randomUUID(),
    origin: new URL(httpBaseUrl).origin,
  };
  return desktopPrimaryBearerHandle.value;
}

function withDesktopPrimaryBearerHandle(client: HttpClient.HttpClient): HttpClient.HttpClient {
  const primary = withPrimaryBearerToken(client);
  return HttpClient.makeWith(
    (requestEffect: Effect.Effect<HttpClientRequest.HttpClientRequest>) =>
      Effect.flatMap(requestEffect, (request) => {
        const handle = desktopPrimaryBearerHandle;
        if (handle === undefined || request.headers.authorization !== `Bearer ${handle.value}`) {
          return client.execute(request);
        }
        const unauthorized = HttpClientRequest.removeHeader(request, "authorization");
        return parseUrl(request.url)?.origin === handle.origin
          ? primary.execute(unauthorized)
          : client.execute(unauthorized);
      }),
    Effect.succeed,
  );
}

export const layerWithDesktopPrimaryBearerHandle = (
  fetch: Parameters<typeof layerRemoteHttpClient>[0],
) =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.map(HttpClient.HttpClient, withDesktopPrimaryBearerHandle),
  ).pipe(Layer.provideMerge(layerRemoteHttpClient(fetch)));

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
