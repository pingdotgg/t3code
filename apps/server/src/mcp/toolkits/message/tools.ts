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
    "Send a Markdown message to the user, shown verbatim. In this thread they see only these messages; all other text, tool calls, and thread reports are hidden. When you need a decision or answer, put it in `question`, never only in `message`; it alerts them with a card. If the user wrote while you were working, this fails and returns what they wrote. Account for it, then call again.",
  parameters: Schema.Struct({
    ...SendToUserTool.parametersSchema.fields,
    question: Schema.optional(
      Schema.Struct({
        text: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(500)).annotate({
          description: "The single decision or question you need. Do not repeat it in `message`.",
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
        "Ask the user without pausing your turn. Shows a card; their answer arrives as a message. Anything else they write closes it.",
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
  description: `Set the one-line status under this captain's title on its sidebar card. Each call replaces the last one and stays when idle, so never leave it claiming work that ended. Update it when you start, change, or finish work, when a wake changes where the job stands, or before ending a turn if the line is no longer true. Skip it if nothing changed. Name the work or outcome, never helper threads or counts; the card already shows title, working state, live thread count, and prompts. Sends no message or notification and does not answer the user; when they write, call \`${MESSAGE_USER_TOOL_NAME}\` first.`,
  parameters: Schema.Struct({
    status: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(80)).annotate({
      description:
        'One-line plain text, no Markdown, 35 characters or fewer (cuts off around 36; max 80). Name the task or outcome, not workers or counts. Examples: "Investigating login timeout", "Fixes pushed, waiting on CI", "PRs merged; tests green".',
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
