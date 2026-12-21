import * as Effect from "effect/Effect";

import * as DesktopControl from "../../../desktopControl/DesktopControl.ts";
import * as DesktopSteps from "../../../desktopControl/Steps.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DesktopActToolkit, DesktopObserveToolkit, DesktopStepToolkit } from "./tools.ts";

const caller = McpInvocationContext.McpInvocationContext.pipe(
  Effect.map((scope): DesktopControl.Caller => ({ threadId: scope.thread?.threadId })),
);

export const layerObserve = McpToolAccess.toLayer(DesktopObserveToolkit, {
  desktop_observe: McpToolAccess.readsAsCaller((input) =>
    Effect.flatMap(Effect.all([DesktopControl.DesktopControl, caller]), ([desktop, from]) =>
      desktop.observe(input, from),
    ),
  ),
});

export const layerAct = McpToolAccess.toLayer(DesktopActToolkit, {
  desktop_act: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(Effect.all([DesktopControl.DesktopControl, caller]), ([desktop, from]) =>
      desktop.act(input, from),
    ),
  ),
});

export const layerStep = McpToolAccess.toLayer(DesktopStepToolkit, {
  desktop_step: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(caller, (from) => DesktopSteps.run(input, from)),
  ),
});
