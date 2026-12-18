import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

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
  send_message: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      if (!McpInvocationContext.isBotMainCaller(yield* McpInvocationContext.McpInvocationContext)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only the bot conversation sends messages with send_message. Use send_to_user.",
        });
      }
      return {
        sentMessage: input.message,
        emotion: input.emotion,
        final: input.final,
        message: input.final
          ? "Shown to the user as your reply. End your turn with exactly the same text."
          : "Shown to the user. Don't repeat it.",
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof MessageToolkit.tools>;

export const layer = McpToolAccess.toLayer(MessageToolkit, handlers);
