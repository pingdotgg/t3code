import * as Effect from "effect/Effect";

import * as DesktopControl from "../../../desktopControl/DesktopControl.ts";
import * as TandemMemory from "../../../desktopControl/TandemMemory.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DesktopActToolkit, DesktopObserveToolkit } from "./tools.ts";

const caller = McpInvocationContext.McpInvocationContext.pipe(
  Effect.map((scope): DesktopControl.Caller => ({ threadId: scope.thread?.threadId })),
);

export const layerObserve = McpToolAccess.toLayer(DesktopObserveToolkit, {
  desktop_observe: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const from = yield* caller;
      const seen = yield* (yield* DesktopControl.DesktopControl).observe(input, from);
      const memory = yield* (yield* TandemMemory.TandemMemory).forTurn(from.threadId);
      return memory === undefined ? seen : { ...seen, memory };
    }),
  ),
});

export const layerAct = McpToolAccess.toLayer(DesktopActToolkit, {
  desktop_act: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(Effect.all([DesktopControl.DesktopControl, caller]), ([desktop, from]) =>
      desktop.act(input, from),
    ),
  ),
  desktop_remember: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(TandemMemory.TandemMemory, (memory) => memory.remember(input)),
  ),
});
