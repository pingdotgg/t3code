import {
  ForkBotReport,
  type ForkBotItem,
  NonNegativeInt,
  OrchestrationV2DispatchCommandResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { dispatchFailure, newCommandId, readThread } from "../../threadAccess.ts";

export const ForkBotStatusTool = Tool.make("t3_bot_status", {
  description:
    "End every bot run with this, on your own bot thread. `items`: the user's queue from you, each a `decide` (a decision only they can make) or a `do` (a message or act only they can do), with your id for it, a summary of at most 120 characters, and an ISO `due` date when there is one; the counts and `due` are read from it. Without `items`, send `asks` (decisions) and `owed` (acts), with `due: true` only if a counted one is due within 48 hours. `status`: one line, under 80 characters, on where your area stands. The sidebar shows it on your row and the queue lists the items.",
  parameters: Schema.Struct({
    items: ForkBotReport.fields.items,
    asks: Schema.optional(NonNegativeInt),
    owed: Schema.optional(NonNegativeInt),
    status: Schema.String.check(Schema.isMaxLength(2000)),
    due: Schema.optional(Schema.Boolean),
  }),
  success: OrchestrationV2DispatchCommandResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  // It writes only the caller's own thread, so a read-only or plan-mode bot can still report.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const forkBotStatusHandler = McpToolAccess.actsAsCaller(
  (input: {
    readonly items?: ReadonlyArray<ForkBotItem> | undefined;
    readonly asks?: number | undefined;
    readonly owed?: number | undefined;
    readonly status: string;
    readonly due?: boolean | undefined;
  }) =>
    Effect.gen(function* () {
      if (input.items === undefined && input.asks === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Send `items`, or `asks` with the number of decisions waiting on the user.",
        });
      }
      if (
        input.items === undefined &&
        input.due === true &&
        (input.asks ?? 0) === 0 &&
        (input.owed ?? 0) === 0
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "`due: true` needs something counted: set `asks` or `owed` to the items that are due, or drop `due`.",
        });
      }
      const { threads, projection } = yield* readThread();
      if (!projection.thread.botId) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "This thread has no bot. Only a bot thread reports its status.",
        });
      }
      const result = yield* threads
        .dispatch({
          type: "thread.bot.report",
          commandId: yield* newCommandId(),
          threadId: projection.thread.id,
          asks: input.asks ?? 0,
          ...(input.owed === undefined ? {} : { owed: input.owed }),
          status: input.status,
          due: input.due ?? false,
          ...(input.items === undefined ? {} : { items: input.items }),
        })
        .pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
);
