import {
  BotNotes,
  OrchestratorMcpFailure,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as BotMemory from "../../../orchestration-v2/BotMemory.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";

const BOT_NOTES_TOOL_NAME = "t3_bot_notes";
const BOT_MESSAGE_TOOL_NAME = "t3_bot_message";

const BotMessage = TrimmedNonEmptyString.check(Schema.isMaxLength(120_000));

// Notes are the bot's, not the workspace's, so read-only sandboxes and plan mode may save them.
const BotNotesTool = Tool.make(BOT_NOTES_TOOL_NAME, {
  description:
    "Your notes as this chat's bot, shared by your chats. Omit `notes` to read them. Pass `notes` to replace them with what later chats should not rediscover, keeping what still holds. Empty clears them.",
  parameters: Schema.Struct({ notes: Schema.optional(BotNotes) }),
  success: Schema.Struct({ bot: Schema.String, notes: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    Settings.ServerSettingsService,
    BotMemory.BotMemoryService,
  ],
})
  .annotate(Tool.Title, "Bot notes")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotMessageTool = Tool.make(BOT_MESSAGE_TOOL_NAME, {
  description:
    "Send `message` to a bot or group chat by name, in its current chat. Starts that chat if it has none.",
  parameters: Schema.Struct({ bot: Schema.String, message: BotMessage }),
  success: Schema.Struct({ bot: Schema.String, threadId: ThreadId }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ThreadLaunchService.ThreadLaunchService,
    OrchestratorMcpService.OrchestratorMcpService,
    Settings.ServerSettingsService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Message a bot")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const BotToolkit = Toolkit.make(BotNotesTool, BotMessageTool);
