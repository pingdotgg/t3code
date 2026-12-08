import {
  GoalWatchdogThreadState,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { readThread } from "../mcp/threadAccess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as GoalWatchdogService from "./GoalWatchdogService.ts";

export const GoalWatchdogTool = Tool.make("t3_goal_watchdog", {
  description:
    "Enable, disable, or inspect the per-thread goal watchdog (keeps the parent thread going until `<!-- GOAL_COMPLETE -->` or `<!-- GOAL_CANCELLED -->`, and shows the active banner to the user with one-click cancel). Omit `threadId` for this thread.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    action: Schema.Literals(["enable", "disable", "status"]),
  }),
  success: Schema.Struct({
    state: Schema.NullOr(GoalWatchdogThreadState),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Manage thread goal watchdog")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, false);

export const handleGoalWatchdogTool = Effect.fn("mcp.goalWatchdog")(function* (input: {
  readonly threadId?: ThreadId | undefined;
  readonly action: "enable" | "disable" | "status";
}) {
  const { projection } = yield* readThread(input.threadId);
  const serviceOpt = yield* Effect.serviceOption(GoalWatchdogService.GoalWatchdogService);
  if (Option.isNone(serviceOpt)) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Goal watchdog service is not available on this server.",
    });
  }
  const service = serviceOpt.value;
  const threadId = projection.thread.id;
  if (input.action === "status") {
    return yield* service.get({ threadId }).pipe(
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Failed to read goal watchdog state.",
          }),
      ),
    );
  }
  return yield* service.set({ threadId, enabled: input.action === "enable" }).pipe(
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Failed to update goal watchdog state.",
        }),
    ),
  );
});
