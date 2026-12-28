import {
  BotAvatarCharacter,
  BotAvatarColor,
  BotAvatarId,
  BotKillSwitchResult,
  BotKind,
} from "@t3tools/contracts/bots";
import { BotId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { BrowserProfileId } from "@t3tools/contracts/browserProfile";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as BotSafety from "../../../bots/BotSafety.ts";
import * as BotSecretRequests from "../../../bots/BotSecretRequests.ts";
import * as BotSecretUse from "../../../bots/BotSecretUse.ts";
import * as BotService from "../../../bots/BotService.ts";
import * as BotThreads from "../../../bots/BotThreads.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const BOT_LIST_TOOL = "t3_bot_list";
export const BOT_CREATE_TOOL = "t3_bot_create";
export const BOT_MESSAGE_TOOL = "t3_bot_message";
export const BOT_MESSAGE_OWNER_TOOL = "t3_bot_message_owner";
export const BOT_KILL_SWITCH_TOOL = "t3_bot_kill_switch";
export const BOT_REQUEST_SECRET_TOOL = "t3_bot_request_secret";
export const BOT_SECRETS_TOOL = "bot_secrets";

const BotFleetRuntimeMode = Schema.Literals(["auto", "approval-required", "full-access"]);

const BotListItem = Schema.Struct({
  id: BotId,
  name: TrimmedNonEmptyString,
  kind: BotKind,
  avatar: Schema.optionalKey(BotAvatarId),
  avatarColor: Schema.optionalKey(BotAvatarColor),
  avatarCharacter: Schema.optionalKey(BotAvatarCharacter),
  enabled: Schema.Boolean,
  instructionsPreview: Schema.String,
  brainPath: Schema.optionalKey(TrimmedNonEmptyString),
  latestThreadId: Schema.optionalKey(ThreadId),
  modelSelection: ModelSelection,
});

const CreatedBotSummary = Schema.Struct({
  id: BotId,
  name: TrimmedNonEmptyString,
  kind: BotKind,
  avatar: Schema.optionalKey(BotAvatarId),
  avatarColor: Schema.optionalKey(BotAvatarColor),
  avatarCharacter: Schema.optionalKey(BotAvatarCharacter),
  enabled: Schema.Boolean,
  brainPath: Schema.optionalKey(TrimmedNonEmptyString),
  browserProfileId: Schema.optionalKey(BrowserProfileId),
  latestThreadId: Schema.optionalKey(ThreadId),
});

const BotListTool = Tool.make(BOT_LIST_TOOL, {
  description:
    "List the owner's bots with their ids, kinds, models, brain paths, and latest thread ids. Pass `includeDisabled: true` to include turned-off bots.",
  parameters: Schema.Struct({
    includeDisabled: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    bots: Schema.Array(BotListItem),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
})
  .annotate(Tool.Title, "List bots")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileBotsOff);

const BotCreateTool = Tool.make(BOT_CREATE_TOOL, {
  description:
    "Create a new bot with its own dedicated brain folder, browser profile, and onboarding kickoff. Omit `modelSelection` inside a bot thread to inherit your own model; pass it explicitly from a regular thread.",
  parameters: Schema.Struct({
    name: TrimmedNonEmptyString,
    instructions: TrimmedNonEmptyString.check(Schema.isMaxLength(20_000)),
    kind: Schema.optionalKey(BotKind),
    avatar: Schema.optionalKey(BotAvatarId),
    avatarColor: Schema.optionalKey(BotAvatarColor),
    avatarCharacter: Schema.optionalKey(BotAvatarCharacter),
    modelSelection: Schema.optionalKey(ModelSelection),
    runtimeMode: Schema.optionalKey(BotFleetRuntimeMode),
    wake: Schema.optionalKey(
      Schema.Struct({
        mentions: Schema.optionalKey(Schema.Boolean),
        directMessages: Schema.optionalKey(Schema.Boolean),
        routines: Schema.optionalKey(Schema.Boolean),
      }),
    ),
    allowTools: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
    denyTools: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
    mcpServers: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
    enabled: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    bot: CreatedBotSummary,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
    BotThreads.BotThreads,
  ],
})
  .annotate(Tool.Title, "Create bot")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileBotsOff);

const BotMessageTool = Tool.make(BOT_MESSAGE_TOOL, {
  description:
    "Message another bot by `botId` (from `t3_bot_list`), waking it in its conversation thread with you. Its reply arrives in your thread as a new message when it finishes, so end your turn rather than wait or poll. The UI links the conversation; don't paste its thread id into replies. Chains cap at 3 hops; a bot cannot message itself.",
  parameters: Schema.Struct({
    botId: BotId,
    text: TrimmedNonEmptyString,
    conversationKey: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    botId: BotId,
    botName: TrimmedNonEmptyString,
    threadId: ThreadId,
    conversationKey: TrimmedNonEmptyString,
    replyDelivery: TrimmedNonEmptyString,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
    BotThreads.BotThreads,
  ],
})
  .annotate(Tool.Title, "Message bot")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileBotsOff);

const BotMessageOwnerTool = Tool.make(BOT_MESSAGE_OWNER_TOOL, {
  description:
    "From a bot thread outside your main chat with your owner (a bot-to-bot message, routine, or proactive check), post a message or request into that main chat. It wakes you there with your full history and tools, and your owner sees it. Don't call it from the main chat itself; reply there directly.",
  parameters: Schema.Struct({
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(10_000)),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    delivered: Schema.Boolean,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
    BotThreads.BotThreads,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Message owner")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileBotsOff);

const BotKillSwitchTool = Tool.make(BOT_KILL_SWITCH_TOOL, {
  description:
    "Stop a bot everywhere when the user asks: turn it off, pause its routines, revoke its Slack token, audit it. `drill` keeps the Slack token.",
  parameters: Schema.Struct({
    botId: BotId,
    reason: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
    drill: Schema.optionalKey(Schema.Boolean),
  }),
  success: BotKillSwitchResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotSafety.BotSafety,
  ],
})
  .annotate(Tool.Title, "Kill switch for a bot")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileBotsOff);

const BotRequestSecretTool = Tool.make(BOT_REQUEST_SECRET_TOOL, {
  description:
    "Ask your owner for a credential in The Hub's secret card. Never ask for secrets in chat.",
  parameters: Schema.Struct({
    keyName: TrimmedNonEmptyString,
    serviceTitle: TrimmedNonEmptyString,
    approvedHost: TrimmedNonEmptyString,
  }),
  success: Schema.Struct({ requestId: TrimmedNonEmptyString, expiresAt: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotThreads.BotThreads,
    BotSecretRequests.BotSecretRequests,
  ],
})
  .annotate(Tool.Title, "Request a secret")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileBotsOff);

const BotSecretsTool = Tool.make(BOT_SECRETS_TOOL, {
  description:
    "List the secrets your owner saved for you, by name and host. Values are never shown.",
  success: Schema.Struct({
    secrets: Schema.Array(
      Schema.Struct({
        keyName: Schema.String,
        approvedHost: Schema.String,
        savedAt: Schema.String,
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BotThreads.BotThreads,
    BotSecretUse.BotSecretUse,
  ],
})
  .annotate(Tool.Title, "List my secrets")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileBotsOff);

export const BotFleetToolkit = Toolkit.make(
  BotListTool,
  BotCreateTool,
  BotMessageTool,
  BotMessageOwnerTool,
  BotKillSwitchTool,
  BotRequestSecretTool,
  BotSecretsTool,
);
