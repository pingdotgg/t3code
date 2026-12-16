import * as Effect from "effect/Effect";

import * as DesktopControl from "../../../desktopControl/DesktopControl.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DesktopActToolkit, DesktopObserveToolkit } from "./tools.ts";

export const layerObserve = McpToolAccess.toLayer(DesktopObserveToolkit, {
  desktop_observe: McpToolAccess.readsAsCaller((input) =>
    DesktopControl.DesktopControl.pipe(Effect.flatMap((desktop) => desktop.observe(input))),
  ),
});

export const layerAct = McpToolAccess.toLayer(DesktopActToolkit, {
  desktop_act: McpToolAccess.actsAsCaller((input) =>
    DesktopControl.DesktopControl.pipe(Effect.flatMap((desktop) => desktop.act(input))),
  ),
});
