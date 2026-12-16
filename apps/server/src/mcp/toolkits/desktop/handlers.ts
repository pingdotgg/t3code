import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as BotThreads from "../../../bots/BotThreads.ts";
import * as DesktopControl from "../../../desktopControl/DesktopControl.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DesktopActToolkit, DesktopObserveToolkit } from "./tools.ts";

/** Desktop control acts as the person at this Mac, which a bot thread (or its helpers) never is. */
const refuseBotThreads = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bot =
    scope.thread === undefined
      ? undefined
      : yield* (yield* BotThreads.BotThreads)
          .forThread(scope.thread.threadId)
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
            ),
          );
  if (scope.capabilities.has("bot") || bot !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Desktop control acts as the user at their Mac, which bots cannot do.",
    });
  }
});

export const layerObserve = McpToolAccess.toLayer(DesktopObserveToolkit, {
  desktop_observe: McpToolAccess.readsAsCaller((input) =>
    refuseBotThreads.pipe(
      Effect.andThen(DesktopControl.DesktopControl),
      Effect.flatMap((desktop) => desktop.observe(input)),
    ),
  ),
});

export const layerAct = McpToolAccess.toLayer(DesktopActToolkit, {
  desktop_act: McpToolAccess.actsAsCaller((input) =>
    refuseBotThreads.pipe(
      Effect.andThen(DesktopControl.DesktopControl),
      Effect.flatMap((desktop) => desktop.act(input)),
    ),
  ),
});
