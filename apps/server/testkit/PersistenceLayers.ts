import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as ProjectionMaintenance from "../src/orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProjectionReplay from "./ProjectionReplay.ts";

export function makePersistenceLayers() {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerEventStore = EventStore.layer.pipe(Layer.provideMerge(layerDatabase));
  const layerProjectionStore = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(layerDatabase),
  );
  const layerStores = Layer.mergeAll(layerDatabase, layerEventStore, layerProjectionStore);
  const layerEventSink = EventSink.layer.pipe(Layer.provide(layerStores));
  const layerEffectOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
  const layerCommandReceiptStore = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
  const layerProjectionMaintenance = ProjectionMaintenance.layer.pipe(Layer.provide(layerDatabase));
  const layerProjectionReplay = ProjectionReplay.layer.pipe(Layer.provide(layerStores));

  const layerAll = Layer.mergeAll(
    layerStores,
    layerEventSink,
    layerEffectOutbox,
    layerCommandReceiptStore,
    IdAllocator.layer,
    layerProjectionMaintenance,
    layerProjectionReplay,
  ).pipe(Layer.provide(NodeCrypto.layerSecureRandom));

  return {
    layerDatabase,
    layerStores,
    layerEventSink,
    layerEffectOutbox,
    layerCommandReceiptStore,
    layerProjectionMaintenance,
    layerProjectionReplay,
    layerAll,
  };
}
