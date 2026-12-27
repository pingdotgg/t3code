import * as Layer from "effect/Layer";

import * as Crystals from "./crystal/service.ts";
import * as TurnReferences from "./references/context.ts";
import * as BwsMetadata from "./references/bwsMetadata.ts";
import * as Links from "./references/links.ts";
import * as Registry from "./references/registry.ts";
import * as Scratch from "./references/scratch.ts";

export const layer = TurnReferences.layer.pipe(
  Layer.provideMerge(Registry.layer),
  Layer.provideMerge(Scratch.layer),
  Layer.provideMerge(Crystals.layer),
  Layer.provideMerge(Links.layer),
);

export const layerLive = layer.pipe(Layer.provide(BwsMetadata.layer));
