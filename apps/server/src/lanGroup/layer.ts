import * as Layer from "effect/Layer";

import { layerAi } from "./ai/layer.ts";
import { layerBoard } from "./board/layer.ts";
import { layerBus, layerHost } from "./host/layer.ts";
import * as LanGroupUplink from "./ports/LanGroupUplink.ts";

/**
 * LAN groups, assembled once so the four lines never edit the same wiring. Build order: uplink,
 * bus (host line), board (board line), AI (AI line), then the host runtime and RPC facade
 * (host line), which sees everything before it.
 */
export const layer = layerHost.pipe(
  Layer.provideMerge(layerAi),
  Layer.provideMerge(layerBoard),
  Layer.provideMerge(layerBus),
  Layer.provideMerge(LanGroupUplink.layer),
);
