import * as Effect from "effect/Effect";

import * as DesktopControl from "../../../desktopControl/DesktopControl.ts";
import * as TandemMemory from "../../../desktopControl/TandemMemory.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as DesktopSteps from "../../../desktopControl/Steps.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DesktopActToolkit, DesktopObserveToolkit, DesktopStepToolkit } from "./tools.ts";

const caller = McpInvocationContext.McpInvocationContext.pipe(
  Effect.map((scope): DesktopControl.Caller => ({ threadId: scope.thread?.threadId })),
);

// Whichever desktop call comes first in a run carries the note: `open "App"` needs no look first.
const withMemory = <A extends object>(result: A, memory: string | undefined) =>
  memory === undefined ? result : { ...result, memory };

export const layerObserve = McpToolAccess.toLayer(DesktopObserveToolkit, {
  desktop_observe: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const from = yield* caller;
      const seen = yield* (yield* DesktopControl.DesktopControl).observe(input, from);
      const shell =
        from.threadId === undefined
          ? null
          : yield* (yield* ThreadManagementService.ThreadManagementService)
              .getThreadShell(from.threadId)
              .pipe(Effect.orElseSucceed(() => null));
      const memory = yield* TandemMemory.TandemMemory;
      return withMemory(seen, yield* memory.forTurn(from.threadId, shell?.activeRunId ?? null));
    }),
  ),
});

export const layerAct = McpToolAccess.toLayer(DesktopActToolkit, {
  desktop_act: McpToolAccess.actsAsCaller((input, run) =>
    Effect.gen(function* () {
      const from = yield* caller;
      const done = yield* (yield* DesktopControl.DesktopControl).act(input, from);
      const memory = yield* TandemMemory.TandemMemory;
      return withMemory(done, yield* memory.forTurn(from.threadId, run));
    }),
  ),
  desktop_remember: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(TandemMemory.TandemMemory, (memory) => memory.remember(input)),
  ),
});

export const layerStep = McpToolAccess.toLayer(DesktopStepToolkit, {
  desktop_step: McpToolAccess.actsAsCaller((input, run) =>
    Effect.gen(function* () {
      const from = yield* caller;
      const done = yield* DesktopSteps.run(input, from);
      const memory = yield* TandemMemory.TandemMemory;
      return withMemory(done, yield* memory.forTurn(from.threadId, run));
    }),
  ),
});
