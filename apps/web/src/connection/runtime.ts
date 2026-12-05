import { Connection } from "@t3tools/client-runtime/connection";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EnvironmentShells, ShellSnapshotLoader } from "@t3tools/client-runtime/state/shell";
import {
  BoundedThreadSnapshotLoader,
  EnvironmentThreads,
  ThreadCommandQueue,
  ThreadHistoryController,
} from "@t3tools/client-runtime/state/threads";
import { AssetUrlMinter, ProjectFaviconUrls } from "@t3tools/client-runtime/state/assets";
import {
  PullRequestDiffLoader,
  PullRequestRefreshes,
} from "@t3tools/client-runtime/state/pull-requests";
import { VcsStatuses } from "@t3tools/client-runtime/state/vcs";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom } from "effect/reactivity";

import { isGuestPage } from "../guestPage";

import * as Runtime from "../lib/runtime";
import * as BackgroundActivityReporter from "../lib/backgroundActivityReporter";
import * as ConnectionPlatform from "./platform";

const layerProvidedConnectionPlatform = ConnectionPlatform.layer.pipe(Layer.provide(Runtime.layer));

const layerSnapshotLoader = Layer.mergeAll(
  BoundedThreadSnapshotLoader.layer,
  ShellSnapshotLoader.layer,
  ThreadHistoryController.layer,
  PullRequestDiffLoader.layer,
);

// The sessions' config subscription options; the server config state reuses that subscription.
// Themes for every environment: primary can change without reconnecting.
const serverConfigOptions = {
  environmentThemes: true,
  usageLimitSources: true,
  hostPressure: true,
  usageLimitsCommand: true,
  modelCapabilityProfiles: true,
};

// client-runtime's sync engines, one per environment or thread, shared by every atom over them.
const layerClientState = Layer.mergeAll(
  ThreadCommandQueue.layer.pipe(Layer.provideMerge(EnvironmentShells.layer)),
  EnvironmentThreads.layer,
  EnvironmentServers.layer(serverConfigOptions),
  VcsStatuses.layer,
  PullRequestRefreshes.layer,
  ProjectFaviconUrls.layer.pipe(Layer.provideMerge(AssetUrlMinter.layer)),
);

type ConnectionLayerSource =
  | typeof layerClientState
  | typeof Connection.layer
  | typeof layerSnapshotLoader
  | typeof Runtime.layer
  | typeof ConnectionPlatform.layer
  | typeof BackgroundActivityReporter.layerObserver
  | typeof BackgroundActivityReporter.layer;

const layerProvidedClientConnection = layerClientState.pipe(
  Layer.provideMerge(layerSnapshotLoader),
  Layer.provideMerge(Connection.layerWithOptions(serverConfigOptions)),
  Layer.provideMerge(
    Layer.mergeAll(
      Runtime.layer,
      layerProvidedConnectionPlatform,
      BackgroundActivityReporter.layerObserver,
    ),
  ),
);

const layerConnection = BackgroundActivityReporter.layer.pipe(
  Layer.provideMerge(layerProvidedClientConnection),
);

/**
 * A guest has no session here. Building the connection would open the page origin's environment
 * with whatever cookie this browser holds, plus every environment saved in it, so on the guest
 * page the runtime fails to build and every atom on it keeps its empty value.
 */
const layerForPage = Layer.unwrap(
  Effect.suspend((): Effect.Effect<typeof layerConnection> =>
    isGuestPage()
      ? Effect.die(new Error("The guest page has no environment connection."))
      : Effect.succeed(layerConnection),
  ),
);

export const connectionAtomRuntime: Atom.AtomRuntime<
  Layer.Success<ConnectionLayerSource>,
  Layer.Error<ConnectionLayerSource>
> = Atom.runtime(layerForPage);
