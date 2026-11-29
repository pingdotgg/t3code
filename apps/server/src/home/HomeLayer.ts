import * as Layer from "effect/Layer";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as FleetBroker from "./FleetBroker.ts";
import * as FleetService from "./FleetService.ts";
import * as HomeService from "./HomeService.ts";
import * as HomeWatcher from "./HomeWatcher.ts";
import * as WorktreeForks from "./WorktreeForks.ts";

/** Home and fleet services, shared by the WebSocket, MCP and fork-exec transports. */
export const HomeLayer = Layer.mergeAll(
  HomeWatcher.layer,
  WorktreeForks.layer.pipe(Layer.provide(ProcessRunner.layer)),
).pipe(
  // The watcher sits on the same service instances the transports use.
  Layer.provideMerge(
    Layer.mergeAll(
      HomeService.layer,
      FleetBroker.layer.pipe(
        Layer.provide(PeerMcpClient.layer.pipe(Layer.provideMerge(PeerLinks.layer))),
      ),
      FleetService.layer.pipe(
        Layer.provide(ProviderAdapterRegistry.layerFromProviderInstanceRegistry),
      ),
    ),
  ),
);
