import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  MESSAGE_USER_TOOL_NAME,
  SEND_TO_USER_MAX_LENGTH,
  SEND_TO_USER_TOOL_NAME,
  USER_STATUS_UPDATE_TOOL_NAME,
} from "@t3tools/shared/toolOutput";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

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

const MessageUserTool = Tool.make(MESSAGE_USER_TOOL_NAME, {
  description:
    "Send a Markdown message to the user, shown verbatim; all other text, tool calls, and thread reports are hidden. Use for user replies, combined results, urgent findings, or blocking questions, not per-step updates. Put any question in `question`; `message` takes brief context or results, not a repeat of it. If the user wrote meanwhile, this fails and returns their message; account for it and call again.",
  parameters: Schema.Struct({
    ...SendToUserTool.parametersSchema.fields,
    question: Schema.optional(
      Schema.Struct({
        text: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(500)).annotate({
          description:
            "Must stand alone for someone who forgot everything above: name the thing in plain words, why it matters, and what happens for each choice.",
        }),
        choices: Schema.optional(
          Schema.Array(Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(120)))
            .check(Schema.isMaxLength(6))
            .annotate({
              description:
                "Up to 6 short options, your recommendation first. The user can always type their own answer. Omit for open-ended questions.",
            }),
        ),
      }),
    ).annotate({
      description:
        "Ask the user without pausing your turn. Shows an alert card; their answer arrives as a message and leaves your other questions open. Any other message from them closes all. Put related open questions in one message when you can.",
    }),
  }),
  success: SendToUserTool.successSchema,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Message the user")
  // Plan mode and read-only sandboxes must not silence a captain.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.captainsOnly)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

const UserStatusUpdateTool = Tool.make(USER_STATUS_UPDATE_TOOL_NAME, {
  description: `Set the one-line status under this captain's title on its sidebar card as work moves on. Each call replaces the last and stays when idle, so never leave it claiming work that ended. The user may see only the latest one hours later, so each status must stand alone: name the work in words they know and where it stands, never thread counts or tool names (the card shows working state and thread count). Sends no message and does not answer the user: put anything they must know in \`${MESSAGE_USER_TOOL_NAME}\`, and call that one first when they write.`,
  parameters: Schema.Struct({
    status: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(80)).annotate({
      description:
        'One-line plain text, no Markdown, 35 characters or fewer (cuts off near 36; max 80). Name the work and state, not thread counts or tool names. Good: "PR triage: 2 fixes in review", "Login PR merged". Bad: "Final review", "CI queued".',
    }),
  }),
  success: Schema.Struct({ message: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Update sidebar status")
  // Like `message_user`, it changes nothing but what the user reads.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.captainsOnly)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const MessageToolkit = Toolkit.make(SendToUserTool, MessageUserTool, UserStatusUpdateTool);
