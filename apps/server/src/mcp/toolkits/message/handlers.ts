import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as VoiceUpdates from "../../../voiceUpdates/VoiceUpdates.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { MessageToolkit } from "./tools.ts";

const handlers = {
  send_to_user: McpToolAccess.actsAsCaller((input) =>
    Effect.succeed({
      sentMessage: input.message,
      message: "Shown to the user. Don't repeat it.",
    }),
  ),
  speak_to_user: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const thread = yield* McpInvocationContext.requireThreadScope(scope, "speak_to_user");
      const voice = yield* VoiceUpdates.VoiceUpdates;
      const { spokenOn } = yield* voice
        .speak({
          threadId: thread.thread.threadId,
          providerInstanceId: thread.thread.providerInstanceId,
          message: input.message,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: error.reason === "not_active" ? "parent_not_active" : "orchestration_error",
                message: error.message,
              }),
          ),
        );
      return { spokenOn, message: `Spoken on ${spokenOn}` };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof MessageToolkit.tools>;

export const layer = McpToolAccess.toLayer(MessageToolkit, handlers);
