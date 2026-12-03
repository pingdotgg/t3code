import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Tracer from "effect/Tracer";
import { HttpClient } from "effect/http";
import { Platform } from "react-native";

import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { DISABLED_SPAN, RelayClientTracer } from "@t3tools/shared/relayTracing";

import { markPerfProbe } from "../connection/app-state-wakeups";
import * as Dpop from "../features/cloud/dpop";
import * as ManagedRelayLayer from "../features/cloud/managedRelayLayer";
import { resolveCloudPublicConfig } from "../features/cloud/publicConfig";
import { onPostLaunchIdleReady } from "../features/home/home-launch-splash";
import * as Tracing from "../features/observability/tracing";
import * as NativeWebSocket from "../native/nativeWebSocket";
import * as Persistence from "../persistence/layer";
import { disposeOnFoundationReplace, type FoundationHotModule } from "./foundation-fast-refresh";
import { isProtectedDataAvailableNow, whenProtectedDataAvailable } from "./protectedData";

declare const module: { readonly hot?: FoundationHotModule } | undefined;

function configuredRelayUrl(): string {
  return resolveCloudPublicConfig().relay.url ?? "http://relay.invalid";
}

function createAndroidPlatformFetch(): typeof globalThis.fetch {
  if (
    Platform.OS !== "android" ||
    (typeof process !== "undefined" && Boolean(process.env?.VITEST))
  ) {
    return fetch;
  }
  const { fetch: expoFetch } = require("expo/fetch") as typeof import("expo/fetch");
  // Expo's native JSI fetch talks directly to OkHttp without React Native's XMLHttpRequest +
  // BlobModule/FileReader bridge, and omitting browser cookies avoids Android WebView CookieManager
  // cold-start stalls on token-authorized API requests.
  return ((input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    let headers = init?.headers;
    if (init?.cache === "no-store") {
      const normalized = new Headers(headers);
      if (!normalized.has("cache-control")) {
        normalized.set("cache-control", "no-store");
      }
      headers = normalized;
    }
    return expoFetch(url, {
      ...(init?.method === undefined ? {} : { method: init.method }),
      ...(headers === undefined ? {} : { headers }),
      ...(init?.body === undefined || init.body === null ? {} : { body: init.body as never }),
      ...(init?.signal === undefined ? {} : { signal: init.signal }),
      credentials: init?.credentials ?? "omit",
      ...(init?.redirect === undefined ? {} : { redirect: init.redirect }),
    }) as unknown as Promise<Response>;
  }) satisfies typeof globalThis.fetch;
}

const layerHttpClient = layerRemoteHttpClient(createAndroidPlatformFetch());

// Builds Tracing.layer (OTLP batcher + diagnostics preference read) only after post-live idle so
// runtime initialization and initial WS sync stay free of OTLP setup work.
const layerDeferredTracing: Layer.Layer<never, never, HttpClient.HttpClient> = Layer.effect(
  RelayClientTracer,
  Effect.gen(function* () {
    const httpClient = yield* Effect.serviceOption(HttpClient.HttpClient);
    const parentScope = yield* Scope.Scope;
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    let activeTracer: Tracer.Tracer | null = null;
    let disposed = false;

    yield* Effect.acquireRelease(
      Effect.sync(() =>
        onPostLaunchIdleReady(() => {
          if (disposed || Option.isNone(httpClient)) return;
          void runPromise(
            Layer.buildWithScope(
              Tracing.layer.pipe(
                Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient.value)),
              ),
              parentScope,
            ),
          ).then(
            (ctx) => {
              if (disposed) return;
              const resolved = Context.get(ctx, RelayClientTracer);
              activeTracer = Option.isSome(resolved) ? resolved.value : null;
            },
            () => undefined,
          );
        }),
      ),
      (cancel) =>
        Effect.sync(() => {
          disposed = true;
          activeTracer = null;
          cancel();
        }),
    );

    return Option.some(
      Tracer.make({
        span: (options) => (activeTracer ? activeTracer.span(options) : DISABLED_SPAN),
      }),
    );
  }),
);

// Check protected data synchronously first so foreground launches never yield behind bundle
// evaluation via `Effect.promise`. Locked background launches fall back to awaiting unlock.
const waitForProtectedData = Effect.suspend(() =>
  isProtectedDataAvailableNow() ? Effect.void : Effect.promise(whenProtectedDataAvailable),
).pipe(Effect.tap(() => Effect.sync(() => markPerfProbe("protected-data-available"))));

type RuntimeLayerSource =
  | ReturnType<typeof ManagedRelayLayer.layer>
  | typeof NativeWebSocket.layer
  | typeof Dpop.layer
  | typeof layerHttpClient
  | typeof Persistence.layer
  | typeof layerDeferredTracing;

const layerRuntime = Layer.merge(
  ManagedRelayLayer.layer(configuredRelayUrl()),
  NativeWebSocket.layer,
).pipe(
  Layer.provideMerge(Dpop.layer),
  Layer.provideMerge(layerHttpClient),
  Layer.provideMerge(layerDeferredTracing.pipe(Layer.provide(layerHttpClient))),
  Layer.provideMerge(Persistence.layer),
  // These layers read the keychain and the database while they build, and a
  // failed build is kept for the life of the process.
  Layer.provide(Layer.effectDiscard(waitForProtectedData)),
);

export const runtime: ManagedRuntime.ManagedRuntime<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = ManagedRuntime.make(layerRuntime);

export const layer: Layer.Layer<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = Layer.effectContext(
  runtime.contextEffect.pipe(Effect.tap(() => Effect.sync(() => markPerfProbe("storage-ready")))),
);

disposeOnFoundationReplace(typeof module === "undefined" ? undefined : module.hot, () =>
  runtime.dispose(),
);
