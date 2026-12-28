import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as BotSkills from "../../../bots/BotSkills.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { BotSkillsToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(BotSkillsToolkit, {
  t3_bot_skill_propose: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(
        scope,
        "t3_bot_skill_propose",
      );
      const skills = yield* BotSkills.BotSkills;
      const proposed = yield* skills.propose(thread.threadId, input).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: error.reason === "failed" ? "orchestration_error" : "invalid_request",
              message: error.message,
            }),
        ),
      );
      return { ...proposed, status: "pending" as const };
    }),
  ),
});
