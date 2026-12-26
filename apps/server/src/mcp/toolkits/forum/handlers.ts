import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import { forum } from "../../../orchestration-v2/ForumService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ForumToolkit } from "./tools.ts";

const forumFailure = (error: Error) => {
  const message =
    error instanceof Error && error.message.trim().length > 0
      ? Array.from(error.message).slice(0, 1000).join("")
      : "The All Hands request could not be completed.";
  return new OrchestratorMcpFailure({ code: "orchestration_error", message });
};

const handlers = {
  t3_forum: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext.pipe(
        Effect.flatMap((current) =>
          McpInvocationContext.requireThreadScope(current, McpInvocationContext.FORUM_TOOL_NAME),
        ),
      );
      if (!scope.capabilities.has("orchestration")) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This credential cannot control threads.",
        });
      }
      const result = yield* forum(scope.thread.threadId, input).pipe(Effect.mapError(forumFailure));
      return { result };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof ForumToolkit.tools>;

export const layer = McpToolAccess.toLayer(ForumToolkit, handlers);
