import * as ClientState from "@t3tools/client-runtime/state/client-state";
import { Connection } from "@t3tools/client-runtime/connection";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { PullRequestDiffLoader } from "@t3tools/client-runtime/state/pull-requests";
import { ShellSnapshotLoader } from "@t3tools/client-runtime/state/shell";
import {
  BoundedThreadSnapshotLoader,
  ThreadHistoryController,
} from "@t3tools/client-runtime/state/threads";
import * as Layer from "effect/Layer";
import * as Atom from "effect/reactivity/Atom";
import { Platform } from "nitro-ui-core";

import { RELAY_URL } from "../cloud/config.ts";
import * as Crypto from "../platform/crypto.ts";
import { platformFetch } from "../platform/globals.ts";
import { t3Platform } from "../platform/native.ts";
import { markStartupPhase, startupTraceIsActive } from "../platform/startupTrace.ts";
import * as NitroWebSocket from "../platform/webSocket.ts";
import * as BackgroundActivity from "./backgroundActivity.ts";
import * as ConnectionPlatform from "./platform.ts";
import * as Relay from "./relay.ts";
import * as ConnectionStorage from "./storage.ts";

const tracedConnectionRequests = new Map([
  ["/.well-known/t3/environment", "Environment descriptor"],
  ["/api/auth/session", "Auth session"],
  ["/api/auth/websocket-ticket", "WebSocket ticket"],
  ["/api/auth/websocket-ticket/rpc", "WebSocket ticket"],
  ["/api/orchestration/shell", "HTTP shell snapshot"],
]);

const relayOrigin = new URL(RELAY_URL).origin;
const relayConnectPath = /^\/v1\/environments\/[^/]+\/connect$/;
// Native startup prefetches expire 5 seconds after app launch and are never repopulated.
const STARTUP_PREFETCH_WINDOW_MS = 5_000;
const monotonicNowMs = () =>
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
const startupPrefetchDeadlineMs = monotonicNowMs() + STARTUP_PREFETCH_WINDOW_MS;
const drainedStartupPrefetchUrls = new Set<string>();
let tracedRequestCount = 0;

function abortError(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  if (typeof DOMException === "function") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function awaitWithAbort<A>(promise: Promise<A>, signal: AbortSignal | undefined): Promise<A> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<A>((resolve, reject) => {
    const onAbort = () => {
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          reject(abortError(signal));
        } else {
          resolve(value);
        }
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(signal.aborted ? abortError(signal) : error);
      },
    );
  });
}

function makePrefetchedResponse(
  url: string,
  prefetched: { readonly status: number; readonly body: string; readonly contentType: string },
): Response {
  const headers = new Headers({ "content-type": prefetched.contentType });
  let used = false;
  const consume = () => {
    if (used) throw new TypeError("Response body has already been consumed.");
    used = true;
  };
  const response = {
    headers,
    ok: prefetched.status >= 200 && prefetched.status < 300,
    status: prefetched.status,
    statusText: "",
    url,
    redirected: false,
    type: "basic" as const,
    get bodyUsed() {
      return used;
    },
    body: null,
    clone: () => {
      if (used) throw new TypeError("Response body has already been consumed.");
      return makePrefetchedResponse(url, prefetched);
    },
    text: async () => {
      consume();
      return prefetched.body;
    },
    json: async () => {
      consume();
      return JSON.parse(prefetched.body) as unknown;
    },
    arrayBuffer: async () => {
      consume();
      const encoded = new TextEncoder().encode(prefetched.body);
      return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
    },
  };
  return response as unknown as Response;
}

function fetchWithStartupPrefetch(
  input: Parameters<typeof platformFetch>[0],
  init: Parameters<typeof platformFetch>[1],
  endpoint: URL | null,
): ReturnType<typeof platformFetch> {
  if (monotonicNowMs() > startupPrefetchDeadlineMs) {
    if (drainedStartupPrefetchUrls.size > 0) drainedStartupPrefetchUrls.clear();
    return platformFetch(input, init);
  }
  if (
    endpoint !== null &&
    endpoint.origin !== relayOrigin &&
    endpoint.pathname === "/.well-known/t3/environment" &&
    !drainedStartupPrefetchUrls.has(endpoint.href)
  ) {
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    if (method === "GET") {
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      if (signal?.aborted) {
        return Promise.reject(abortError(signal));
      }
      drainedStartupPrefetchUrls.add(endpoint.href);
      const ready = t3Platform().takePrefetchedGetSync(endpoint.href);
      if (ready !== undefined) {
        return Promise.resolve(makePrefetchedResponse(endpoint.href, ready));
      }
      return awaitWithAbort(t3Platform().takePrefetchedGet(endpoint.href), signal).then(
        (prefetched) =>
          prefetched === undefined
            ? platformFetch(input, init)
            : makePrefetchedResponse(endpoint.href, prefetched),
      );
    }
  }
  return platformFetch(input, init);
}

const traceStartupFetch: typeof platformFetch = (input, init) => {
  const url = typeof input === "string" || input instanceof URL ? input : input.url;
  const endpoint = URL.parse(url);
  // Consume native startup prefetches even after the first environment finishes tracing so
  // additional prefetched environments still avoid a duplicate descriptor round trip.
  if (!startupTraceIsActive()) return fetchWithStartupPrefetch(input, init, endpoint);
  if (endpoint === null) return platformFetch(input, init);
  const path = endpoint.pathname;
  const request =
    endpoint.origin === relayOrigin
      ? path === "/v1/client/dpop-token"
        ? "T3 Connect DPoP token"
        : relayConnectPath.test(path)
          ? "T3 Connect environment route"
          : undefined
      : tracedConnectionRequests.get(path);
  if (request === undefined) return platformFetch(input, init);
  const requestId = ++tracedRequestCount;
  markStartupPhase(`${request} requested #${requestId}`);
  const pending = fetchWithStartupPrefetch(input, init, endpoint);
  return pending.then(
    (response) => {
      markStartupPhase(`${request} received #${requestId}`);
      if (
        request === "Environment descriptor" ||
        request === "WebSocket ticket" ||
        request === "HTTP shell snapshot"
      ) {
        const readBody = response.arrayBuffer.bind(response);
        response.arrayBuffer = async () => {
          markStartupPhase(`${request} body started #${requestId}`);
          try {
            return await readBody();
          } finally {
            markStartupPhase(`${request} body finished #${requestId}`);
          }
        };
      }
      return response;
    },
    (error: unknown) => {
      markStartupPhase(`${request} failed #${requestId}`);
      throw error;
    },
  );
};

const layerHost = Layer.mergeAll(
  NitroWebSocket.layer,
  layerRemoteHttpClient(traceStartupFetch),
  Crypto.layer,
  ConnectionStorage.layer,
  ConnectionPlatform.layer,
);

const layerHostWithRelay = Relay.layer.pipe(Layer.provideMerge(layerHost));

export const serverConfigOptions = {
  omitKeybindings: true,
  sparseSettings: true,
  usageLimitSources: true,
  hostPressure: true,
  usageLimitsCommand: true,
  providerCatalogsOnDemand: true,
  providerCatalogDigests: true,
  providerStatusDeltas: true,
  modelCapabilityProfiles: true,
} as const;

const layerClientState = ClientState.layer();

// Background-work leases ride on the environment connections, like apps/mobile's.
const layerConnection = layerClientState.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      BackgroundActivity.layerReporter,
      ShellSnapshotLoader.layer,
      BoundedThreadSnapshotLoader.layer,
      PullRequestDiffLoader.layer,
      ThreadHistoryController.layer,
    ),
  ),
  Layer.provideMerge(
    Connection.layerWithOptions({
      routeOrder: Platform.OS === "android" ? "saved" : "responsive",
      ...serverConfigOptions,
      directWebSocketHeaders: true,
      pingInterval: "10 seconds",
      // The default 15 s leaves a ping 5 s for its reply, too short on a weak mobile signal.
      pingTimeout: "20 seconds",
      onInitialConfig: () => markStartupPhase("Initial server config decoded"),
    }),
  ),
  Layer.provideMerge(Layer.mergeAll(layerHostWithRelay, BackgroundActivity.layerObserver)),
);

export const connectionAtomRuntime = Atom.runtime(layerConnection);

/** The relay client alone, for account queries (T3 Connect's registered servers). */
export const relayAtomRuntime = Atom.runtime(layerHostWithRelay.pipe(Layer.orDie));
