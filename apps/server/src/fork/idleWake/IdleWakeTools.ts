import {
  IDLE_WAKE_TOOL_NAME,
  IdleWakeScheduleInput,
  IdleWakeScheduleResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { loadCaller } from "../../mcp/threadAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { IdleWake } from "./IdleWake.ts";

const IdleWakeTool = Tool.make(IDLE_WAKE_TOOL_NAME, {
  description:
    "Schedule a one-shot wake of a thread at wakeAt, sent once the thread is idle and only while guardPath, if given, still exists on the server host. A pending wake with the same dedupKey on the thread is updated instead: it keeps the earlier time and takes the new guardPath and prompt.",
  parameters: IdleWakeScheduleInput,
  success: IdleWakeScheduleResult,
  failure: OrchestratorMcpFailure,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Schedule an idle wake")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  // Only `t3 thread idle-wake` and other outside clients call it, so it costs no thread context.
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

export const IdleWakeToolkit = Toolkit.make(IdleWakeTool);

// Whether a wake fires shows whether its guard file exists, so as for html_preview's path, only a
// caller that reads files without asking may name one.
const assertMayReadGuard = Effect.fn("IdleWakeTools.assertMayReadGuard")(function* (
  input: IdleWakeScheduleInput,
) {
  if (input.guardPath === undefined) return;
  const { limits } = yield* loadCaller();
  if (limits.runtimeMode !== "full-access") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only a full-access caller may name a guardPath.",
    });
  }
});

export const layerHandlers = McpToolAccess.toLayer(
  IdleWakeToolkit,
  Effect.gen(function* () {
    // A reference: the runtime's service when the server provides one, else one that refuses.
    const idleWake = yield* IdleWake;
    return {
      [IDLE_WAKE_TOOL_NAME]: McpToolAccess.writesOwnerWork("schedule idle wakes", (input) =>
        assertMayReadGuard(input).pipe(
          Effect.andThen(
            idleWake
              .schedule(input)
              .pipe(
                Effect.mapError(
                  (error) =>
                    new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
                ),
              ),
          ),
        ),
      ),
    };
  }),
);
