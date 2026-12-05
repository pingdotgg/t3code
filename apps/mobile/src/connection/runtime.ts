import { Connection, EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { HeaderSocketValidated } from "@t3tools/client-runtime/rpc";
import type { PullRequestDiffLoader } from "@t3tools/client-runtime/state/pull-requests";
import { ShellSnapshotLoader } from "@t3tools/client-runtime/state/shell";
import {
  BoundedThreadSnapshotLoader,
  ThreadHistoryController,
} from "@t3tools/client-runtime/state/threads";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { HttpClient } from "effect/http";
import { Atom } from "effect/reactivity";
import { Platform } from "react-native";

import { onPostLaunchIdleReady } from "../features/home/home-launch-splash";
import type { FoundationHotModule } from "../lib/foundation-fast-refresh";
import { hotSwappableAtomRuntime } from "../lib/hot-swappable-atom-runtime";
import * as Runtime from "../lib/runtime";
import { readBootSnapshotSync, updateBootSnapshot } from "../persistence/boot-snapshot";
import * as MobileStorage from "../persistence/mobile-storage";
import * as NativeWebSocket from "../native/nativeWebSocket";
import { appAtomRegistry } from "../state/atom-registry";
import { markPerfProbe } from "./app-state-wakeups";
import * as BackgroundActivity from "./background-activity";
import { MOBILE_RPC_SESSION_OPTIONS, recordValidatedHeaderSocket } from "./launch-hint";
import * as ConnectionPlatform from "./platform";

declare const module: { readonly hot?: FoundationHotModule } | undefined;

type PullRequestsStateModule = typeof import("@t3tools/client-runtime/state/pull-requests");

// Defers evaluating the ~1.2k LOC pull-requests state module until the first PR diff loads while
// providing the exact PullRequestDiffLoader service key in the runtime context.
const PULL_REQUEST_DIFF_LOADER_KEY =
  "@t3tools/client-runtime/state/pullRequestDiffHttp/PullRequestDiffLoader";

const layerLazyPullRequestDiffLoader: Layer.Layer<
  PullRequestDiffLoader.PullRequestDiffLoader,
  never,
  HttpClient.HttpClient
> = Layer.effectContext(
  Effect.gen(function* () {
    const services = yield* Effect.context<HttpClient.HttpClient>();
    const scope = yield* Scope.Scope;
    let resolved: PullRequestDiffLoader.PullRequestDiffLoader["Service"] | null = null;
    const loader: PullRequestDiffLoader.PullRequestDiffLoader["Service"] = {
      load: Effect.fn("MobileLazyPullRequestDiffLoader.load")(function* (prepared, input) {
        if (resolved === null) {
          const { PullRequestDiffLoader: mod } =
            require("@t3tools/client-runtime/state/pull-requests") as PullRequestsStateModule;
          const ctx = yield* Layer.buildWithScope(mod.layer, scope).pipe(
            Effect.provideContext(services),
          );
          resolved = Context.get(ctx, mod.PullRequestDiffLoader);
        }
        return yield* resolved.load(prepared, input);
      }),
    };
    return Context.makeUnsafe<PullRequestDiffLoader.PullRequestDiffLoader>(
      new Map([[PULL_REQUEST_DIFF_LOADER_KEY, loader]]),
    );
  }),
);

const layerProvidedConnectionPlatform = ConnectionPlatform.layer.pipe(Layer.provide(Runtime.layer));

const layerSnapshotLoader = Layer.mergeAll(
  layerLazyPullRequestDiffLoader,
  BoundedThreadSnapshotLoader.layer,
  ShellSnapshotLoader.layer,
  ThreadHistoryController.layer,
);

// Starts BackgroundActivity.layerReporter only once launch reaches post-live idle, keeping its
// AppState listener, registry subscription, and periodic reporter off the WS handshake and sync path.
const layerPostSplashBackgroundActivityReporter = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const storage = yield* MobileStorage.MobileStorage;
    const parentScope = yield* Scope.Scope;
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    let disposed = false;

    yield* Effect.acquireRelease(
      Effect.sync(() =>
        onPostLaunchIdleReady(() => {
          if (disposed) return;
          void runPromise(
            Layer.buildWithScope(
              BackgroundActivity.layerReporter.pipe(
                Layer.provide(
                  Layer.merge(
                    Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry),
                    Layer.succeed(MobileStorage.MobileStorage, storage),
                  ),
                ),
              ),
              parentScope,
            ),
          ).catch(() => undefined);
        }),
      ),
      (cancel) =>
        Effect.sync(() => {
          disposed = true;
          cancel();
        }),
    );
  }),
);

// Built once the registry has started every saved environment's supervisor.
const layerFirstRequestQueuedMark = Layer.effectDiscard(
  Effect.sync(() => markPerfProbe("first-request-queued")),
);

type ConnectionLayerSource =
  | typeof Connection.layer
  | typeof layerSnapshotLoader
  | typeof Runtime.layer
  | typeof ConnectionPlatform.layer
  | typeof BackgroundActivity.layerObserver
  | typeof layerPostSplashBackgroundActivityReporter
  | typeof layerFirstRequestQueuedMark;

const layerMobileSyncRefs = Layer.mergeAll(
  Layer.succeed(EnvironmentRegistry.LastConnectedRoutes, {
    get: Effect.fn("EnvironmentRegistry.LastConnectedRoutes.get")((environmentId) =>
      Effect.sync(() => readBootSnapshotSync()?.lastConnectedRoutes?.[environmentId]),
    ),
    remember: Effect.fn("EnvironmentRegistry.LastConnectedRoutes.remember")(
      (environmentId, routeId) =>
        Effect.sync(() => {
          if (readBootSnapshotSync()?.lastConnectedRoutes?.[environmentId] === routeId) return;
          updateBootSnapshot({
            lastConnectedRoutes: {
              [environmentId]: routeId,
            },
          });
        }),
    ),
  }),
  Layer.succeed(HeaderSocketValidated, (input) =>
    Effect.sync(() => recordValidatedHeaderSocket(input)),
  ),
);

const layerProvidedClientConnection = layerSnapshotLoader.pipe(
  Layer.provideMerge(
    Connection.layerWithOptions({
      routeOrder: Platform.OS === "android" ? "saved" : "responsive",
      upgradeHeaders: NativeWebSocket.supportsUpgradeHeaders,
      ...MOBILE_RPC_SESSION_OPTIONS,
      // Halves idle pings. The timeout is checked on ping ticks, after an unanswered ping
      // and 15 s with no frame: within 25 s of the last frame (20 s at the 5 s default),
      // and a host stalled for 10 s can lose the socket (15 s at the default).
      pingInterval: "10 seconds",
    }),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      Runtime.layer,
      layerProvidedConnectionPlatform,
      BackgroundActivity.layerObserver,
      layerMobileSyncRefs,
    ),
  ),
);

const layerConnection = Layer.merge(
  layerPostSplashBackgroundActivityReporter,
  layerFirstRequestQueuedMark,
).pipe(Layer.provideMerge(layerProvidedClientConnection));

export const connectionAtomRuntime: Atom.AtomRuntime<
  Layer.Success<ConnectionLayerSource>,
  Layer.Error<ConnectionLayerSource>
> = hotSwappableAtomRuntime({
  id: "t3.mobile.connection-runtime",
  hotModule: typeof module === "undefined" ? undefined : module.hot,
  registry: appAtomRegistry,
  layer: layerConnection,
});
