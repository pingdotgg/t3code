import {
  buildSshBridgeAssetPathPrefix,
  buildSshBridgePathPrefix,
  type EnvironmentId,
  SSH_BRIDGE_AUTH_HEADER,
  SSH_BRIDGE_AUTH_STATUS_HEADER,
  type SshBridgeId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { msg } from "gt-i18n";

import type { DeviceMediaTransport } from "../device/hubAccess.ts";
import { environmentEndpointUrl, joinUrlPath } from "../environment/endpoint.ts";
import { translatableDetail } from "../errors/translatable.ts";
import type * as RpcSession from "../rpc/session.ts";
import {
  type ConnectionAttemptError,
  ConnectionTransientError,
  type NoiseMediaOrigins,
  type PreparedBridgeAuth,
  type PreparedConnection,
} from "./model.ts";

export interface LiveSshBridgeHost {
  readonly prepared: PreparedConnection;
  readonly session: RpcSession.RpcSession;
}

/**
 * Resolves the live session and prepared connection of an SSH relay host A (`viaEnvironmentId`).
 * Provided by `EnvironmentRegistry`; defaults to unavailable when running resolver in isolation.
 */
export class SshBridgeHostGateway extends Context.Reference<{
  readonly getHost: (viaEnvironmentId: EnvironmentId) => Effect.Effect<LiveSshBridgeHost | null>;
}>("@t3tools/client-runtime/connection/bridgeHost/SshBridgeHostGateway", {
  defaultValue: () => ({
    getHost: () => Effect.succeed(null),
  }),
}) {}

export interface PreparedBridgeTransport {
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly isNoise: boolean;
  readonly httpClient: HttpClient.HttpClient;
  readonly browserMedia?: DeviceMediaTransport;
  readonly mediaOrigins?: NoiseMediaOrigins;
  readonly bridgeAuth: PreparedBridgeAuth;
}

export const resolveBridgeApiTicket = Effect.fn(
  "clientRuntime.connection.bridgeHost.resolveBridgeApiTicket",
)(function* (bridgeAuth: PreparedBridgeAuth | undefined): Effect.fn.Return<string | undefined> {
  if (bridgeAuth === undefined) return undefined;
  if (bridgeAuth.refreshTickets !== undefined) {
    const refreshed = yield* bridgeAuth.refreshTickets().pipe(Effect.option);
    if (Option.isSome(refreshed)) return refreshed.value.apiTicket;
  }
  return bridgeAuth.wsTicketParam;
});

export interface HostTransportIdentity {
  readonly key: string;
  readonly browserMedia: PreparedConnection["browserMedia"];
}

export const hostTransportIdentity = (
  prepared: Option.Option<PreparedConnection>,
  hasSession: boolean,
): HostTransportIdentity | null => {
  if (Option.isNone(prepared) || !hasSession) return null;
  const p = prepared.value;
  return {
    key: [
      p.transport ?? "direct",
      p.httpBaseUrl,
      p.mediaOrigins?.bridge ?? p.mediaOrigins?.device ?? "",
    ].join("|"),
    browserMedia: p.browserMedia,
  };
};

export const sameHostTransport = (
  a: HostTransportIdentity | null,
  b: HostTransportIdentity | null,
): boolean =>
  a === b || (a !== null && b !== null && a.key === b.key && a.browserMedia === b.browserMedia);

const TICKET_REFRESH_SKEW_MS = 45_000;

function prefixNoiseMediaUrl(url: string, bridgePrefix: string, scheme: "https:" | "wss:"): string {
  const parsed = new URL(url, `${scheme}//noise.invalid`);
  if (!parsed.pathname.startsWith(`${bridgePrefix}/`) && parsed.pathname !== bridgePrefix) {
    const cleanPath = parsed.pathname.startsWith("/") ? parsed.pathname : `/${parsed.pathname}`;
    parsed.pathname = `${bridgePrefix}${cleanPath}`;
  }
  parsed.protocol = scheme;
  parsed.host = "noise.invalid";
  return parsed.toString();
}

function makePrefixedBrowserMedia(
  media: DeviceMediaTransport,
  bridgeId: string,
): DeviceMediaTransport {
  const bridgePrefix = buildSshBridgePathPrefix(bridgeId);
  return {
    fetch: (url, init) => media.fetch(prefixNoiseMediaUrl(url, bridgePrefix, "https:"), init),
    openSocket: (url) => media.openSocket(prefixNoiseMediaUrl(url, bridgePrefix, "wss:")),
  };
}

function makeBrowserMediaHttpClient(media: DeviceMediaTransport): HttpClient.HttpClient {
  return HttpClient.make((req, _url, signal) =>
    Effect.gen(function* () {
      const webRequest = yield* HttpClientRequest.toWeb(req, { signal }).pipe(
        Effect.mapError(
          (cause) =>
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request: req,
                cause,
                description: "Failed to build bridged Noise media request.",
              }),
            }),
        ),
      );
      const headers: Record<string, string> = {};
      webRequest.headers.forEach((value, key) => {
        headers[key] = value;
      });
      const body =
        req.method === "GET" || req.method === "HEAD"
          ? undefined
          : yield* Effect.tryPromise({
              try: () => webRequest.arrayBuffer(),
              catch: (cause) =>
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({
                    request: req,
                    cause,
                    description: "Failed to read bridged request body.",
                  }),
                }),
            });
      const response = yield* Effect.tryPromise({
        try: () =>
          media.fetch(webRequest.url, {
            method: req.method,
            headers,
            ...(body !== undefined ? { body } : {}),
            signal,
          }),
        catch: (cause) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request: req,
              cause,
              description: "Bridged Noise media request failed.",
            }),
          }),
      });
      return HttpClientResponse.fromWeb(req, response);
    }),
  );
}

export const prepareBridgeTransport = Effect.fn(
  "clientRuntime.connection.bridgeHost.prepareBridgeTransport",
)(function* (input: {
  readonly host: LiveSshBridgeHost;
  readonly viaEnvironmentId: EnvironmentId;
  readonly viaLabel: string;
  readonly bridgeId: SshBridgeId;
  readonly baseHttpClient: HttpClient.HttpClient;
  readonly resolveLiveHost?: () => Effect.Effect<LiveSshBridgeHost | null>;
}): Effect.fn.Return<PreparedBridgeTransport, ConnectionAttemptError> {
  const { host, viaEnvironmentId, viaLabel, bridgeId, baseHttpClient, resolveLiveHost } = input;
  const bridgePrefix = buildSshBridgePathPrefix(bridgeId);

  // 1. Web Browser Noise on host A: reuse A's browser Noise media transport.
  if (host.prepared.browserMedia !== undefined) {
    const prefixedMedia = makePrefixedBrowserMedia(host.prepared.browserMedia, bridgeId);
    const httpClient = makeBrowserMediaHttpClient(prefixedMedia);
    const httpBaseUrl = `https://noise.invalid${bridgePrefix}`;
    const wsBaseUrl = `wss://noise.invalid${bridgePrefix}`;
    return {
      httpBaseUrl,
      wsBaseUrl,
      isNoise: true,
      httpClient,
      browserMedia: prefixedMedia,
      bridgeAuth: {
        viaEnvironmentId,
        viaLabel,
        bridgeId,
        httpClient,
        openBrowserSocket: prefixedMedia.openSocket,
      },
    };
  }

  // 2. Desktop / Mobile Noise on host A: reuse A's local Noise loopback bridge proxy origin.
  if (host.prepared.mediaOrigins !== undefined) {
    const bridgeOrigin = host.prepared.mediaOrigins.bridge;
    if (bridgeOrigin === undefined) {
      return yield* new ConnectionTransientError({
        reason: "remote-unavailable",
        ...translatableDetail(
          msg`Encrypted media transport on ${{ host: viaLabel }} is not ready yet.`,
        ),
      });
    }
    const baseUrl = joinUrlPath(bridgeOrigin, bridgePrefix);
    const mediaOrigins: NoiseMediaOrigins = {
      asset: baseUrl,
      device: baseUrl,
      browser: baseUrl,
      tunnel: baseUrl,
      bridge: baseUrl,
    };
    const httpBaseUrl = baseUrl;
    const wsBaseUrl = httpBaseUrl.replace(/^http/u, "ws");
    return {
      httpBaseUrl,
      wsBaseUrl,
      isNoise: true,
      httpClient: baseHttpClient,
      mediaOrigins,
      bridgeAuth: {
        viaEnvironmentId,
        viaLabel,
        bridgeId,
        httpClient: baseHttpClient,
        assetBaseUrl: baseUrl,
      },
    };
  }

  if (host.prepared.transport === "noise") {
    return yield* new ConnectionTransientError({
      reason: "remote-unavailable",
      ...translatableDetail(
        msg`Encrypted media transport on ${{ host: viaLabel }} is not ready yet.`,
      ),
    });
  }

  // 3. Direct HTTP/HTTPS (LAN, Tailscale, Public HTTPS, Loopback, Primary) on host A:
  //    mint short-lived bridge tickets bound to our live session on A.
  const ASSET_TICKET_REFRESH_SKEW_MS = 10 * 60_000;
  const hostOrigin = new URL(host.prepared.httpBaseUrl).origin;
  const issueTickets = Effect.fn("clientRuntime.connection.bridgeHost.issueTickets")(function* () {
    const liveHost = resolveLiveHost !== undefined ? yield* resolveLiveHost() : host;
    if (
      liveHost === null ||
      liveHost.prepared.transport === "noise" ||
      new URL(liveHost.prepared.httpBaseUrl).origin !== hostOrigin
    ) {
      return yield* new ConnectionTransientError({
        reason: "remote-unavailable",
        ...translatableDetail(msg`Waiting for ${{ host: viaLabel }} to connect.`),
      });
    }
    return yield* liveHost.session.client[WS_METHODS.sshEnvironmentsIssueBridgeTicket]({
      bridgeId,
    }).pipe(
      Effect.map((issued) => ({
        apiTicket: issued.apiTicket,
        apiExpiresAtMs: DateTime.toEpochMillis(issued.apiExpiresAt),
        assetTicket: issued.assetTicket,
        assetExpiresAtMs: DateTime.toEpochMillis(issued.assetExpiresAt),
        assetBaseUrl: environmentEndpointUrl(
          liveHost.prepared.httpBaseUrl,
          buildSshBridgeAssetPathPrefix(bridgeId, issued.assetTicket),
        ),
      })),
      Effect.mapError(
        (cause) =>
          new ConnectionTransientError({
            reason: "remote-unavailable",
            ...translatableDetail(
              msg`Could not authorize SSH bridge access through ${{ host: viaLabel }} (${{ cause: cause.message }}).`,
            ),
          }),
      ),
    );
  });

  let current = yield* issueTickets();
  const refreshLock = Semaphore.makeUnsafe(1);
  const ensureFreshTicket = (force = false) =>
    refreshLock.withPermit(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (
          !force &&
          current.apiExpiresAtMs - now > TICKET_REFRESH_SKEW_MS &&
          current.assetExpiresAtMs - now > ASSET_TICKET_REFRESH_SKEW_MS
        ) {
          return current;
        }
        current = yield* issueTickets();
        return current;
      }),
    );

  const httpClient = HttpClient.make((req, _url, _signal) =>
    Effect.gen(function* () {
      const ticket = yield* ensureFreshTicket(false).pipe(
        Effect.mapError(
          (cause) =>
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request: req,
                cause,
                description: cause.message,
              }),
            }),
        ),
      );
      const first = yield* baseHttpClient.execute(
        HttpClientRequest.setHeader(req, SSH_BRIDGE_AUTH_HEADER, `Bearer ${ticket.apiTicket}`),
      );
      if (first.status !== 401 || first.headers[SSH_BRIDGE_AUTH_STATUS_HEADER] !== "invalid") {
        return first;
      }
      // Drain the rejected response body before refreshing and replaying once.
      yield* first.arrayBuffer.pipe(Effect.ignore);
      const refreshed = yield* ensureFreshTicket(true).pipe(Effect.option);
      if (refreshed._tag === "None") return first;
      return yield* baseHttpClient.execute(
        HttpClientRequest.setHeader(
          req,
          SSH_BRIDGE_AUTH_HEADER,
          `Bearer ${refreshed.value.apiTicket}`,
        ),
      );
    }),
  );

  const httpBaseUrl = environmentEndpointUrl(host.prepared.httpBaseUrl, bridgePrefix);
  const wsBaseUrl = httpBaseUrl.replace(/^http/u, "ws");
  const bridgeAuth: PreparedBridgeAuth = {
    viaEnvironmentId,
    viaLabel,
    bridgeId,
    httpClient,
    get assetBaseUrl() {
      return current.assetBaseUrl;
    },
    get wsTicketParam() {
      return current.apiTicket;
    },
    refreshTickets: () =>
      ensureFreshTicket(true).pipe(
        Effect.map((ticket) => ({
          apiTicket: ticket.apiTicket,
          assetBaseUrl: ticket.assetBaseUrl,
        })),
      ),
  };
  return {
    httpBaseUrl,
    wsBaseUrl,
    isNoise: false,
    httpClient,
    bridgeAuth,
  };
});
