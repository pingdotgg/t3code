import {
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
    "End every bot run with this, on your own bot thread. `asks`: questions or decisions waiting on the user. `status`: one line, under 80 characters, on what you did or need. `due`: true if something is due within 48 hours. The sidebar shows it on your row.",
  parameters: Schema.Struct({
    asks: NonNegativeInt,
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
  (input: { readonly asks: number; readonly status: string; readonly due?: boolean | undefined }) =>
    Effect.gen(function* () {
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
          asks: input.asks,
          status: input.status,
          due: input.due ?? false,
        })
        .pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
);
