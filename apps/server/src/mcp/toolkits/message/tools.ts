import { OrchestratorMcpFailure } from "@t3tools/contracts";
import {
  SEND_TO_USER_MAX_LENGTH,
  SEND_TO_USER_TOOL_NAME,
  SPEAK_TO_USER_MAX_LENGTH,
  SPEAK_TO_USER_TOOL_NAME,
} from "@t3tools/shared/toolOutput";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as VoiceUpdates from "../../../voiceUpdates/VoiceUpdates.ts";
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

// Plays on the device the user touched last and waits briefly for it to say it is playing. The
// chat's consent is checked and asked for on the server; an error always says why nothing played.
const SpeakToUserTool = Tool.make(SPEAK_TO_USER_TOOL_NAME, {
  description:
    "Say one short line out loud on the device the user used last, such as when you need them to do something (approve, log in, plug in a device, run a command, decide), when a step waits on something slow, or when you are blocked or done after a long wait. One or two sentences; put the detail in text. The line also appears in the thread as text. If it errors, carry on in text; if voice is off in this chat, don't ask again.",
  parameters: Schema.Struct({
    message: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(SPEAK_TO_USER_MAX_LENGTH),
    ).annotate({ description: "What to say, in one or two plain sentences." }),
  }),
  success: Schema.Struct({
    spokenOn: Schema.String,
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    VoiceUpdates.VoiceUpdates,
  ],
})
  .annotate(Tool.Title, "Speak to the user")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const MessageToolkit = Toolkit.make(SendToUserTool, SpeakToUserTool);
