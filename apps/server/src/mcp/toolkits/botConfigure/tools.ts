import { BotAccess, BotOwnerGateway, BotWake } from "@t3tools/contracts/bots";
import { BotId, SecretRef, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { KeybindingCommand, KeybindingValue, KeybindingWhen } from "@t3tools/contracts/keybindings";
import { McpServerName } from "@t3tools/contracts/agentTools";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId, ProviderInstanceMutation } from "@t3tools/contracts/providerInstance";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as BotConfigChanges from "../../../bots/BotConfigChanges.ts";
import * as BotService from "../../../bots/BotService.ts";
import * as BotThreads from "../../../bots/BotThreads.ts";
import * as IssueTrackerConnections from "../../../issue/IssueTrackerConnections.ts";
import * as Keybindings from "../../../keybindings.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderAuthService from "../../../provider/ProviderAuthService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as SourceControlSignIn from "../../../sourceControl/SourceControlSignIn.ts";
import * as TeamRelay from "../../../teamRelay/TeamRelay.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSignInNotices from "../../McpSignInNotices.ts";

const SETTINGS_READ_TOOL = "t3_settings_read";
const SETTINGS_UPDATE_TOOL = "t3_settings_update";
const CONNECTION_START_TOOL = "t3_connection_start";
const CONNECTION_STATUS_TOOL = "t3_connection_status";
const BOT_UPDATE_TOOL = "t3_bot_update";
const KEYBINDINGS_READ_TOOL = "t3_keybindings_read";
const KEYBINDING_UPSERT_TOOL = "t3_keybinding_upsert";
const KEYBINDING_REMOVE_TOOL = "t3_keybinding_remove";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ThreadCommandExecutor.ThreadCommandExecutor,
    Settings.ServerSettingsService,
    BotThreads.BotThreads,
    BotConfigChanges.BotConfigChanges,
    SecretRequests.SecretRequests,
  ],
};

const Reason = Schema.optionalKey(
  TrimmedNonEmptyString.check(Schema.isMaxLength(500)).annotate({
    description: "Why, in a few words, for the owner's audit log.",
  }),
);

const Change = Schema.Struct({
  /** Set when a bot made the change; the owner can undo it from the notice. */
  changeId: Schema.optionalKey(Schema.String),
  notRestoredByUndo: Schema.optionalKey(Schema.Array(Schema.String)),
});

const SettingsReadTool = Tool.make(SETTINGS_READ_TOOL, {
  ...shared,
  description:
    "Read this server's settings, the same ones Settings changes. A secret shows only as `set` or `unset`. Pass `keys` to read only those. Client preferences kept in the browser are not here.",
  parameters: Schema.Struct({
    keys: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  }),
  success: Schema.Struct({
    settings: Schema.Record(Schema.String, Schema.Unknown),
    keys: Schema.Record(Schema.String, Schema.String),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileBotsOff);

const SettingsUpdateTool = Tool.make(SETTINGS_UPDATE_TOOL, {
  ...shared,
  description:
    "Change this server's settings with a patch, exactly as Settings would: same keys, same checks. Omitted keys are unchanged; in keyed collections such as `mcpServers`, `null` removes an entry. A secret field takes only `{ secretRef, prefix? }` from the owner's secret card (`request_secret`), never a value. A bot's change is logged and its owner can undo it.",
  parameters: Schema.Struct({
    patch: Schema.Record(Schema.String, Schema.Unknown),
    providerInstanceMutation: Schema.optionalKey(ProviderInstanceMutation),
    reason: Reason,
  }),
  success: Schema.Struct({
    changed: Schema.Array(Schema.String),
    ...Change.fields,
  }),
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileBotsOff);

const SignInStatus = Schema.Literals(["needs-owner-click", "done", "failed"]);

const ConnectionStartTool = Tool.make(CONNECTION_START_TOOL, {
  ...shared,
  dependencies: [
    ...shared.dependencies,
    McpSignIn.McpSignIn,
    McpSignInNotices.McpSignInNotices,
    SourceControlSignIn.SourceControlSignIn,
    TeamRelay.TeamRelay,
    IssueTrackerConnections.IssueTrackerConnections,
    ProviderAuthService.ProviderAuthService,
    ServerSecretStore.ServerSecretStore,
    BotService.BotService,
  ],
  description:
    "Start a sign-in or connection the way Settings starts it. `needs-owner-click` returns a link (and a code for GitHub) for the owner: send it with `t3_bot_message_owner` or say it in your reply. MCP servers: add the server first with `t3_mcp_server_update`; the sign-in card appears in this thread. Issue trackers and team bots' Slack apps take credentials only as `secretRef`s from `request_secret`.",
  parameters: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("mcp"), server: McpServerName, reason: Reason }),
    Schema.Struct({ kind: Schema.Literal("truSphere"), reason: Reason }),
    Schema.Struct({
      kind: Schema.Literal("github"),
      provider: Schema.optionalKey(SourceControlProviderKind),
      host: Schema.optionalKey(TrimmedNonEmptyString),
      reason: Reason,
    }),
    Schema.Struct({
      kind: Schema.Literal("issueTracker"),
      tracker: IssueTrackerKind,
      tokenRef: SecretRef,
      fields: Schema.optionalKey(Schema.Record(Schema.String, TrimmedNonEmptyString)),
      reason: Reason,
    }),
    Schema.Struct({
      kind: Schema.Literal("provider"),
      instanceId: ProviderInstanceId,
      reason: Reason,
    }),
    Schema.Struct({
      kind: Schema.Literal("slackBot"),
      botId: BotId,
      botTokenRef: SecretRef,
      appTokenRef: SecretRef,
      linkBaseUrl: Schema.optionalKey(TrimmedNonEmptyString),
      reason: Reason,
    }),
  ]),
  success: Schema.Struct({
    status: SignInStatus,
    url: Schema.optionalKey(Schema.String),
    code: Schema.optionalKey(Schema.String),
    detail: Schema.optionalKey(Schema.String),
    ...Change.fields,
  }),
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileBotsOff);

const ConnectionStatusTool = Tool.make(CONNECTION_STATUS_TOOL, {
  ...shared,
  dependencies: [
    ...shared.dependencies,
    McpSignIn.McpSignIn,
    TeamRelay.TeamRelay,
    IssueTrackerConnections.IssueTrackerConnections,
  ],
  description:
    "List what this server is connected to: MCP servers and their sign-ins, Messaging and TruSphere, and issue trackers.",
  success: Schema.Struct({
    mcpServers: Schema.Array(Schema.Struct({ name: Schema.String, signIn: Schema.String })),
    messaging: Schema.Struct({ state: Schema.String, account: Schema.NullOr(Schema.String) }),
    issueTrackers: Schema.Array(
      Schema.Struct({
        tracker: Schema.String,
        connected: Schema.Boolean,
        account: Schema.NullOr(Schema.String),
      }),
    ),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileBotsOff);

const BotUpdateTool = Tool.make(BOT_UPDATE_TOOL, {
  ...shared,
  dependencies: [...shared.dependencies, BotService.BotService, SecureRandom.SecureRandom],
  description:
    "Change one of the owner's bots, as its editor in Settings would: instructions, model, mode, wake, tool policy, owner gateway, access list. Omitted fields keep their value. Turning a bot on or off is the owner's alone.",
  parameters: Schema.Struct({
    botId: BotId,
    name: Schema.optionalKey(TrimmedNonEmptyString),
    instructions: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(20_000))),
    modelSelection: Schema.optionalKey(ModelSelection),
    runtimeMode: Schema.optionalKey(RuntimeMode),
    wake: Schema.optionalKey(BotWake),
    allowTools: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
    denyTools: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
    mcpServers: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
    ownerGateway: Schema.optionalKey(BotOwnerGateway),
    access: Schema.optionalKey(BotAccess),
    enabled: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Refused: only the owner turns a bot on or off.",
    }),
    reason: Reason,
  }),
  success: Schema.Struct({ botId: BotId, ...Change.fields }),
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileBotsOff);

/** A rule as Settings saves it; the handler checks `command` against this. */
export const KeybindingRule = Schema.Struct({
  key: KeybindingValue,
  command: KeybindingCommand,
  when: Schema.optionalKey(KeybindingWhen),
});

// The command list is long, so it is advertised as a string and checked by the handler.
const KeybindingRuleInput = Schema.Struct({
  ...KeybindingRule.fields,
  command: TrimmedNonEmptyString.annotate({
    description: "A command, as `t3_keybindings_read` lists them.",
  }),
});

const KeybindingsReadTool = Tool.make(KEYBINDINGS_READ_TOOL, {
  ...shared,
  dependencies: [...shared.dependencies, Keybindings.Keybindings],
  description: "List The Hub's keyboard shortcuts as Settings → Keybindings shows them.",
  success: Schema.Struct({
    keybindings: Schema.Array(Schema.Unknown),
    issues: Schema.Array(Schema.Unknown),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileBotsOff);

const KeybindingUpsertTool = Tool.make(KEYBINDING_UPSERT_TOOL, {
  ...shared,
  dependencies: [...shared.dependencies, Keybindings.Keybindings],
  description:
    "Add a keyboard shortcut, or with `replace` change an existing one, as Settings → Keybindings does.",
  parameters: Schema.Struct({
    ...KeybindingRuleInput.fields,
    replace: Schema.optionalKey(KeybindingRuleInput),
    reason: Reason,
  }),
  success: Schema.Struct({ ...Change.fields }),
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileBotsOff);

const KeybindingRemoveTool = Tool.make(KEYBINDING_REMOVE_TOOL, {
  ...shared,
  dependencies: [...shared.dependencies, Keybindings.Keybindings],
  description: "Remove a keyboard shortcut, as Settings → Keybindings does.",
  parameters: Schema.Struct({ ...KeybindingRuleInput.fields, reason: Reason }),
  success: Schema.Struct({ ...Change.fields }),
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileBotsOff);

export const BotConfigureToolkit = Toolkit.make(
  SettingsReadTool,
  SettingsUpdateTool,
  ConnectionStartTool,
  ConnectionStatusTool,
  BotUpdateTool,
  KeybindingsReadTool,
  KeybindingUpsertTool,
  KeybindingRemoveTool,
);

export const configureToolNames = [
  SETTINGS_READ_TOOL,
  SETTINGS_UPDATE_TOOL,
  CONNECTION_START_TOOL,
  CONNECTION_STATUS_TOOL,
  BOT_UPDATE_TOOL,
  KEYBINDINGS_READ_TOOL,
  KEYBINDING_UPSERT_TOOL,
  KEYBINDING_REMOVE_TOOL,
] as const;
