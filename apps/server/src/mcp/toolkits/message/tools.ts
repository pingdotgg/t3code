import { BotEmotionLabel, OrchestratorMcpFailure } from "@t3tools/contracts";
import {
  SEND_MESSAGE_TOOL_NAME,
  SEND_TO_USER_MAX_LENGTH,
  SEND_TO_USER_TOOL_NAME,
} from "@t3tools/shared/toolOutput";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// Claude 5.1+ returns text written before a tool call only as a short summary; tool input arrives intact.
// It affects only the caller's thread, so read-only sandboxes and plan mode may use it.
const SendToUserTool = Tool.make(SEND_TO_USER_TOOL_NAME, {
  description:
    "Show the user a Markdown message in this thread, exactly as written, before your turn ends. Use it for content the user must read in full mid-turn, such as a draft, a code block, or what a question you are about to ask refers to. Don't repeat it in your reply.",
  parameters: Schema.Struct({
    message: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(SEND_TO_USER_MAX_LENGTH),
    ).annotate({ description: "Markdown, shown verbatim." }),
  }),
  success: Schema.Struct({
    sentMessage: Schema.String,
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Send a message to the user")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  // Claude Code defers MCP tools behind ToolSearch; Anthropic says to declare this from the first request.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

const SentEmotion = Schema.Struct({
  label: BotEmotionLabel.annotate({ description: "The feeling the message shows." }),
});

const SendMessageTool = Tool.make(SEND_MESSAGE_TOOL_NAME, {
  description: `Send the user a message in this bot conversation, with the emotion it shows. Use it for what you say to the user: an update while you keep working (\`final: false\`), and your reply as the turn's last call (\`final: true\`). After a final call succeeds, end your turn with exactly the same text; T3 Code shows it once. When a call fails, send the message again or write it as your reply. Messages longer than ${SEND_TO_USER_MAX_LENGTH.toLocaleString("en-US")} characters fail.`,
  parameters: Schema.Struct({
    message: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(SEND_TO_USER_MAX_LENGTH),
    ).annotate({ description: "Markdown, shown verbatim." }),
    emotion: SentEmotion,
    final: Schema.Boolean.annotate({
      description: "true for your reply that ends the turn, false for an update.",
    }),
  }),
  success: Schema.Struct({
    sentMessage: Schema.String,
    emotion: SentEmotion,
    final: Schema.Boolean,
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Send a bot message")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.botMainThreadOnly)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const MessageToolkit = Toolkit.make(SendToUserTool, SendMessageTool);
