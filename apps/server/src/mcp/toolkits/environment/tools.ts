import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import {
  clampedPositiveInt,
  OrchestratorMcpEnvironmentTarget,
} from "@t3tools/contracts/baseSchemas";
import { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SERVER_UPDATE_RECEIPTS_MAX, ServerUpdateReceipt } from "@t3tools/contracts/serverUpdate";
import {
  BackgroundActivityProfile,
  BackgroundActivityProfileSelection,
  ServerSettings,
  ServerSettingsPatch,
  ProviderUpdatesChoice,
  UsageLimitRecoveryChoice,
} from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as UpdateReceipts from "../../../cloud/updateReceipts.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Settings from "../../../serverSettings.ts";
import * as SharedSettings from "../../../sharedSettings/SharedSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const PreferenceFields = {
  defaultModelSelection: ServerSettings.fields.defaultModelSelection,
  scheduledTaskModelSelection: ServerSettings.fields.scheduledTaskModelSelection,
  delegatedTaskModelSelections: ServerSettings.fields.delegatedTaskModelSelections,
  defaultThreadEnvMode: ServerSettings.fields.defaultThreadEnvMode,
  newWorktreesStartFromOrigin: ServerSettings.fields.newWorktreesStartFromOrigin,
  enableProviderUpdateChecks: ServerSettings.fields.enableProviderUpdateChecks,
  installUpdatesAutomatically: ServerSettings.fields.installUpdatesAutomatically,
  automaticUpdateTime: ServerSettings.fields.automaticUpdateTime,
  providerUpdates: Schema.Union([ProviderUpdatesChoice, Schema.Literal("custom")]),
  usageLimitRecovery: Schema.Union([UsageLimitRecoveryChoice, Schema.Literal("custom")]),
  snoozeLimitedThreads: Schema.optionalKey(Schema.Boolean),
  // Older linked machines omit these preferences from their responses.
  redeemUsageResets: ServerSettingsPatch.fields.redeemUsageResets,
  maxPlanResetWaitHours: ServerSettingsPatch.fields.maxPlanResetWaitHours,
  backgroundActivity: Schema.Struct({ profile: BackgroundActivityProfileSelection }),
  sourceControlWritingStyle: Schema.Struct({
    mode: Schema.String,
    followChangeRequestTemplates: Schema.Boolean,
    customInstructions: Schema.String,
    truncated: Schema.Boolean,
  }),
};
// Optional so an answer forwarded from a linked machine on an older version still decodes.
const ProviderAccounts = Schema.optionalKey(
  Schema.Record(
    ProviderInstanceId,
    Schema.Struct({
      driver: ProviderDriverKind,
      displayName: Schema.optionalKey(Schema.String),
      sharedWithMachines: Schema.Boolean,
      config: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
);
const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerEnvironment.ServerEnvironment,
    Settings.ServerSettingsService,
    SharedSettings.SharedSettings,
    ProviderRegistry.ProviderRegistry,
    ThreadCommandExecutor.ThreadCommandExecutor,
  ],
};
const EnvironmentReadTool = Tool.make("t3_environment_read", {
  ...shared,
  description:
    "Read this server's identity, preferences, model defaults, and the config fields each provider account shares (providerAccounts). Providers and models: `orchestrator_capabilities`.",
  parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget }),
  success: Schema.Struct({
    environmentId: ExecutionEnvironmentDescriptor.fields.environmentId,
    label: Schema.String,
    serverVersion: Schema.String,
    // Optional so an answer forwarded from a linked machine on an older version still decodes.
    serverCommitSha: Schema.optionalKey(Schema.NullOr(Schema.String)),
    buildDirty: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
    gitVersion: Schema.optionalKey(Schema.NullOr(Schema.String)),
    platform: ExecutionEnvironmentDescriptor.fields.platform,
    preferences: Schema.Struct(PreferenceFields),
    providerAccounts: ProviderAccounts,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const EnvironmentPreferencesTool = Tool.make("t3_environment_preferences_update", {
  ...shared,
  description:
    'Update server preferences/model defaults, also on full-access linked machines. Live full-access/default callers only. Omitted fields stay; null clears a role; customInstructions: \'\' clears it. providerUpdates: off/notify/automatic; overrides enableProviderUpdateChecks. Checks off disables automatic updates; automatic enables checks. installUpdatesAutomatically: enable daily release installs; automaticUpdateTime: server-local time (24-hour HH:MM, default 03:00). usageLimitRecovery: off/resume/switch-and-resume; snoozeLimitedThreads hides independently. Legacy snooze hides with recovery off. Switching is opt-in; some providers forbid extra accounts to bypass limits. Set redeemUsageResets for banked resets and maxPlanResetWaitHours for the plan reset wait limit. allMachines: true shares the change with machines that follow shared settings, even if off now. providerAccounts {accountId: {field: value}} sets only config fields t3_environment_read lists for that account, checked like its settings form; Claude autoCompactWindow is a string from "100000" to "1000000", "" for the default. An added account\'s change reaches machines that follow shared settings (sharedWithMachines); allMachines also shares a value already set here, and refuses built-in accounts, whose fields stay on each machine.',
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    defaultModelSelection: ServerSettingsPatch.fields.defaultModelSelection,
    scheduledTaskModelSelection: ServerSettingsPatch.fields.scheduledTaskModelSelection,
    delegatedTaskModelSelections: ServerSettingsPatch.fields.delegatedTaskModelSelections,
    defaultThreadEnvMode: ServerSettingsPatch.fields.defaultThreadEnvMode,
    newWorktreesStartFromOrigin: ServerSettingsPatch.fields.newWorktreesStartFromOrigin,
    enableProviderUpdateChecks: ServerSettingsPatch.fields.enableProviderUpdateChecks,
    installUpdatesAutomatically: ServerSettingsPatch.fields.installUpdatesAutomatically,
    automaticUpdateTime: ServerSettingsPatch.fields.automaticUpdateTime,
    providerUpdates: Schema.optionalKey(ProviderUpdatesChoice),
    usageLimitRecovery: Schema.optionalKey(
      Schema.Union([UsageLimitRecoveryChoice, Schema.Literal("snooze")]),
    ),
    snoozeLimitedThreads: ServerSettingsPatch.fields.snoozeLimitedThreads,
    redeemUsageResets: ServerSettingsPatch.fields.redeemUsageResets,
    maxPlanResetWaitHours: ServerSettingsPatch.fields.maxPlanResetWaitHours,
    backgroundActivity: Schema.optionalKey(Schema.Struct({ profile: BackgroundActivityProfile })),
    sourceControlWritingStyle: ServerSettingsPatch.fields.sourceControlWritingStyle,
    providerAccounts: Schema.optionalKey(
      Schema.Record(ProviderInstanceId, Schema.Record(Schema.String, Schema.Unknown)),
    ),
    allMachines: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({ ...PreferenceFields, providerAccounts: ProviderAccounts }),
}).annotate(Tool.Destructive, true);
const EnvironmentUpdateReceiptsTool = Tool.make("t3_environment_update_receipts", {
  ...shared,
  dependencies: [...shared.dependencies, UpdateReceipts.UpdateReceipts],
  description:
    "Read this server's update receipts, newest first: versions, drain time, turns cut per provider, lost commands, installer outcome and log, and each warm thread's first-turn cache-read ratio after the update.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    limit: Schema.optional(clampedPositiveInt(SERVER_UPDATE_RECEIPTS_MAX)).annotate({
      description: "Default 10.",
    }),
  }),
  success: Schema.Struct({ receipts: Schema.Array(ServerUpdateReceipt) }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
export const EnvironmentToolkit = Toolkit.make(
  EnvironmentReadTool,
  EnvironmentPreferencesTool,
  EnvironmentUpdateReceiptsTool,
);
