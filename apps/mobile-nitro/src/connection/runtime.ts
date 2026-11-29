import { Connection } from "@t3tools/client-runtime/connection";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { PullRequestDiffLoader } from "@t3tools/client-runtime/state/pull-requests";
import { ShellSnapshotLoader } from "@t3tools/client-runtime/state/shell";
import {
  BoundedThreadSnapshotLoader,
  ThreadHistoryController,
} from "@t3tools/client-runtime/state/threads";
import * as Layer from "effect/Layer";
import { Atom } from "effect/reactivity";

import * as Crypto from "../platform/crypto.ts";
import { platformFetch } from "../platform/globals.ts";
import * as NitroWebSocket from "../platform/webSocket.ts";
import * as BackgroundActivity from "./backgroundActivity.ts";
import * as ConnectionPlatform from "./platform.ts";
import * as Relay from "./relay.ts";
import * as ConnectionStorage from "./storage.ts";

const layerHost = Layer.mergeAll(
  NitroWebSocket.layer,
  layerRemoteHttpClient(platformFetch),
  Crypto.layer,
  ConnectionStorage.layer,
  ConnectionPlatform.layer,
);

const layerHostWithRelay = Relay.layer.pipe(Layer.provideMerge(layerHost));

// Background-work leases ride on the environment connections, like apps/mobile's.
const layerConnection = Layer.mergeAll(
  BackgroundActivity.layerReporter,
  ShellSnapshotLoader.layer,
  BoundedThreadSnapshotLoader.layer,
  PullRequestDiffLoader.layer,
  ThreadHistoryController.layer,
).pipe(
  Layer.provideMerge(
    Connection.layerWithOptions({
      providerCatalogsOnDemand: true,
      providerCatalogDigests: true,
      providerStatusDeltas: true,
      pingInterval: "10 seconds",
    }),
  ),
  Layer.provideMerge(Layer.mergeAll(layerHostWithRelay, BackgroundActivity.layerObserver)),
);

export const connectionAtomRuntime = Atom.runtime(layerConnection);

/** The relay client alone, for account queries (T3 Connect's registered servers). */
export const relayAtomRuntime = Atom.runtime(layerHostWithRelay.pipe(Layer.orDie));
