import { Connection } from "@t3tools/client-runtime/connection";
import { HeaderSocketValidated } from "@t3tools/client-runtime/rpc";
import { ShellSnapshotLoader } from "@t3tools/client-runtime/state/shell";
import { PullRequestDiffLoader } from "@t3tools/client-runtime/state/pull-requests";
import {
  BoundedThreadSnapshotLoader,
  ThreadHistoryController,
} from "@t3tools/client-runtime/state/threads";
import { Platform } from "react-native";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom } from "effect/reactivity";

import type { FoundationHotModule } from "../lib/foundation-fast-refresh";
import { hotSwappableAtomRuntime } from "../lib/hot-swappable-atom-runtime";
import * as Runtime from "../lib/runtime";
import * as NativeWebSocket from "../native/nativeWebSocket";
import { appAtomRegistry } from "../state/atom-registry";
import * as BackgroundActivity from "./background-activity";
import { recordValidatedHeaderSocket } from "./launch-hint";
import * as ConnectionPlatform from "./platform";

declare const module: { readonly hot?: FoundationHotModule } | undefined;

const layerProvidedConnectionPlatform = ConnectionPlatform.layer.pipe(Layer.provide(Runtime.layer));

const layerSnapshotLoader = Layer.mergeAll(
  PullRequestDiffLoader.layer,
  BoundedThreadSnapshotLoader.layer,
  ShellSnapshotLoader.layer,
  ThreadHistoryController.layer,
);

type ConnectionLayerSource =
  | typeof Connection.layer
  | typeof layerSnapshotLoader
  | typeof Runtime.layer
  | typeof ConnectionPlatform.layer
  | typeof BackgroundActivity.layerObserver
  | typeof BackgroundActivity.layerReporter;

// A validated header socket becomes the native early socket's launch hint for the next cold start.
const layerHeaderSocketValidated = Layer.succeed(HeaderSocketValidated, (input) =>
  Effect.sync(() => recordValidatedHeaderSocket(input)),
);

const layerProvidedClientConnection = layerSnapshotLoader.pipe(
  Layer.provideMerge(
    Connection.layerWithOptions({
      routeOrder: Platform.OS === "android" ? "saved" : "responsive",
      upgradeHeaders: NativeWebSocket.supportsUpgradeHeaders,
      omitKeybindings: true,
      sparseSettings: true,
      usageLimitSources: true,
      hostPressure: true,
      usageLimitsCommand: true,
      providerCatalogsOnDemand: true,
      providerCatalogDigests: true,
      providerStatusDeltas: true,
      modelCapabilityProfiles: true,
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
      layerHeaderSocketValidated,
    ),
  ),
);

const layerConnection = BackgroundActivity.layerReporter.pipe(
  Layer.provideMerge(layerProvidedClientConnection),
);

export const connectionAtomRuntime: Atom.AtomRuntime<
  Layer.Success<ConnectionLayerSource>,
  Layer.Error<ConnectionLayerSource>
> = hotSwappableAtomRuntime({
  id: "t3.mobile.connection-runtime",
  hotModule: typeof module === "undefined" ? undefined : module.hot,
  registry: appAtomRegistry,
  layer: layerConnection,
});
