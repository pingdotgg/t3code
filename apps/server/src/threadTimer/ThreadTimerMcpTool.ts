import {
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
import * as ThreadTimerService from "./ThreadTimerService.ts";

const TimerStartSuccess = Schema.Struct({
  elapsedSeconds: Schema.Number,
  remainingSeconds: Schema.Number,
  budgetSeconds: Schema.Number,
  startEpochMs: Schema.Number,
  deadlineEpochMs: Schema.Number,
  label: Schema.NullOr(Schema.String),
});

const TimerStatusSuccess = Schema.Struct({
  active: Schema.Boolean,
  elapsedSeconds: Schema.Number,
  remainingSeconds: Schema.Number,
  percentUsed: Schema.Number,
  expired: Schema.Boolean,
  budgetSeconds: Schema.optional(Schema.Number),
  startEpochMs: Schema.optional(Schema.Number),
  deadlineEpochMs: Schema.optional(Schema.Number),
  label: Schema.optional(Schema.NullOr(Schema.String)),
});

const TimerClearSuccess = Schema.Struct({
  cleared: Schema.Boolean,
});

export const ThreadTimerTool = Tool.make("t3_timer", {
  description:
    "Start, inspect, or clear a per-thread wall-clock time budget. Omit `threadId` for this thread. `start` requires positive `budgetSeconds` and accepts optional `label`. While active, every turn shows elapsed/remaining time and expiry actively notifies the thread.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    action: Schema.Literals(["start", "status", "clear"]),
    budgetSeconds: Schema.optional(Schema.Number),
    label: Schema.optional(Schema.String),
  }),
  success: Schema.Union([TimerStartSuccess, TimerStatusSuccess, TimerClearSuccess]),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Manage thread wall-clock timer")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, false);

export const handleThreadTimerTool = Effect.fn("mcp.threadTimer")(function* (input: {
  readonly threadId?: ThreadId | undefined;
  readonly action: "start" | "status" | "clear";
  readonly budgetSeconds?: number | undefined;
  readonly label?: string | undefined;
}) {
  const { projection } = yield* readThread(input.threadId);
  const serviceOpt = yield* Effect.serviceOption(ThreadTimerService.ThreadTimerService);
  if (Option.isNone(serviceOpt)) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Thread timer service is not available on this server.",
    });
  }
  const service = serviceOpt.value;
  const threadId = projection.thread.id;

  if (input.action === "start") {
    if (
      input.budgetSeconds === undefined ||
      !Number.isFinite(input.budgetSeconds) ||
      input.budgetSeconds <= 0
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "start requires a positive budgetSeconds.",
      });
    }
    return yield* service
      .start({
        threadId,
        budgetSeconds: input.budgetSeconds,
        ...(input.label === undefined ? {} : { label: input.label }),
      })
      .pipe(
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Failed to start thread timer.",
            }),
        ),
      );
  }

  if (input.action === "status") {
    return yield* service.status({ threadId }).pipe(
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Failed to read thread timer status.",
          }),
      ),
    );
  }

  return yield* service.clear({ threadId }).pipe(
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Failed to clear thread timer.",
        }),
    ),
  );
});
