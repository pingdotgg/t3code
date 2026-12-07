import {
  ForkBotItems,
  type ForkBotItem,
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
    "End every bot run with this, on your own bot thread. `items`: your whole queue for the user, one entry per open ask (`decide`: a decision only they can make) or owed act (`do`: a message or act only they can do), each with your id for it, a summary of at most 120 characters, and an ISO `due` date when there is one; `[]` when nothing is open. The counts and whether something is due are derived from it. `status`: one line, under 80 characters, on where your area stands. The sidebar shows it on your row and the queue lists the items.",
  parameters: Schema.Struct({
    items: ForkBotItems.annotate({
      description:
        "Required. One entry per open ask (`decide`) or owed act (`do`), or `[]` if none. Counts are derived from it.",
    }).annotateKey({
      messageMissingKey:
        "Send `items`: one entry per open ask (`decide`) or owed act (`do`), or `[]` if none. Counts are derived from it.",
    }),
    status: Schema.String.check(Schema.isMaxLength(2000)),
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
  (input: { readonly items: ReadonlyArray<ForkBotItem>; readonly status: string }) =>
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
          // The report reads asks, owed and due from the items.
          asks: 0,
          status: input.status,
          due: false,
          items: input.items,
        })
        .pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
);
