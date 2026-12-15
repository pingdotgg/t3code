import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ArtifactCapture from "./artifacts/ArtifactCapture.ts";
import * as ArtifactCollector from "./artifacts/ArtifactCollector.ts";
import * as ArtifactComments from "./artifacts/ArtifactComments.ts";
import * as ArtifactKeeper from "./artifacts/ArtifactKeeper.ts";
import * as ArtifactOrigin from "./artifacts/ArtifactOrigin.ts";
import * as Artifacts from "./artifacts/Artifacts.ts";
import * as ArtifactShares from "./artifacts/ArtifactShares.ts";
import * as ArtifactStore from "./artifacts/ArtifactStore.ts";
import * as Snaps from "./artifacts/Snaps.ts";
import * as MoorageDatabase from "./MoorageDatabase.ts";

const layerHooks = Layer.effect(
  ArtifactCapture.ArtifactCapture,
  Effect.map(ArtifactKeeper.ArtifactKeeper, ({ capture, beforeDelete }) => ({
    capture,
    beforeDelete,
  })),
);

const layerCollecting = Layer.effectDiscard(
  Effect.flatMap(ArtifactCollector.ArtifactCollector, (collector) => collector.start()),
).pipe(Layer.provide(ArtifactCollector.layer));

/**
 * Everything Moorage Next keeps on the server itself. When its storage does not open, the server
 * starts without it: threads go on, and the calls that need it say why they can't answer.
 */
export const layer = Layer.mergeAll(
  Artifacts.layer,
  ArtifactComments.layer,
  ArtifactShares.layer,
  Snaps.layer,
  layerHooks,
  layerCollecting,
).pipe(
  Layer.provideMerge(ArtifactKeeper.layer),
  Layer.provideMerge(ArtifactStore.layer),
  Layer.provide(ArtifactOrigin.layer),
  Layer.provide(MoorageDatabase.layer),
  Layer.catchCause((cause) =>
    Layer.effectDiscard(
      Effect.logError(
        "Moorage Next's own storage did not open, so artifacts are off until the next start",
        { cause },
      ),
    ),
  ),
);
