import { EasDeviceHostConfigs, SimlockDeviceHostConfigs, SshDeviceHostConfigs } from "./device.ts";
import {
  AuthOrchestrationOperateScope,
  AuthAccessWriteScope,
  AuthSettingsWriteScope,
  AuthProvidersManageScope,
  type AuthEnvironmentScope,
} from "./auth.ts";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { ProjectId, TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";
import { UsageLimitSourceId } from "./usageLimitSourceId.ts";
import { SecretProviderId } from "./secretReference.ts";
import { containsSecretReference, SettingsSecretValue } from "./settingsSecretValue.ts";
import {
  EnvironmentMachineKind,
  EnvironmentName,
  ThreadEnvMode,
  WorktreeSubmodules,
} from "./environment.ts";
import { ProviderOptionSelections } from "./model.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProjectScript, type ProjectMutation } from "./project.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { ProviderInstanceConfig, ProviderInstanceId } from "./providerInstance.ts";
import { PullRequestMergeMethod } from "./pullRequest.ts";
import { SpeechAcceleration, SpeechCustomWords, SpeechModelUnloadTimeout } from "./speech.ts";
import { DisabledSkills, McpServerConfig, McpServerName } from "./agentTools.ts";
import {
  AgentFeedbackMode,
  BackgroundActivityOverrides,
  BackgroundActivityProfile,
  BackgroundActivityProfileSelection,
  BranchNamingMode,
  CodexMcpToolApproval,
  DefaultAppearancePreference,
  DefaultThemePreference,
  IdleCompactionMode,
  LegacyCompactIdleThreads,
  ModelFavorite,
  ModelFavorites,
  ProjectSettingsOverrides,
  ProviderModelPreferences,
  ResponseStreamingMode,
  SecretProviderConfig,
  SecretProviderLabel,
  SettledWorktreeRetentionDays,
  SidebarAutoSettleAfterDays,
  SnoozePresetSettings,
  SourceControlHostSettings,
  SourceControlWritingStyleMode,
  SourceControlWritingStyleSettings,
  StorageRetentionDays,
  TextGeneratorConfig,
  TextGeneratorUpdate,
  UsageHistoryRetentionDays,
  UsageLimitSourceConfig,
  UsageModelPriceOverride,
  WorkflowSkippedRunsKept,
  WorktreeKeepWhen,
  keepUnknownOverrideKeys,
} from "./settingsCore.ts";

// Limits that may change later are enforced on writes only, never on the stored envelope. The
// server also checks the kind and its config against the secret providers it has loaded.
const SecretProviderConfigWrite = Schema.Struct({
  ...SecretProviderConfig.fields,
  label: SecretProviderLabel,
});

const ModelSelectionPatch = Schema.Struct({
  instanceId: Schema.optionalKey(ProviderInstanceId),
  model: Schema.optionalKey(TrimmedNonEmptyString),
  options: Schema.optionalKey(ProviderOptionSelections),
});

export const ServerSettingsPatch = Schema.Struct({
  rememberCodexMcpToolApproval: Schema.optionalKey(CodexMcpToolApproval),
  revokeCodexMcpToolApprovals: Schema.optionalKey(Schema.Array(CodexMcpToolApproval)),
  setModelFavorites: Schema.optionalKey(
    Schema.Array(Schema.Struct({ ...ModelFavorite.fields, favorite: Schema.Boolean })),
  ),
  setModelsHidden: Schema.optionalKey(
    Schema.Array(Schema.Struct({ ...ModelFavorite.fields, hidden: Schema.Boolean })),
  ),
  setProviderModelOrder: Schema.optionalKey(
    Schema.Struct({ provider: ProviderInstanceId, modelOrder: Schema.Array(TrimmedString) }),
  ),
  favorites: Schema.optionalKey(ModelFavorites),
  providerModelPreferences: Schema.optionalKey(ProviderModelPreferences),
  // Applied under the settings service's write lock, only while still unset.
  migrateModelPreferences: Schema.optionalKey(
    Schema.Struct({
      favorites: Schema.optionalKey(ModelFavorites),
      providerModelPreferences: Schema.optionalKey(ProviderModelPreferences),
    }),
  ),
  worktreeCleanup: Schema.optionalKey(
    Schema.NullOr(
      Schema.Union([
        Schema.Struct({ mode: Schema.Literal("off") }),
        Schema.Struct({
          mode: Schema.Literal("custom"),
          rules: Schema.Struct({
            worktreeKeepWhen: Schema.optionalKey(WorktreeKeepWhen),
            worktreeAfterDays: Schema.optionalKey(StorageRetentionDays),
            worktreeSettledAfterDays: Schema.optionalKey(SettledWorktreeRetentionDays),
            worktreeOnMerge: Schema.optionalKey(Schema.Boolean),
            worktreeOnDelete: Schema.optionalKey(Schema.Boolean),
            worktreeUnchanged: Schema.optionalKey(Schema.Boolean),
          }),
        }),
      ]),
    ),
  ),
  storageCleanup: Schema.optionalKey(
    Schema.Struct({
      worktreeKeepWhen: Schema.optionalKey(WorktreeKeepWhen),
      worktreeAfterDays: Schema.optionalKey(StorageRetentionDays),
      worktreeSettledAfterDays: Schema.optionalKey(SettledWorktreeRetentionDays),
      worktreeOnMerge: Schema.optionalKey(Schema.Boolean),
      worktreeOnDelete: Schema.optionalKey(Schema.Boolean),
      worktreeUnchanged: Schema.optionalKey(Schema.Boolean),
      browserArtifactsAfterDays: Schema.optionalKey(StorageRetentionDays),
      logsAfterDays: Schema.optionalKey(StorageRetentionDays),
    }),
  ),
  worktreesDirectory: Schema.optionalKey(TrimmedString),
  fastWorktreeCheckout: Schema.optionalKey(Schema.Boolean),
  responseStreamingMode: Schema.optionalKey(ResponseStreamingMode),
  agentFeedback: Schema.optionalKey(Schema.Struct({ mode: AgentFeedbackMode })),
  enableProviderUpdateChecks: Schema.optionalKey(Schema.Boolean),
  autoUpdateProviders: Schema.optionalKey(Schema.Boolean),
  continueThreadsAfterServerUpdate: Schema.optionalKey(Schema.Boolean),
  keepAwakeWhileAgentsWork: Schema.optionalKey(Schema.Boolean),
  requireConnectDeviceApproval: Schema.optionalKey(Schema.Boolean),
  enableAgentBrowserAccess: Schema.optionalKey(Schema.Boolean),
  enablePreviewTunnel: Schema.optionalKey(Schema.Boolean),
  cloudSpeechCredentials: Schema.optionalKey(
    Schema.Struct({
      openai: Schema.optionalKey(SettingsSecretValue),
      xai: Schema.optionalKey(SettingsSecretValue),
      openrouter: Schema.optionalKey(SettingsSecretValue),
      elevenlabs: Schema.optionalKey(SettingsSecretValue),
    }),
  ),
  speechModelId: Schema.optionalKey(Schema.String),
  speechAcceleration: Schema.optionalKey(SpeechAcceleration),
  speechModelUnloadTimeout: Schema.optionalKey(SpeechModelUnloadTimeout),
  speechProjectCustomWords: Schema.optionalKey(SpeechCustomWords),
  speechPostProcessingModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  projectAgentBrowserAccessOverrides: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.NullOr(Schema.Boolean)),
  ),
  defaultAutoPull: Schema.optionalKey(Schema.Boolean),
  defaultProjectScripts: Schema.optionalKey(Schema.Array(ProjectScript)),
  projectScriptOverrides: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.NullOr(Schema.Array(ProjectScript))),
  ),
  projectAutoPullOverrides: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.NullOr(Schema.Boolean)),
  ),
  defaultModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  defaultRuntimeMode: Schema.optionalKey(RuntimeMode),
  fallbackModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  /** Replaces each project's override set; null removes it. Omitted providerInstances retains its stored value. */
  projectSettingsOverrides: Schema.optionalKey(
    Schema.Record(
      ProjectId,
      Schema.NullOr(
        keepUnknownOverrideKeys(
          Schema.Struct({
            ...ProjectSettingsOverrides.fields,
            sourceControlWritingStyle: Schema.optionalKey(SourceControlWritingStyleSettings),
          }),
        ),
      ),
    ),
  ),
  enableAgentDeviceAccess: Schema.optionalKey(Schema.Boolean),
  enableDeviceSupport: Schema.optionalKey(Schema.Boolean),
  deviceOnboardingCompleted: Schema.optionalKey(Schema.Boolean),
  githubStarPromptDismissed: Schema.optionalKey(Schema.Boolean),
  deviceHosts: Schema.optionalKey(SshDeviceHostConfigs),
  easDeviceHosts: Schema.optionalKey(EasDeviceHostConfigs),
  simlockDeviceHosts: Schema.optionalKey(SimlockDeviceHostConfigs),
  simlockDeviceHostsEnabled: Schema.optionalKey(Schema.Boolean),
  sidebarAutoSettleAfterDays: Schema.optionalKey(Schema.NullOr(SidebarAutoSettleAfterDays)),
  compactIdleThreads: Schema.optionalKey(LegacyCompactIdleThreads),
  idleCompaction: Schema.optionalKey(IdleCompactionMode),
  sidebarAutoSettleKeepPullRequests: Schema.optionalKey(Schema.Boolean),
  sidebarAutoSettleOnMerge: Schema.optionalKey(Schema.Boolean),
  autoResumeLimitedThreads: Schema.optionalKey(Schema.Boolean),
  snoozeLimitedThreads: Schema.optionalKey(Schema.Boolean),
  snoozePresets: Schema.optionalKey(SnoozePresetSettings),
  hiddenThreadTags: Schema.optionalKey(Schema.Array(Schema.String)),
  hideTaggedThreads: Schema.optionalKey(Schema.Boolean),
  guestSharingEnabled: Schema.optionalKey(Schema.Boolean),
  threadGroupsEnabled: Schema.optionalKey(Schema.Boolean),
  workflowsEnabled: Schema.optionalKey(Schema.Boolean),
  workflowSkippedRunsKept: Schema.optionalKey(WorkflowSkippedRunsKept),
  promptSuggestionsEnabled: Schema.optionalKey(Schema.Boolean),
  backgroundCompactionEnabled: Schema.optionalKey(Schema.Boolean),
  mcpGatewayEnabled: Schema.optionalKey(Schema.Boolean),
  dismissedMcpSignIns: Schema.optionalKey(Schema.Array(Schema.String)),
  disabledAgentMcpServers: Schema.optionalKey(Schema.Array(Schema.String)),
  setAgentMcpServerOff: Schema.optionalKey(
    Schema.Struct({ name: Schema.String, off: Schema.Boolean }),
  ),
  backgroundActivity: Schema.optionalKey(
    Schema.Struct({
      schemaVersion: Schema.optionalKey(Schema.Literal(1)),
      profile: Schema.optionalKey(BackgroundActivityProfileSelection),
      baseProfile: Schema.optionalKey(BackgroundActivityProfile),
      overrides: Schema.optionalKey(BackgroundActivityOverrides),
    }),
  ),
  automaticGitFetchInterval: Schema.optionalKey(Schema.DurationFromMillis),
  providerHealthRefreshInterval: Schema.optionalKey(Schema.DurationFromMillis),
  backgroundActivityProfile: Schema.optionalKey(BackgroundActivityProfile),
  defaultTheme: Schema.optionalKey(DefaultThemePreference),
  defaultThemeSetAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  defaultAppearance: Schema.optionalKey(DefaultAppearancePreference),
  defaultAppearanceSetAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  defaultSidebarRowLayout: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Array(Schema.String)),
  ),
  defaultSidebarRowLayoutSetAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  environmentIcon: Schema.optionalKey(Schema.NullOr(EnvironmentMachineKind)),
  environmentName: Schema.optionalKey(EnvironmentName),
  defaultThreadEnvMode: Schema.optionalKey(Schema.NullOr(ThreadEnvMode)),
  newWorktreesStartFromOrigin: Schema.optionalKey(Schema.Boolean),
  worktreeSubmodules: Schema.optionalKey(Schema.NullOr(WorktreeSubmodules)),
  addProjectBaseDirectory: Schema.optionalKey(TrimmedString),
  ghqCloneLayout: Schema.optionalKey(Schema.Boolean),
  textGenerationModelSelection: Schema.optionalKey(ModelSelectionPatch),
  threadTitleInstructions: Schema.optionalKey(TrimmedString),
  branchNamingMode: Schema.optionalKey(BranchNamingMode),
  branchNamePrefix: Schema.optionalKey(TrimmedString),
  branchNameInstructions: Schema.optionalKey(TrimmedString),
  removeAgentCreditsOnMerge: Schema.optionalKey(Schema.Boolean),
  sourceControlWritingStyle: Schema.optionalKey(
    Schema.Struct({
      mode: Schema.optionalKey(SourceControlWritingStyleMode),
      customInstructions: Schema.optionalKey(TrimmedString),
      followChangeRequestTemplates: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  sourceControlWriterModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  reviewGuidesEnabled: Schema.optionalKey(Schema.Boolean),
  reviewGuideModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  reviewGuideInstructions: Schema.optionalKey(TrimmedString),
  pullRequestMergeMethod: Schema.optionalKey(Schema.NullOr(PullRequestMergeMethod)),
  observability: Schema.optionalKey(
    Schema.Struct({
      otlpTracesUrl: Schema.optionalKey(TrimmedString),
      otlpMetricsUrl: Schema.optionalKey(TrimmedString),
      otlpLogsUrl: Schema.optionalKey(TrimmedString),
    }),
  ),
  /** Merges per host, replacing patched fields whole; redaction markers retain secrets, empty secrets remove them. A non-empty token map keeps the saved tokens of hosts it omits; an empty map clears them all. */
  sourceControlHosts: Schema.optionalKey(Schema.Record(Schema.String, SourceControlHostSettings)),
  offeredSourceControlProviders: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)),
  // Replace whole maps to avoid half-merged driver configs.
  providerInstances: Schema.optionalKey(Schema.Record(ProviderInstanceId, ProviderInstanceConfig)),
  // Merge per source to avoid racing other edits; null removes an entry.
  usageLimitSources: Schema.optionalKey(
    Schema.Record(UsageLimitSourceId, Schema.NullOr(UsageLimitSourceConfig)),
  ),
  // Merge per entry like usageLimitSources; null removes an entry.
  textGenerators: Schema.optionalKey(
    Schema.Record(
      ProviderInstanceId,
      Schema.NullOr(Schema.Union([TextGeneratorConfig, TextGeneratorUpdate])),
    ),
  ),
  secretProviders: Schema.optionalKey(
    Schema.Record(SecretProviderId, Schema.NullOr(SecretProviderConfigWrite)),
  ),

  usageHistoryRetentionDays: Schema.optionalKey(UsageHistoryRetentionDays),

  usagePriceOverrides: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, Schema.NullOr(UsageModelPriceOverride)),
  ),

  usageModelAliases: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, Schema.NullOr(TrimmedNonEmptyString)),
  ),
  /**
   * Each entry replaces one server; `null` removes it. A sensitive variable
   * sent back with `valueRedacted` and no value keeps its stored secret.
   */
  mcpServers: Schema.optionalKey(Schema.Record(McpServerName, Schema.NullOr(McpServerConfig))),
  /** Remove just this server under the settings write lock, preserving concurrent project edits. */
  removeProjectMcpServer: Schema.optionalKey(
    Schema.Struct({ projectId: ProjectId, name: McpServerName }),
  ),
  disabledSkills: Schema.optionalKey(DisabledSkills),
});
export type ServerSettingsPatch = typeof ServerSettingsPatch.Type;

/** Clients choose approvals through the request that offered them. Theme tools validate their defaults. */
export const ClientServerSettingsPatch = ServerSettingsPatch.mapFields(
  Struct.omit([
    "rememberCodexMcpToolApproval",
    "defaultTheme",
    "defaultThemeSetAt",
    "defaultAppearance",
    "defaultAppearanceSetAt",
    "defaultSidebarRowLayout",
    "defaultSidebarRowLayoutSetAt",
  ]),
);

/** The host runs saved project scripts, some without anyone asking: on worktree creation and on settle. */
function carriesProjectScripts(patch: ServerSettingsPatch): boolean {
  return (
    patch.defaultProjectScripts !== undefined ||
    Object.values(patch.projectScriptOverrides ?? {}).some((scripts) => scripts !== null) ||
    Object.values(patch.projectSettingsOverrides ?? {}).some(
      (overrides) => overrides?.defaultProjectScripts !== undefined,
    )
  );
}

export function requiredScopesForServerSettingsPatch(
  patch: ServerSettingsPatch,
): ReadonlyArray<AuthEnvironmentScope> {
  let changesProviders = patch.removeProjectMcpServer !== undefined;
  let changesSettings = false;
  let changesAccess = false;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (key === "requireConnectDeviceApproval" || key === "enablePreviewTunnel") {
      changesAccess = true;
    } else if (
      key === "providers" ||
      key === "providerInstances" ||
      key === "usageLimitSources" ||
      key === "textGenerators" ||
      key === "secretProviders" ||
      key === "autoUpdateProviders" ||
      // A server is a command T3 runs for every agent, like a provider binary.
      key === "mcpServers"
    ) {
      changesProviders = true;
    } else {
      changesSettings = true;
    }
  }
  // A reference can name any secret the store holds; choosing where one goes is provider authority.
  if (containsSecretReference(patch)) changesProviders = true;
  // Removing a secret provider also clears the settings fields that read from it.
  if (Object.values(patch.secretProviders ?? {}).some((entry) => entry === null)) {
    changesSettings = true;
  }
  // A project's own server is a command too. Switching an inherited one on or off is a setting.
  if (
    Object.values(patch.projectSettingsOverrides ?? {}).some((entry) =>
      Object.values(entry?.mcpServers ?? {}).some((server) => server.transport !== undefined),
    )
  ) {
    changesProviders = true;
  }
  return [
    ...(changesSettings || (!changesProviders && !changesAccess) ? [AuthSettingsWriteScope] : []),
    ...(changesProviders ? [AuthProvidersManageScope] : []),
    ...(changesAccess ? [AuthAccessWriteScope] : []),
    // Saving a script is choosing a command for the host to run, wherever the patch carries it.
    ...(carriesProjectScripts(patch) ? [AuthOrchestrationOperateScope] : []),
  ];
}

/** Host-executed project scripts require settings-write authority in addition to orchestration:operate. */
export function requiredScopesForProjectMutation(
  mutation: ProjectMutation,
): ReadonlyArray<AuthEnvironmentScope> {
  if (mutation.type === "project.delete" || mutation.scripts === undefined) {
    return [AuthOrchestrationOperateScope];
  }
  return [
    ...new Set([
      AuthOrchestrationOperateScope,
      ...requiredScopesForServerSettingsPatch({ defaultProjectScripts: mutation.scripts }),
    ]),
  ];
}
