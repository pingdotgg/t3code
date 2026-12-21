import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AcpRegistryUrlAuthAction } from "./acpRegistry.ts";
import {
  type EnvironmentMachineKind,
  ExecutionEnvironmentDescriptor,
  ServerSelfUpdateMethod,
} from "./environment.ts";
import { AuthClientPresentationMetadata, ServerAuthDescriptor } from "./auth.ts";
import {
  EnvironmentThemeId,
  ForwardCompatibleArray,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ProviderThreadId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
  WorkItemId,
} from "./baseSchemas.ts";
import { canonicalJsonDigest } from "./canonicalDigest.ts";
import {
  KeybindingCommand,
  KeybindingValue,
  KeybindingWhen,
  ResolvedKeybindingsConfig,
} from "./keybindings.ts";
import { DeliverySummary } from "./workItemDelivery.ts";
import { IssueProvider } from "./issues.ts";
import { IssueTrackerKind } from "./issue.ts";
import { EditorId, FileManagerRevealKind, RemoteOpenTarget } from "./editor.ts";
import { ManagedPolicySummary } from "./managedPolicy.ts";
import { ModelCapabilities, ModelCapabilityProfiles, ProviderOptionDescriptor } from "./model.ts";
import { ProviderApprovalOption, ProviderRequestKind, RuntimeMode } from "./providerPolicy.ts";
import { OrchestrationV2ShellThreadStatus } from "./orchestrationV2.ts";
import { UserInputQuestion } from "./providerRuntime.ts";
import { HostPressure } from "./resourceTelemetry.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import {
  ServerProviderUsageLimits,
  type UsageLimitSourceSnapshot,
  UsageLimitSourceSnapshots,
} from "./providerUsageLimits.ts";
import { UsageLimitSourceId } from "./usageLimitSourceId.ts";
import {
  ServerSettings,
  ServerSettingsFullWire,
  ServerSettingsWirePatch,
  SparseServerSettings,
  decodeSparseServerSettings,
} from "./settings.ts";
import { DesktopUpdateChannelSchema } from "./ipc.ts";

const KeybindingsMalformedConfigIssue = Schema.Struct({
  kind: Schema.Literal("keybindings.malformed-config"),
  message: TrimmedNonEmptyString,
});

const KeybindingsInvalidEntryIssue = Schema.Struct({
  kind: Schema.Literal("keybindings.invalid-entry"),
  message: TrimmedNonEmptyString,
  index: Schema.Number,
});

export const ServerConfigIssue = Schema.Union([
  KeybindingsMalformedConfigIssue,
  KeybindingsInvalidEntryIssue,
]);
export type ServerConfigIssue = typeof ServerConfigIssue.Type;

const ServerConfigIssues = ForwardCompatibleArray(ServerConfigIssue);

export const ServerProviderState = Schema.Literals(["ready", "warning", "error", "disabled"]);
export type ServerProviderState = typeof ServerProviderState.Type;

export const ServerProviderAuthStatus = Schema.Literals([
  "authenticated",
  "unauthenticated",
  "unknown",
]);
export type ServerProviderAuthStatus = typeof ServerProviderAuthStatus.Type;

export const ServerProviderAuth = Schema.Struct({
  status: ServerProviderAuthStatus,
  type: Schema.optional(TrimmedNonEmptyString),
  label: Schema.optional(TrimmedNonEmptyString),
  email: Schema.optional(TrimmedNonEmptyString),
  action: Schema.optional(AcpRegistryUrlAuthAction),
  canLogout: Schema.optional(Schema.Boolean),
  subscriptionSharing: Schema.optional(Schema.Boolean),
  profileId: Schema.optional(TrimmedNonEmptyString),
  workspaceId: Schema.optional(TrimmedNonEmptyString),
  /** Origin of the custom endpoint the instance sends its requests to. */
  endpoint: Schema.optional(TrimmedNonEmptyString),
});
export type ServerProviderAuth = typeof ServerProviderAuth.Type;

export const ServerProviderModel = Schema.Struct({
  slug: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  shortName: Schema.optional(TrimmedNonEmptyString),
  subProvider: Schema.optional(TrimmedNonEmptyString),
  aliases: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  badge: Schema.optional(Schema.Literal("new")),
  isCustom: Schema.Boolean,
  isDefault: Schema.optional(Schema.Boolean),
  isLegacy: Schema.optional(Schema.Boolean),
  // False when the provider can run this model in sessions but not for
  // application text generation. Absent means supported.
  supportsTextGeneration: Schema.optional(Schema.Boolean),
  supportsAudioInput: Schema.optional(Schema.Boolean),
  capabilities: Schema.NullOr(ModelCapabilities),
});
export type ServerProviderModel = typeof ServerProviderModel.Type;

/** A backend a provider's models run on, such as one of fx's. */
export const ServerProviderSubProvider = Schema.Struct({
  name: TrimmedNonEmptyString,
  /** Why none of its models can run now, such as a signed-out backend. */
  unavailableReason: Schema.optional(TrimmedNonEmptyString),
});
export type ServerProviderSubProvider = typeof ServerProviderSubProvider.Type;

export const ServerProviderUpdateRequiredModel = Schema.Struct({
  slug: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  badge: Schema.optional(Schema.Literal("new")),
  minVersion: TrimmedNonEmptyString,
});
export type ServerProviderUpdateRequiredModel = typeof ServerProviderUpdateRequiredModel.Type;

export const ServerProviderSlashCommandInput = Schema.Struct({
  hint: TrimmedNonEmptyString,
});
export type ServerProviderSlashCommandInput = typeof ServerProviderSlashCommandInput.Type;

export const ServerProviderSlashCommand = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  input: Schema.optional(ServerProviderSlashCommandInput),
});
export type ServerProviderSlashCommand = typeof ServerProviderSlashCommand.Type;

export const ServerProviderSkill = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  path: TrimmedNonEmptyString,
  scope: Schema.optional(TrimmedNonEmptyString),
  enabled: Schema.Boolean,
  displayName: Schema.optional(TrimmedNonEmptyString),
  shortDescription: Schema.optional(TrimmedNonEmptyString),
  /** Claude disable-model-invocation: only users can invoke; composers must offer a slash command. */
  userInvocationOnly: Schema.optional(Schema.Boolean),
  /** Claude user-invocable:false: only agents can invoke; composers must hide the slash command. */
  userInvocable: Schema.optional(Schema.Boolean),
});
export type ServerProviderSkill = typeof ServerProviderSkill.Type;

export const ServerProviderWorkspaceSnapshot = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  /** The directory scanned in place of `cwd` while its folder was missing. */
  fallbackCwd: Schema.optionalKey(TrimmedNonEmptyString),
  checkedAt: IsoDateTime,
  slashCommands: Schema.Array(ServerProviderSlashCommand),
  slashCommandsPending: Schema.optional(Schema.Boolean),
  skills: Schema.Array(ServerProviderSkill),
  optionDescriptors: Schema.optional(Schema.Array(ProviderOptionDescriptor)),
  // Absent means the provider's machine `models`, which keeps most snapshots small.
  models: Schema.optional(Schema.Array(ServerProviderModel)),
  modelsPending: Schema.optional(Schema.Boolean),
});
export type ServerProviderWorkspaceSnapshot = typeof ServerProviderWorkspaceSnapshot.Type;

export const PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS = 5 * 60_000;

export function isProviderWorkspaceSnapshotCurrent(
  snapshot: Pick<ServerProviderWorkspaceSnapshot, "checkedAt">,
  nowMs: number,
): boolean {
  return nowMs - Date.parse(snapshot.checkedAt) < PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS;
}

/** A pending snapshot keeps what it found before and is rescanned before its TTL. */
export function isProviderWorkspaceSnapshotPending(
  snapshot: Pick<ServerProviderWorkspaceSnapshot, "slashCommandsPending" | "modelsPending">,
): boolean {
  return snapshot.slashCommandsPending === true || snapshot.modelsPending === true;
}

/** Whose settings keep a provider from running a mode; "settings" when the source is not known. */
export const ProviderRuntimeModeLimitReason = Schema.Literals([
  "managed-settings",
  "user-settings",
  "project-settings",
  "settings",
]);
export type ProviderRuntimeModeLimitReason = typeof ProviderRuntimeModeLimitReason.Type;

/**
 * A mode a provider offers that cannot run in one folder. The mode stays selectable by every
 * caller; clients show it as unavailable with the reason.
 */
export const ProviderRuntimeModeLimit = Schema.Struct({
  mode: RuntimeMode,
  reason: ProviderRuntimeModeLimitReason,
});
export type ProviderRuntimeModeLimit = typeof ProviderRuntimeModeLimit.Type;

export const ProviderRuntimeModeLimitsInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  cwd: TrimmedNonEmptyString,
});
export const ProviderRuntimeModeLimitsResult = Schema.Struct({
  limits: ForwardCompatibleArray(ProviderRuntimeModeLimit),
});
export type ProviderRuntimeModeLimitsResult = typeof ProviderRuntimeModeLimitsResult.Type;

/** Unavailable snapshots must set installed and enabled false. */
export const ServerProviderAvailability = Schema.Literals(["available", "unavailable"]);
export type ServerProviderAvailability = typeof ServerProviderAvailability.Type;

export const ServerProviderContinuation = Schema.Struct({
  groupKey: TrimmedNonEmptyString,
});
export type ServerProviderContinuation = typeof ServerProviderContinuation.Type;

export const ServerProviderCompatibilityStatus = Schema.Literals([
  "unknown",
  "supported",
  "graceful",
  "unsupported",
  "broken",
]);
export const ServerProviderCompatibilityAdvisory = Schema.Struct({
  status: ServerProviderCompatibilityStatus,
  latestVersionStatus: Schema.optionalKey(ServerProviderCompatibilityStatus),
  message: Schema.NullOr(TrimmedNonEmptyString),
  recommendedVersion: Schema.NullOr(TrimmedNonEmptyString),
  recommendedRange: Schema.NullOr(TrimmedNonEmptyString),
});
export type ServerProviderCompatibilityAdvisory = typeof ServerProviderCompatibilityAdvisory.Type;

export const ServerProviderVersionAdvisoryStatus = Schema.Literals([
  "unknown",
  "current",
  "behind_latest",
]);
export type ServerProviderVersionAdvisoryStatus = typeof ServerProviderVersionAdvisoryStatus.Type;

export const ServerProviderVersionAdvisory = Schema.Struct({
  status: ServerProviderVersionAdvisoryStatus,
  currentVersion: Schema.NullOr(TrimmedNonEmptyString),
  latestVersion: Schema.NullOr(TrimmedNonEmptyString),
  updateCommand: Schema.NullOr(TrimmedNonEmptyString),
  canUpdate: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  canInstallVersion: Schema.optionalKey(Schema.Boolean),
  checkedAt: Schema.NullOr(IsoDateTime),
  message: Schema.NullOr(TrimmedNonEmptyString),
});
export type ServerProviderVersionAdvisory = typeof ServerProviderVersionAdvisory.Type;

export const ServerProviderUpdateStatus = Schema.Literals([
  "idle",
  "queued",
  "running",
  "succeeded",
  "failed",
  "unchanged",
]);
export type ServerProviderUpdateStatus = typeof ServerProviderUpdateStatus.Type;

export const ServerProviderUpdateState = Schema.Struct({
  status: ServerProviderUpdateStatus,
  startedAt: Schema.NullOr(IsoDateTime),
  finishedAt: Schema.NullOr(IsoDateTime),
  message: Schema.NullOr(TrimmedNonEmptyString),
  output: Schema.NullOr(Schema.String.check(Schema.isMaxLength(10_000))),
});
export type ServerProviderUpdateState = typeof ServerProviderUpdateState.Type;

export const McpStartupFailure = Schema.Struct({
  name: Schema.String,
  canDisable: Schema.Boolean,
  definedBy: Schema.Literals(["agent", "settings", "project"]),
  projectId: Schema.NullOr(ProjectId),
  // An agent's OAuth flow needs the session that reported the failure.
  signIn: Schema.optionalKey(
    Schema.Struct({ threadId: ThreadId, providerThreadId: ProviderThreadId }),
  ),
});
export type McpStartupFailure = typeof McpStartupFailure.Type;

export const ServerProvider = Schema.Struct({
  mcpStartupFailures: Schema.optionalKey(Schema.Array(McpStartupFailure)),
  // Only instanceId is stable enough for provider routing.
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  displayName: Schema.optional(TrimmedNonEmptyString),
  accentColor: Schema.optional(TrimmedNonEmptyString),
  // Validate driver-supplied remote icons against the driver's trusted origin.
  iconUrl: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2_048))),
  badgeLabel: Schema.optional(TrimmedNonEmptyString),
  continuation: Schema.optional(ServerProviderContinuation),
  showInteractionModeToggle: Schema.optional(Schema.Boolean),
  reportsContextWindow: Schema.optional(Schema.Boolean),
  supportedRuntimeModes: Schema.optional(ForwardCompatibleArray(RuntimeMode)),
  supportsConversationRollback: Schema.optional(Schema.Boolean),
  supportsTextGeneration: Schema.optional(Schema.Boolean),
  supportsReadOnly: Schema.optional(Schema.Boolean),
  supportsMultipleRoots: Schema.optional(Schema.Boolean),
  /** Its text generation can read a checkout, which review guides need. */
  investigatesCheckout: Schema.optional(Schema.Boolean),
  setup: Schema.optional(
    Schema.Struct({
      canAuthenticate: Schema.Boolean,
      canInstall: Schema.Boolean,
      documentationUrl: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2_048))),
    }),
  ),
  nativeSessions: Schema.optional(
    Schema.Struct({
      canList: Schema.Boolean,
      canLoad: Schema.Boolean,
      canResume: Schema.Boolean,
      canDelete: Schema.optional(Schema.Boolean),
    }),
  ),
  configurableProviders: Schema.optional(Schema.Boolean),
  runtimePaths: Schema.optionalKey(
    Schema.Struct({
      homePath: TrimmedNonEmptyString,
      shadowHomePath: Schema.NullOr(TrimmedNonEmptyString),
    }),
  ),
  enabled: Schema.Boolean,
  installed: Schema.Boolean,
  version: Schema.NullOr(TrimmedNonEmptyString),
  // Version reported by the installed CLI for a local provider with a separate
  // server. Null means unknown; absence keeps legacy snapshots on `version`.
  installedVersion: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  status: ServerProviderState,
  auth: ServerProviderAuth,
  checkedAt: IsoDateTime,
  message: Schema.optional(TrimmedNonEmptyString),
  availability: Schema.optional(ServerProviderAvailability),
  unavailableReason: Schema.optional(TrimmedNonEmptyString),
  models: Schema.Array(ServerProviderModel),
  customModelsOnly: Schema.optionalKey(Schema.Boolean),
  // Pickers group `models` under these, in order, by `subProvider`.
  subProviders: Schema.optional(Schema.Array(ServerProviderSubProvider)),
  // Set for the one failed check that follows a ready one: pickers keep offering `models`.
  modelsRetained: Schema.optionalKey(Schema.Boolean),
  // Set by a ready check whose `models` may lack some the provider still offers, so they are kept.
  modelsIncomplete: Schema.optionalKey(Schema.Boolean),
  // Kept apart from `models` so clients that predate it never offer them.
  updateRequiredModels: Schema.optionalKey(Schema.Array(ServerProviderUpdateRequiredModel)),
  slashCommands: Schema.Array(ServerProviderSlashCommand).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  skills: Schema.Array(ServerProviderSkill).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  workspaceSnapshots: Schema.optionalKey(Schema.Array(ServerProviderWorkspaceSnapshot)),
  /**
   * Set when the server rescanned a workspace after a session start and its skills or commands
   * changed. Clients holding fetched workspace snapshots for this provider fetch them again.
   */
  workspaceRescannedAt: Schema.optionalKey(IsoDateTime),
  usageLimits: Schema.optional(ServerProviderUsageLimits),
  versionAdvisory: Schema.optionalKey(ServerProviderVersionAdvisory),
  compatibilityAdvisory: Schema.optionalKey(ServerProviderCompatibilityAdvisory),
  updateState: Schema.optionalKey(ServerProviderUpdateState),
  /**
   * Stands for the machine slash commands and skills, which are then left out. Sent to clients
   * that ask for catalog digests; they load both lists with their next cwd snapshot.
   */
  catalogDigest: Schema.optionalKey(TrimmedNonEmptyString),
  /** Set by the client, never sent: the `catalogDigest` its slash commands and skills belong to. */
  loadedCatalogDigest: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ServerProvider = typeof ServerProvider.Type;

/** A provider without the lists that equal the ones its reader already holds. */
export const ServerProviderDelta = ServerProvider.mapFields((fields) => ({
  ...fields,
  models: Schema.optionalKey(fields.models),
  // Declared again without the decoding default, which would read as a change to an empty list.
  slashCommands: Schema.optionalKey(Schema.Array(ServerProviderSlashCommand)),
  skills: Schema.optionalKey(Schema.Array(ServerProviderSkill)),
}));
export type ServerProviderDelta = typeof ServerProviderDelta.Type;

const sameJson = (left: unknown, right: unknown) =>
  left === right || JSON.stringify(left) === JSON.stringify(right);

/** Leaves each provider's models, slash commands, and skills out when `previous` has the same. */
export function serverProviderDeltas(
  previous: ReadonlyArray<ServerProvider>,
  next: ReadonlyArray<ServerProvider>,
): ServerProviderDelta[] {
  const held = new Map(previous.map((provider) => [provider.instanceId, provider]));
  return next.map((provider) => {
    const base = held.get(provider.instanceId);
    if (base === undefined) return provider;
    const { models, slashCommands, skills, ...rest } = provider;
    return {
      ...rest,
      ...(sameJson(base.models, models) ? {} : { models }),
      ...(sameJson(base.slashCommands, slashCommands) ? {} : { slashCommands }),
      ...(sameJson(base.skills, skills) ? {} : { skills }),
    };
  });
}

/** Rebuilds the provider list `serverProviderDeltas` was made from. */
export function applyServerProviderDeltas(
  previous: ReadonlyArray<ServerProvider>,
  deltas: ReadonlyArray<ServerProviderDelta>,
): ServerProvider[] {
  const held = new Map(previous.map((provider) => [provider.instanceId, provider]));
  return deltas.flatMap((delta) => {
    const base = held.get(delta.instanceId);
    const models = delta.models ?? base?.models;
    const slashCommands = delta.slashCommands ?? base?.slashCommands;
    const skills = delta.skills ?? base?.skills;
    // A list this reader never held cannot be rebuilt; drop the provider like an unreadable one.
    return models && slashCommands && skills ? [{ ...delta, models, slashCommands, skills }] : [];
  });
}

type ProviderWithModelCatalog = {
  readonly models?: ReadonlyArray<ServerProviderModel> | undefined;
  readonly workspaceSnapshots?: ReadonlyArray<ServerProviderWorkspaceSnapshot> | undefined;
};

/**
 * Hoists repeated `capabilities.optionDescriptors` arrays into a shared profile table,
 * replacing inline arrays with `optionProfileId` only when a profile repeats across models.
 */
export function compactProviderModelCapabilities<T extends ProviderWithModelCatalog>(
  providers: ReadonlyArray<T>,
): {
  readonly providers: ReadonlyArray<T>;
  readonly modelCapabilityProfiles?: ModelCapabilityProfiles;
} {
  const counts = new Map<string, number>();
  const descriptorsByKey = new Map<string, ReadonlyArray<ProviderOptionDescriptor>>();
  const keyByDescriptors = new Map<ReadonlyArray<ProviderOptionDescriptor>, string>();
  const visitModels = (models: ReadonlyArray<ServerProviderModel> | undefined) => {
    if (models === undefined) return;
    for (const model of models) {
      const descriptors = model.capabilities?.optionDescriptors;
      if (descriptors === undefined || descriptors.length === 0) continue;
      let key = keyByDescriptors.get(descriptors);
      if (key === undefined) {
        key = JSON.stringify(descriptors);
        keyByDescriptors.set(descriptors, key);
      }
      counts.set(key, (counts.get(key) ?? 0) + 1);
      if (!descriptorsByKey.has(key)) descriptorsByKey.set(key, descriptors);
    }
  };
  for (const provider of providers) {
    visitModels(provider.models);
    if (provider.workspaceSnapshots !== undefined) {
      for (const snapshot of provider.workspaceSnapshots) {
        visitModels(snapshot.models);
      }
    }
  }
  const profileIdByKey = new Map<string, string>();
  const profiles: Record<string, ReadonlyArray<ProviderOptionDescriptor>> = {};
  let nextProfileIndex = 0;
  for (const [key, count] of counts) {
    if (count < 2) continue;
    const profileId = `p${nextProfileIndex}`;
    nextProfileIndex += 1;
    profileIdByKey.set(key, profileId);
    profiles[profileId] = descriptorsByKey.get(key)!;
  }
  if (nextProfileIndex === 0) {
    return { providers };
  }
  const compactModels = (
    models: ReadonlyArray<ServerProviderModel>,
  ): ReadonlyArray<ServerProviderModel> => {
    let changed = false;
    const next = models.map((model) => {
      const descriptors = model.capabilities?.optionDescriptors;
      if (descriptors === undefined || descriptors.length === 0) return model;
      const key = keyByDescriptors.get(descriptors);
      const profileId = key === undefined ? undefined : profileIdByKey.get(key);
      if (profileId === undefined) return model;
      changed = true;
      const { optionDescriptors: _omitted, ...restCapabilities } = model.capabilities!;
      return {
        ...model,
        capabilities: {
          ...restCapabilities,
          optionProfileId: profileId,
        },
      };
    });
    return changed ? next : models;
  };
  const compactedProviders = providers.map((provider) => {
    const nextModels = provider.models === undefined ? undefined : compactModels(provider.models);
    let snapshotsChanged = false;
    const nextSnapshots = provider.workspaceSnapshots?.map((snapshot) => {
      if (snapshot.models === undefined) return snapshot;
      const compactedSnapshotModels = compactModels(snapshot.models);
      if (compactedSnapshotModels === snapshot.models) return snapshot;
      snapshotsChanged = true;
      return { ...snapshot, models: compactedSnapshotModels };
    });
    if (nextModels === provider.models && !snapshotsChanged) return provider;
    return {
      ...provider,
      ...(nextModels !== undefined ? { models: nextModels } : {}),
      ...(snapshotsChanged && nextSnapshots !== undefined
        ? { workspaceSnapshots: nextSnapshots }
        : {}),
    };
  });
  return {
    providers: compactedProviders,
    modelCapabilityProfiles: profiles,
  };
}

/** Restores inline `capabilities.optionDescriptors` from a `modelCapabilityProfiles` table. */
export function expandProviderModelCapabilities<T extends ProviderWithModelCatalog>(
  providers: ReadonlyArray<T>,
  profiles: ModelCapabilityProfiles | undefined,
): ReadonlyArray<T> {
  if (profiles === undefined) return providers;
  const expandModels = (
    models: ReadonlyArray<ServerProviderModel>,
  ): ReadonlyArray<ServerProviderModel> => {
    let changed = false;
    const next = models.map((model) => {
      const profileId = model.capabilities?.optionProfileId;
      if (profileId === undefined) return model;
      changed = true;
      const { optionProfileId: _profileId, ...restCapabilities } = model.capabilities!;
      const descriptors = Object.hasOwn(profiles, profileId) ? profiles[profileId] : undefined;
      return {
        ...model,
        capabilities:
          descriptors !== undefined
            ? { ...restCapabilities, optionDescriptors: descriptors }
            : restCapabilities,
      };
    });
    return changed ? next : models;
  };
  let anyProviderChanged = false;
  const expanded = providers.map((provider) => {
    const nextModels = provider.models === undefined ? undefined : expandModels(provider.models);
    let snapshotsChanged = false;
    const nextSnapshots = provider.workspaceSnapshots?.map((snapshot) => {
      if (snapshot.models === undefined) return snapshot;
      const expandedSnapshotModels = expandModels(snapshot.models);
      if (expandedSnapshotModels === snapshot.models) return snapshot;
      snapshotsChanged = true;
      return { ...snapshot, models: expandedSnapshotModels };
    });
    if (nextModels === provider.models && !snapshotsChanged) return provider;
    anyProviderChanged = true;
    return {
      ...provider,
      ...(nextModels !== undefined ? { models: nextModels } : {}),
      ...(snapshotsChanged && nextSnapshots !== undefined
        ? { workspaceSnapshots: nextSnapshots }
        : {}),
    };
  });
  return anyProviderChanged ? expanded : providers;
}

export const ServerProviderCheckStamp = Schema.Struct({
  instanceId: ProviderInstanceId,
  checkedAt: Schema.optionalKey(IsoDateTime),
  usageLimitsCheckedAt: Schema.optionalKey(IsoDateTime),
  versionAdvisoryCheckedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
});
export type ServerProviderCheckStamp = typeof ServerProviderCheckStamp.Type;

export const UsageLimitSourceAccountCheckStamp = Schema.Struct({
  index: NonNegativeInt,
  id: TrimmedNonEmptyString,
  checkedAt: IsoDateTime,
});
export type UsageLimitSourceAccountCheckStamp = typeof UsageLimitSourceAccountCheckStamp.Type;

export const UsageLimitSourceCheckStamp = Schema.Struct({
  id: UsageLimitSourceId,
  checkedAt: Schema.optionalKey(IsoDateTime),
  accounts: Schema.optionalKey(ForwardCompatibleArray(UsageLimitSourceAccountCheckStamp)),
});
export type UsageLimitSourceCheckStamp = typeof UsageLimitSourceCheckStamp.Type;

/** Extracts only the `checkedAt` timestamps that changed between otherwise identical provider snapshots. */
export function serverProviderCheckStamps(
  previous: ReadonlyArray<ServerProvider>,
  next: ReadonlyArray<ServerProvider>,
): ServerProviderCheckStamp[] {
  const stamps: ServerProviderCheckStamp[] = [];
  for (let index = 0; index < next.length; index += 1) {
    const before = previous[index];
    const after = next[index]!;
    if (before === undefined || before.instanceId !== after.instanceId) continue;
    const checkedAtChanged = before.checkedAt !== after.checkedAt;
    const usageLimitsChanged =
      before.usageLimits !== undefined &&
      after.usageLimits !== undefined &&
      before.usageLimits.checkedAt !== after.usageLimits.checkedAt;
    const versionAdvisoryChanged =
      before.versionAdvisory !== undefined &&
      after.versionAdvisory !== undefined &&
      before.versionAdvisory.checkedAt !== after.versionAdvisory.checkedAt;
    if (!checkedAtChanged && !usageLimitsChanged && !versionAdvisoryChanged) continue;
    stamps.push({
      instanceId: after.instanceId,
      ...(checkedAtChanged ? { checkedAt: after.checkedAt } : {}),
      ...(usageLimitsChanged ? { usageLimitsCheckedAt: after.usageLimits!.checkedAt } : {}),
      ...(versionAdvisoryChanged
        ? { versionAdvisoryCheckedAt: after.versionAdvisory!.checkedAt }
        : {}),
    });
  }
  return stamps;
}

/** Applies `serverProviderCheckStamps` in place while keeping unchanged providers and catalogs by reference. */
export function applyServerProviderCheckStamps(
  previous: ReadonlyArray<ServerProvider>,
  stamps: ReadonlyArray<ServerProviderCheckStamp>,
): ReadonlyArray<ServerProvider> {
  if (stamps.length === 0) return previous;
  const byInstanceId = new Map(stamps.map((stamp) => [stamp.instanceId, stamp]));
  let changed = false;
  const next = previous.map((provider) => {
    const stamp = byInstanceId.get(provider.instanceId);
    if (stamp === undefined) return provider;
    const checkedAt = stamp.checkedAt ?? provider.checkedAt;
    const usageLimits =
      stamp.usageLimitsCheckedAt !== undefined &&
      provider.usageLimits !== undefined &&
      provider.usageLimits.checkedAt !== stamp.usageLimitsCheckedAt
        ? { ...provider.usageLimits, checkedAt: stamp.usageLimitsCheckedAt }
        : provider.usageLimits;
    const versionAdvisory =
      stamp.versionAdvisoryCheckedAt !== undefined &&
      provider.versionAdvisory !== undefined &&
      provider.versionAdvisory.checkedAt !== stamp.versionAdvisoryCheckedAt
        ? { ...provider.versionAdvisory, checkedAt: stamp.versionAdvisoryCheckedAt }
        : provider.versionAdvisory;
    if (
      checkedAt === provider.checkedAt &&
      usageLimits === provider.usageLimits &&
      versionAdvisory === provider.versionAdvisory
    ) {
      return provider;
    }
    changed = true;
    return {
      ...provider,
      checkedAt,
      ...(usageLimits === undefined ? {} : { usageLimits }),
      ...(versionAdvisory === undefined ? {} : { versionAdvisory }),
    };
  });
  return changed ? next : previous;
}

/** Extracts only the `checkedAt` timestamps that changed between otherwise identical usage-limit snapshots. */
export function usageLimitSourceCheckStamps(
  previous: ReadonlyArray<UsageLimitSourceSnapshot>,
  next: ReadonlyArray<UsageLimitSourceSnapshot>,
): UsageLimitSourceCheckStamp[] {
  const stamps: UsageLimitSourceCheckStamp[] = [];
  for (let index = 0; index < next.length; index += 1) {
    const before = previous[index];
    const after = next[index]!;
    if (before === undefined || before.id !== after.id) continue;
    const sourceCheckedAtChanged = before.checkedAt !== after.checkedAt;
    const accounts: UsageLimitSourceAccountCheckStamp[] = [];
    for (let accountIndex = 0; accountIndex < after.accounts.length; accountIndex += 1) {
      const prevAccount = before.accounts[accountIndex];
      const nextAccount = after.accounts[accountIndex]!;
      if (
        prevAccount !== undefined &&
        prevAccount.id === nextAccount.id &&
        nextAccount.id.trim().length > 0 &&
        prevAccount.usageLimits.checkedAt !== nextAccount.usageLimits.checkedAt
      ) {
        accounts.push({
          index: accountIndex,
          id: nextAccount.id,
          checkedAt: nextAccount.usageLimits.checkedAt,
        });
      }
    }
    if (!sourceCheckedAtChanged && accounts.length === 0) continue;
    stamps.push({
      id: after.id,
      ...(sourceCheckedAtChanged ? { checkedAt: after.checkedAt } : {}),
      ...(accounts.length > 0 ? { accounts } : {}),
    });
  }
  return stamps;
}

/** Applies `usageLimitSourceCheckStamps` while keeping unchanged sources and accounts by reference. */
export function applyUsageLimitSourceCheckStamps(
  previous: ReadonlyArray<UsageLimitSourceSnapshot>,
  stamps: ReadonlyArray<UsageLimitSourceCheckStamp>,
): ReadonlyArray<UsageLimitSourceSnapshot> {
  if (stamps.length === 0) return previous;
  const bySourceId = new Map(stamps.map((stamp) => [stamp.id, stamp]));
  let changed = false;
  const next = previous.map((source) => {
    const stamp = bySourceId.get(source.id);
    if (stamp === undefined) return source;
    const checkedAt = stamp.checkedAt ?? source.checkedAt;
    let accountsChanged = false;
    let accounts = source.accounts;
    if (stamp.accounts !== undefined && stamp.accounts.length > 0) {
      // Forward-compatible decode can drop earlier accounts and shift indices; match by unique id.
      const accountIndexById = new Map<string, number>();
      for (let index = 0; index < source.accounts.length; index += 1) {
        const { id } = source.accounts[index]!;
        accountIndexById.set(id, accountIndexById.has(id) ? -1 : index);
      }
      const updated = [...source.accounts];
      for (const accountStamp of stamp.accounts) {
        const targetIndex = accountIndexById.get(accountStamp.id);
        if (targetIndex === undefined || targetIndex < 0) continue;
        const existing = updated[targetIndex]!;
        if (existing.usageLimits.checkedAt !== accountStamp.checkedAt) {
          updated[targetIndex] = {
            ...existing,
            usageLimits: { ...existing.usageLimits, checkedAt: accountStamp.checkedAt },
          };
          accountsChanged = true;
        }
      }
      if (accountsChanged) accounts = updated;
    }
    if (checkedAt === source.checkedAt && !accountsChanged) return source;
    changed = true;
    return { ...source, checkedAt, accounts };
  });
  return changed ? next : previous;
}

export const ServerProviders = ForwardCompatibleArray(ServerProvider);
export type ServerProviders = typeof ServerProviders.Type;

export const isProviderAvailable = (snapshot: ServerProvider): boolean =>
  snapshot.availability !== "unavailable";

/** Legacy producers omit this field and support text generation. */
export const isProviderTextGenerationCapable = (snapshot: ServerProvider): boolean =>
  snapshot.supportsTextGeneration !== false;

/** Legacy servers omit this field; keep existing behavior until the server reports it. */
export const isProviderCheckoutInvestigationCapable = (snapshot: ServerProvider): boolean =>
  snapshot.investigatesCheckout !== false;

export const OtlpEndpointSource = Schema.Literals(["environment", "bootstrap", "settings"]);
export type OtlpEndpointSource = typeof OtlpEndpointSource.Type;

export const ServerObservability = Schema.Struct({
  logsDirectoryPath: TrimmedNonEmptyString,
  localTracingEnabled: Schema.Boolean,
  otlpTracesUrl: Schema.optional(TrimmedNonEmptyString),
  otlpTracesSource: Schema.optional(OtlpEndpointSource),
  otlpTracesVariable: Schema.optional(TrimmedNonEmptyString),
  otlpTracesEnabled: Schema.Boolean,
  otlpMetricsUrl: Schema.optional(TrimmedNonEmptyString),
  otlpMetricsSource: Schema.optional(OtlpEndpointSource),
  otlpMetricsVariable: Schema.optional(TrimmedNonEmptyString),
  otlpMetricsEnabled: Schema.Boolean,
  otlpLogsUrl: Schema.optional(TrimmedNonEmptyString),
  otlpLogsSource: Schema.optional(OtlpEndpointSource),
  otlpLogsVariable: Schema.optional(TrimmedNonEmptyString),
  otlpLogsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Older servers accept plain JSON only. External collectors and verbose logs need all spans. */
  browserTraceUpload: Schema.optionalKey(
    Schema.Struct({
      gzip: Schema.Boolean,
      sampleRoutineSpans: Schema.Boolean,
    }),
  ),
  /** Relay tracing policy for browsers opened from this server. */
  relayTracingAllowed: Schema.optionalKey(Schema.Boolean),
});
export type ServerObservability = typeof ServerObservability.Type;

export const OtlpSignal = Schema.Literals(["traces", "metrics", "logs"]);
export type OtlpSignal = typeof OtlpSignal.Type;

export const OtlpEndpointCheckInput = Schema.Struct({
  signal: OtlpSignal,
  url: TrimmedNonEmptyString.check(Schema.isPattern(/^https?:\/\/./i)),
});
export type OtlpEndpointCheckInput = typeof OtlpEndpointCheckInput.Type;

export const OtlpEndpointCheckResult = Schema.Union([
  Schema.TaggedStruct("Accepted", { latencyMs: Schema.Number }),
  Schema.TaggedStruct("Rejected", { status: Schema.Number }),
  Schema.TaggedStruct("Unreachable", { timedOut: Schema.Boolean }),
]);
export type OtlpEndpointCheckResult = typeof OtlpEndpointCheckResult.Type;

/** The client tells the server what it is, so the triage context can name it. */
export const ServerPrepareTriageInput = Schema.Struct({
  client: AuthClientPresentationMetadata,
});
export type ServerPrepareTriageInput = typeof ServerPrepareTriageInput.Type;

export const ServerPrepareTriageResult = Schema.Struct({
  /** Composer text that links the session's prompt file. */
  prompt: Schema.String,
});
export type ServerPrepareTriageResult = typeof ServerPrepareTriageResult.Type;

/**
 * The prompt file links as a chip in the user's message; clients spot a triage
 * draft by it.
 */
export const TRIAGE_PROMPT_FILE_NAME = "triage-playbook.md";

export class ServerPrepareTriageError extends Schema.TaggedError<
  ServerPrepareTriageError,
  { readonly brand: unique symbol }
>()("ServerPrepareTriageError", { cause: Schema.optional(Schema.Defect()) }) {
  override get message(): string {
    return "Could not write the triage session files.";
  }
}

export const BotEnsureInput = Schema.Struct({
  prompt: Schema.optional(TrimmedNonEmptyString),
});
export type BotEnsureInput = typeof BotEnsureInput.Type;

export const BotEnsureResult = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
  created: Schema.Boolean,
});
export type BotEnsureResult = typeof BotEnsureResult.Type;

export class BotEnsureError extends Schema.TaggedError<
  BotEnsureError,
  { readonly brand: unique symbol }
>()("BotEnsureError", {
  reason: Schema.Literals(["disabled", "unavailable", "launch_failed"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "disabled":
        return "Bot is disabled in server settings.";
      case "unavailable":
        return "No enabled provider or model is available to start Bot.";
      case "launch_failed":
        return "Could not prepare or launch the Bot session.";
    }
  }
}

export const BotWatchdogTargetKind = Schema.Literals([
  "bot_router",
  "supervision_lane",
  "supervised_thread",
]);
export type BotWatchdogTargetKind = typeof BotWatchdogTargetKind.Type;

export const BotWatchdogFaultKind = Schema.Literals([
  "restart_orphan",
  "silent_stall",
  "queue_stuck",
  "zombie_subagent",
  "bot_self_unhealthy",
  "repeated_failure",
]);
export type BotWatchdogFaultKind = typeof BotWatchdogFaultKind.Type;

export const BotWatchdogHealthStatus = Schema.Literals([
  "healthy",
  "awaiting_input",
  "degraded",
  "stalled",
  "awaiting_confirmation",
  "circuit_open",
  "muted",
]);
export type BotWatchdogHealthStatus = typeof BotWatchdogHealthStatus.Type;

/** Tier-2 is the optional semantic stagnation inspection; "disabled" means no model is called. */
export const BotWatchdogTier2Status = Schema.Literals([
  "disabled",
  "idle",
  "healthy",
  "stagnant",
  "error",
]);
export type BotWatchdogTier2Status = typeof BotWatchdogTier2Status.Type;

export const BotWatchdogCircuitState = Schema.Literals(["closed", "open"]);
export type BotWatchdogCircuitState = typeof BotWatchdogCircuitState.Type;

export const BotWatchdogTargetSnapshot = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  targetKind: BotWatchdogTargetKind,
  healthStatus: BotWatchdogHealthStatus,
  circuitState: BotWatchdogCircuitState,
  faultKind: Schema.NullOr(BotWatchdogFaultKind),
  recoveryCount: NonNegativeInt,
  maxRecoveryAttempts: PositiveInt,
  lastErrorFingerprint: Schema.NullOr(Schema.String),
  lastErrorSummary: Schema.NullOr(Schema.String),
  nextRetryAt: Schema.NullOr(IsoDateTime),
  mutedUntil: Schema.NullOr(IsoDateTime),
  lastCheckedAt: Schema.NullOr(IsoDateTime),
  lastRecoveredAt: Schema.NullOr(IsoDateTime),
  lanePath: Schema.NullOr(Schema.String),
  confirmationReason: Schema.NullOr(Schema.String),
  /** Incremental Tier-2 fields; absent on snapshots from servers that predate them. */
  tier2Status: Schema.optional(BotWatchdogTier2Status),
  tier2CheckedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  tier2Summary: Schema.optional(Schema.NullOr(Schema.String)),
});
export type BotWatchdogTargetSnapshot = typeof BotWatchdogTargetSnapshot.Type;

export const BotWatchdogLogAction = Schema.Literals([
  "probe",
  "auto_resume",
  "escalate_confirmation",
  "circuit_open",
  "circuit_reset",
  "manual_recover",
  "mute",
  "unmute",
  "pre_compaction_flush",
  "self_heal",
  "alert",
  "tier2_stagnant",
]);
export type BotWatchdogLogAction = typeof BotWatchdogLogAction.Type;

export const BotWatchdogLogEntry = Schema.Struct({
  id: Schema.String,
  at: IsoDateTime,
  threadId: Schema.NullOr(ThreadId),
  targetKind: BotWatchdogTargetKind,
  action: BotWatchdogLogAction,
  faultKind: Schema.NullOr(BotWatchdogFaultKind),
  fingerprint: Schema.NullOr(Schema.String),
  message: Schema.String,
});
export type BotWatchdogLogEntry = typeof BotWatchdogLogEntry.Type;

export const BotWatchdogSnapshot = Schema.Struct({
  enabled: Schema.Boolean,
  tier1IntervalSeconds: PositiveInt,
  botTarget: Schema.NullOr(BotWatchdogTargetSnapshot),
  targets: Schema.Array(BotWatchdogTargetSnapshot),
  logs: Schema.Array(BotWatchdogLogEntry),
  updatedAt: IsoDateTime,
  /** Incremental Tier-2 flag; absent on snapshots from servers that predate it. */
  tier2Enabled: Schema.optional(Schema.Boolean),
});
export type BotWatchdogSnapshot = typeof BotWatchdogSnapshot.Type;

export const BotWatchdogActionInput = Schema.Struct({
  threadId: ThreadId,
  action: Schema.Literals(["recover_now", "reset_circuit", "mute", "unmute"]),
  durationMinutes: Schema.optional(PositiveInt),
  force: Schema.optional(Schema.Boolean),
});
export type BotWatchdogActionInput = typeof BotWatchdogActionInput.Type;

export const BotWatchdogActionResult = Schema.Struct({
  ok: Schema.Boolean,
  target: Schema.NullOr(BotWatchdogTargetSnapshot),
  message: Schema.String,
});
export type BotWatchdogActionResult = typeof BotWatchdogActionResult.Type;

export class BotWatchdogError extends Schema.TaggedError<
  BotWatchdogError,
  { readonly brand: unique symbol }
>()("BotWatchdogError", {
  reason: Schema.Literals([
    "disabled",
    "not_found",
    "not_supervised",
    "confirmation_required",
    "action_failed",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "disabled":
        return "Bot is disabled in server settings.";
      case "not_found":
        return "The Bot watchdog target was not found.";
      case "not_supervised":
        return "The thread is not supervised by the Bot watchdog.";
      case "confirmation_required":
        return "This recovery needs human confirmation; pass force to continue.";
      case "action_failed":
        return "The Bot watchdog action could not be completed.";
    }
  }
}

export const BotLaneReadInput = Schema.Struct({
  threadId: ThreadId,
});
export type BotLaneReadInput = typeof BotLaneReadInput.Type;

export const BotLaneReadResult = Schema.Struct({
  threadId: ThreadId,
  path: Schema.String,
  exists: Schema.Boolean,
  content: Schema.NullOr(Schema.String),
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type BotLaneReadResult = typeof BotLaneReadResult.Type;

/**
 * Every supervision lane thread id starts with this prefix, which also makes the existing
 * `thread.id.startsWith("bot:")` hiding and exclusion rules apply with no schema migration.
 */
export const BOT_LANE_THREAD_PREFIX = "bot:lane:";

export function isBotLaneThreadId(threadId: string | ThreadId): boolean {
  return String(threadId).startsWith(BOT_LANE_THREAD_PREFIX);
}

/** The one lane thread a supervised thread owns, derived deterministically from its id. */
export function botLaneThreadIdFor(targetThreadId: ThreadId): ThreadId {
  return ThreadId.make(`${BOT_LANE_THREAD_PREFIX}${String(targetThreadId)}`);
}

export function botLaneTargetThreadId(laneThreadId: string | ThreadId): ThreadId | null {
  const value = String(laneThreadId);
  if (!value.startsWith(BOT_LANE_THREAD_PREFIX)) return null;
  const target = value.slice(BOT_LANE_THREAD_PREFIX.length);
  return target.length === 0 ? null : ThreadId.make(target);
}

export const BotSupervisionLaneSummary = Schema.Struct({
  targetThreadId: ThreadId,
  laneThreadId: ThreadId,
  targetTitle: Schema.String,
  laneStatus: Schema.NullOr(OrchestrationV2ShellThreadStatus),
  laneExists: Schema.Boolean,
  bypassedEventCount: NonNegativeInt,
  escalatedEventCount: NonNegativeInt,
  lastEventAt: Schema.NullOr(IsoDateTime),
  lastEventSummary: Schema.NullOr(Schema.String),
  lanePath: Schema.NullOr(Schema.String),
  targetStatus: Schema.optional(OrchestrationV2ShellThreadStatus),
  targetHasPendingApprovals: Schema.optional(Schema.Boolean),
  targetHasPendingUserInput: Schema.optional(Schema.Boolean),
});
export type BotSupervisionLaneSummary = typeof BotSupervisionLaneSummary.Type;

export const BotRouterInboxItemKind = Schema.Literals([
  "approval",
  "user_input",
  "milestone_ready",
  "watchdog_circuit_open",
  "watchdog_confirmation",
  "lane_attention",
  "mention",
  "delivery_attention",
  "issue_create_confirm",
  "triage_proposal",
]);
export type BotRouterInboxItemKind = typeof BotRouterInboxItemKind.Type;

/** One fixed ordering for every surface: lower ranks draw attention first. */
export const BOT_ROUTER_INBOX_KIND_PRIORITY: Readonly<Record<BotRouterInboxItemKind, number>> = {
  watchdog_circuit_open: 0,
  watchdog_confirmation: 1,
  lane_attention: 2,
  approval: 3,
  user_input: 4,
  issue_create_confirm: 5,
  delivery_attention: 6,
  milestone_ready: 7,
  triage_proposal: 8,
  mention: 9,
};

export const BotDeliveryAttentionReason = Schema.Literals([
  "needs_confirmation",
  "awaiting_plan",
  "missing_completion_state",
  "sync_error",
  "delivery_exception",
]);
export type BotDeliveryAttentionReason = typeof BotDeliveryAttentionReason.Type;

/**
 * A derived delivery blocker for one tracked issue. `meituan` items can carry services and a
 * completion state; `github` items never do, so their service counts stay zero.
 */
export const BotRouterInboxDeliveryPayload = Schema.Struct({
  workItemId: WorkItemId,
  projectId: ProjectId,
  workItemVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  scopeRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  provider: IssueProvider,
  issueId: TrimmedNonEmptyString,
  issueUrl: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
  reason: BotDeliveryAttentionReason,
  progress: DeliverySummary.fields.progress,
  requiredPullRequests: NonNegativeInt,
  mergedPullRequests: NonNegativeInt,
  changedServices: NonNegativeInt,
  releasedServices: NonNegativeInt,
  canConfirmScope: Schema.Boolean,
  canRefreshDelivery: Schema.Boolean,
  canCreateMcm: Schema.optional(Schema.Boolean),
  canSkipRelease: Schema.optional(Schema.Boolean),
  activeMcmThreadId: Schema.optional(ThreadId),
  pullRequests: Schema.optional(
    Schema.Array(
      Schema.Struct({
        url: TrimmedNonEmptyString,
        merged: Schema.Boolean,
      }),
    ),
  ),
  services: Schema.optional(
    Schema.Array(
      Schema.Struct({
        appkey: TrimmedNonEmptyString,
        target: TrimmedNonEmptyString,
        released: Schema.Boolean,
      }),
    ),
  ),
  errorDetail: Schema.optional(Schema.NullOr(Schema.String)),
});
export type BotRouterInboxDeliveryPayload = typeof BotRouterInboxDeliveryPayload.Type;

/** A proposed external issue the user has not yet confirmed creating. */
export const BotRouterInboxIssueCreatePayload = Schema.Struct({
  projectId: ProjectId,
  projectTitle: Schema.optional(TrimmedNonEmptyString),
  tracker: IssueTrackerKind,
  scope: Schema.optional(TrimmedNonEmptyString),
  host: Schema.optional(TrimmedNonEmptyString),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(300)),
  body: Schema.optional(Schema.String.check(Schema.isMaxLength(16_000))),
  labels: Schema.optional(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(50))),
  assignees: Schema.optional(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(25))),
  sourceThreadId: Schema.optional(ThreadId),
  workItemId: Schema.optional(WorkItemId),
});
export type BotRouterInboxIssueCreatePayload = typeof BotRouterInboxIssueCreatePayload.Type;

export const BotRouterTriageProjectCandidate = Schema.Struct({
  projectId: ProjectId,
  projectTitle: TrimmedNonEmptyString,
});
export type BotRouterTriageProjectCandidate = typeof BotRouterTriageProjectCandidate.Type;

export const BotRouterTriageMatchedThread = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  projectTitle: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
});
export type BotRouterTriageMatchedThread = typeof BotRouterTriageMatchedThread.Type;

/**
 * A read-only pre-triage of one newly opened or newly assigned issue. It never writes the tracker,
 * never edits code, and never opens a pull request; the three summary lines are all the reader
 * needs to decide which one-click action to take.
 */
export const BotRouterInboxTriagePayload = Schema.Struct({
  projectId: ProjectId,
  projectTitle: TrimmedNonEmptyString,
  tracker: IssueTrackerKind,
  host: TrimmedNonEmptyString,
  scope: TrimmedNonEmptyString,
  issueKey: TrimmedNonEmptyString,
  displayKey: TrimmedNonEmptyString,
  issueUrl: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(300)),
  /** Line 1: the problem and its impact. */
  problemSummary: Schema.String.check(Schema.isMaxLength(320)),
  /** Line 2: likely code locations, inferred read-only or left empty. */
  suspectedFiles: Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(8)),
  /** Line 3: what is missing or needs clarifying. */
  missingInfo: Schema.String.check(Schema.isMaxLength(320)),
  clarificationPrompt: Schema.String.check(Schema.isMaxLength(1_200)),
  candidateProjects: Schema.optional(
    Schema.Array(BotRouterTriageProjectCandidate).check(Schema.isMaxLength(16)),
  ),
  matchedThread: Schema.optional(BotRouterTriageMatchedThread),
});
export type BotRouterInboxTriagePayload = typeof BotRouterInboxTriagePayload.Type;

export const BotRouterTriageAction = Schema.Literals([
  "start_lane",
  "continue_thread",
  "clarify",
  "add_todo",
  "ignore",
]);
export type BotRouterTriageAction = typeof BotRouterTriageAction.Type;

export const BotRouterActOnTriageInput = Schema.Struct({
  itemId: TrimmedNonEmptyString,
  action: BotRouterTriageAction,
  projectId: Schema.optional(ProjectId),
  threadId: Schema.optional(ThreadId),
});
export type BotRouterActOnTriageInput = typeof BotRouterActOnTriageInput.Type;

export const BotRouterActOnTriageResult = Schema.Struct({
  ok: Schema.Boolean,
  action: BotRouterTriageAction,
  threadId: Schema.NullOr(ThreadId),
  laneThreadId: Schema.NullOr(ThreadId),
  workItemId: Schema.NullOr(WorkItemId),
  clarificationPrompt: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
});
export type BotRouterActOnTriageResult = typeof BotRouterActOnTriageResult.Type;

export const BotRouterInboxApprovalPayload = Schema.Struct({
  requestId: RuntimeRequestId,
  requestKind: ProviderRequestKind,
  prompt: Schema.optional(Schema.String.check(Schema.isMaxLength(1_600))),
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(600))),
  appName: Schema.optional(TrimmedNonEmptyString),
  responseCapability: Schema.Literals(["live", "not_resumable"]),
  options: Schema.optional(Schema.Array(ProviderApprovalOption)),
});
export type BotRouterInboxApprovalPayload = typeof BotRouterInboxApprovalPayload.Type;

export const BotRouterInboxUserInputPayload = Schema.Struct({
  requestId: RuntimeRequestId,
  questions: Schema.Array(UserInputQuestion),
  responseCapability: Schema.Literals(["live", "message", "not_resumable"]),
});
export type BotRouterInboxUserInputPayload = typeof BotRouterInboxUserInputPayload.Type;

export const BotRouterInboxWatchdogPayload = Schema.Struct({
  faultKind: Schema.optional(Schema.NullOr(BotWatchdogFaultKind)),
  recoveryCount: Schema.optional(NonNegativeInt),
  maxRecoveryAttempts: Schema.optional(NonNegativeInt),
  tier2Stagnant: Schema.optional(Schema.Boolean),
  withheldReason: Schema.optional(Schema.NullOr(Schema.String)),
  fingerprint: Schema.optional(Schema.NullOr(Schema.String)),
});
export type BotRouterInboxWatchdogPayload = typeof BotRouterInboxWatchdogPayload.Type;

export const BotRouterInboxItem = Schema.Struct({
  id: Schema.String,
  kind: BotRouterInboxItemKind,
  /** Null for a delivery blocker or a plain chat proposal with no thread of its own. */
  targetThreadId: Schema.NullOr(ThreadId),
  targetTitle: Schema.String,
  laneThreadId: Schema.NullOr(ThreadId),
  summary: Schema.String,
  detail: Schema.NullOr(Schema.String),
  requestId: Schema.NullOr(RuntimeRequestId),
  createdAt: IsoDateTime,
  resolvedAt: Schema.NullOr(IsoDateTime),
  requestThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  approval: Schema.optional(BotRouterInboxApprovalPayload),
  userInput: Schema.optional(BotRouterInboxUserInputPayload),
  delivery: Schema.optional(BotRouterInboxDeliveryPayload),
  issueCreate: Schema.optional(BotRouterInboxIssueCreatePayload),
  triage: Schema.optional(BotRouterInboxTriagePayload),
  watchdog: Schema.optional(BotRouterInboxWatchdogPayload),
});
export type BotRouterInboxItem = typeof BotRouterInboxItem.Type;

export const BotRouterOverviewSnapshot = Schema.Struct({
  enabled: Schema.Boolean,
  botThreadId: Schema.NullOr(ThreadId),
  routerContextTokens: Schema.NullOr(NonNegativeInt),
  routerContextWindowTokens: Schema.NullOr(PositiveInt),
  totalBypassedEventCount: NonNegativeInt,
  totalEscalatedEventCount: NonNegativeInt,
  inboxItems: Schema.Array(BotRouterInboxItem),
  lanes: Schema.Array(BotSupervisionLaneSummary),
  updatedAt: IsoDateTime,
});
export type BotRouterOverviewSnapshot = typeof BotRouterOverviewSnapshot.Type;

export const BotLaneEnsureInput = Schema.Struct({
  targetThreadId: ThreadId,
  prompt: Schema.optional(TrimmedNonEmptyString),
});
export type BotLaneEnsureInput = typeof BotLaneEnsureInput.Type;

export const BotLaneEnsureResult = Schema.Struct({
  projectId: ProjectId,
  targetThreadId: ThreadId,
  laneThreadId: ThreadId,
  created: Schema.Boolean,
  lanePath: Schema.String,
});
export type BotLaneEnsureResult = typeof BotLaneEnsureResult.Type;

export class BotLaneEnsureError extends Schema.TaggedError<
  BotLaneEnsureError,
  { readonly brand: unique symbol }
>()("BotLaneEnsureError", {
  reason: Schema.Literals([
    "disabled",
    "not_found",
    "not_supervised",
    "unavailable",
    "launch_failed",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "disabled":
        return "Bot is disabled in server settings.";
      case "not_found":
        return "The supervised thread was not found.";
      case "not_supervised":
        return "The thread is not supervised by the Bot.";
      case "unavailable":
        return "No enabled provider or model is available for the supervision lane.";
      case "launch_failed":
        return "Could not prepare or launch the supervision lane.";
    }
  }
}

export const BotRouterDismissInboxItemInput = Schema.Struct({
  itemId: TrimmedNonEmptyString,
});
export type BotRouterDismissInboxItemInput = typeof BotRouterDismissInboxItemInput.Type;

export const BotRouterDismissInboxItemResult = Schema.Struct({
  ok: Schema.Boolean,
});
export type BotRouterDismissInboxItemResult = typeof BotRouterDismissInboxItemResult.Type;

export const BotRouterDismissInboxItemsInput = Schema.Struct({
  itemIds: Schema.Array(TrimmedNonEmptyString).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(200),
  ),
});
export type BotRouterDismissInboxItemsInput = typeof BotRouterDismissInboxItemsInput.Type;

export const BotRouterDismissInboxItemsResult = Schema.Struct({
  ok: Schema.Boolean,
  dismissedCount: NonNegativeInt,
  dismissedIds: Schema.Array(TrimmedNonEmptyString),
  failedIds: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type BotRouterDismissInboxItemsResult = typeof BotRouterDismissInboxItemsResult.Type;

export const BOT_MEMORY_MAX_CHARS = 32_000;

export const BotMemorySnapshot = Schema.Struct({
  exists: Schema.Boolean,
  content: Schema.String,
  updatedAt: Schema.NullOr(IsoDateTime),
  revision: Schema.String,
});
export type BotMemorySnapshot = typeof BotMemorySnapshot.Type;

export const BotMemoryUpdateInput = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("replace"),
    content: Schema.String.check(Schema.isMaxLength(BOT_MEMORY_MAX_CHARS)),
    expectedRevision: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    mode: Schema.Literal("append"),
    entry: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  }),
]);
export type BotMemoryUpdateInput = typeof BotMemoryUpdateInput.Type;

export class BotMemoryError extends Schema.TaggedError<
  BotMemoryError,
  { readonly brand: unique symbol }
>()("BotMemoryError", {
  reason: Schema.Literals(["disabled", "too_large", "conflict", "io_failed"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "disabled":
        return "Bot is disabled in server settings.";
      case "too_large":
        return "Bot memory exceeds the maximum allowed size.";
      case "conflict":
        return "Bot memory changed while you were editing. Reload the latest contents before saving.";
      case "io_failed":
        return "Could not read or update Bot memory.";
    }
  }
}

export const BotRouterConfirmIssueCreateInput = Schema.Struct({
  itemId: TrimmedNonEmptyString,
});
export type BotRouterConfirmIssueCreateInput = typeof BotRouterConfirmIssueCreateInput.Type;

export const BotRouterConfirmIssueCreateResult = Schema.Struct({
  ok: Schema.Boolean,
  workItemId: Schema.NullOr(WorkItemId),
  issueUrl: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(ThreadId),
  sideChatThreadId: Schema.NullOr(ThreadId),
  message: Schema.NullOr(Schema.String),
});
export type BotRouterConfirmIssueCreateResult = typeof BotRouterConfirmIssueCreateResult.Type;

export const ServerTraceDiagnosticsErrorKind = Schema.Literals([
  "trace-file-not-found",
  "trace-file-read-failed",
]);
export type ServerTraceDiagnosticsErrorKind = typeof ServerTraceDiagnosticsErrorKind.Type;

export const ServerTraceDiagnosticsSpanSummary = Schema.Struct({
  name: TrimmedNonEmptyString,
  count: NonNegativeInt,
  failureCount: NonNegativeInt,
  totalDurationMs: Schema.Number,
  averageDurationMs: Schema.Number,
  maxDurationMs: Schema.Number,
});
export type ServerTraceDiagnosticsSpanSummary = typeof ServerTraceDiagnosticsSpanSummary.Type;

export const ServerTraceDiagnosticsFailureSummary = Schema.Struct({
  name: TrimmedNonEmptyString,
  cause: TrimmedNonEmptyString,
  count: NonNegativeInt,
  lastSeenAt: Schema.DateTimeUtc,
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
});
export type ServerTraceDiagnosticsFailureSummary = typeof ServerTraceDiagnosticsFailureSummary.Type;

export const ServerTraceDiagnosticsRecentFailure = Schema.Struct({
  name: TrimmedNonEmptyString,
  cause: TrimmedNonEmptyString,
  durationMs: Schema.Number,
  endedAt: Schema.DateTimeUtc,
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
});
export type ServerTraceDiagnosticsRecentFailure = typeof ServerTraceDiagnosticsRecentFailure.Type;

export const ServerTraceDiagnosticsSpanOccurrence = Schema.Struct({
  name: TrimmedNonEmptyString,
  durationMs: Schema.Number,
  endedAt: Schema.DateTimeUtc,
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
});
export type ServerTraceDiagnosticsSpanOccurrence = typeof ServerTraceDiagnosticsSpanOccurrence.Type;

export const ServerTraceDiagnosticsLogEvent = Schema.Struct({
  spanName: TrimmedNonEmptyString,
  level: TrimmedNonEmptyString,
  message: TrimmedNonEmptyString,
  seenAt: Schema.DateTimeUtc,
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
});
export type ServerTraceDiagnosticsLogEvent = typeof ServerTraceDiagnosticsLogEvent.Type;

export const ServerTraceDiagnosticsResult = Schema.Struct({
  traceFilePath: TrimmedNonEmptyString,
  scannedFilePaths: Schema.Array(TrimmedNonEmptyString),
  readAt: Schema.DateTimeUtc,
  recordCount: NonNegativeInt,
  parseErrorCount: NonNegativeInt,
  firstSpanAt: Schema.Option(Schema.DateTimeUtc),
  lastSpanAt: Schema.Option(Schema.DateTimeUtc),
  failureCount: NonNegativeInt,
  interruptionCount: NonNegativeInt,
  slowSpanThresholdMs: NonNegativeInt,
  slowSpanCount: NonNegativeInt,
  logLevelCounts: Schema.Record(TrimmedNonEmptyString, NonNegativeInt),
  topSpansByCount: Schema.Array(ServerTraceDiagnosticsSpanSummary),
  slowestSpans: Schema.Array(ServerTraceDiagnosticsSpanOccurrence),
  commonFailures: Schema.Array(ServerTraceDiagnosticsFailureSummary),
  latestFailures: Schema.Array(ServerTraceDiagnosticsRecentFailure),
  latestWarningAndErrorLogs: Schema.Array(ServerTraceDiagnosticsLogEvent),
  partialFailure: Schema.Option(Schema.Boolean),
  error: Schema.Option(
    Schema.Struct({
      kind: ServerTraceDiagnosticsErrorKind,
      message: TrimmedNonEmptyString,
    }),
  ),
});
export type ServerTraceDiagnosticsResult = typeof ServerTraceDiagnosticsResult.Type;

export const ServerProcessSignal = Schema.Literals(["SIGINT", "SIGKILL"]);
export type ServerProcessSignal = typeof ServerProcessSignal.Type;

export const ServerProcessDiagnosticsEntry = Schema.Struct({
  pid: PositiveInt,
  startTimeMs: NonNegativeInt,
  ppid: NonNegativeInt,
  pgid: Schema.Option(Schema.Int),
  status: TrimmedNonEmptyString,
  cpuPercent: Schema.Number,
  rssBytes: NonNegativeInt,
  elapsed: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  depth: NonNegativeInt,
  childPids: Schema.Array(PositiveInt),
});
export type ServerProcessDiagnosticsEntry = typeof ServerProcessDiagnosticsEntry.Type;

export const ServerProcessDiagnosticsResult = Schema.Struct({
  serverPid: PositiveInt,
  readAt: Schema.DateTimeUtc,
  processCount: NonNegativeInt,
  totalRssBytes: NonNegativeInt,
  totalCpuPercent: Schema.Number,
  processes: Schema.Array(ServerProcessDiagnosticsEntry),
  error: Schema.Option(
    Schema.Struct({
      message: TrimmedNonEmptyString,
    }),
  ),
});
export type ServerProcessDiagnosticsResult = typeof ServerProcessDiagnosticsResult.Type;

export const ServerProcessResourceHistoryInput = Schema.Struct({
  windowMs: NonNegativeInt,
  bucketMs: NonNegativeInt,
  /** Epoch milliseconds cursor; when set inside the window, returns only buckets covering and after it. */
  sinceTimestamp: Schema.optional(NonNegativeInt),
});
export type ServerProcessResourceHistoryInput = typeof ServerProcessResourceHistoryInput.Type;

export const ServerProcessResourceHistoryBucket = Schema.Struct({
  startedAt: Schema.DateTimeUtc,
  endedAt: Schema.DateTimeUtc,
  avgCpuPercent: Schema.Number,
  maxCpuPercent: Schema.Number,
  maxRssBytes: NonNegativeInt,
  maxProcessCount: NonNegativeInt,
});
export type ServerProcessResourceHistoryBucket = typeof ServerProcessResourceHistoryBucket.Type;

export const ServerProcessResourceHistorySummary = Schema.Struct({
  processKey: TrimmedNonEmptyString,
  pid: PositiveInt,
  ppid: NonNegativeInt,
  command: TrimmedNonEmptyString,
  depth: NonNegativeInt,
  isServerRoot: Schema.Boolean,
  firstSeenAt: Schema.DateTimeUtc,
  lastSeenAt: Schema.DateTimeUtc,
  currentCpuPercent: Schema.Number,
  avgCpuPercent: Schema.Number,
  maxCpuPercent: Schema.Number,
  cpuSecondsApprox: Schema.Number,
  currentRssBytes: NonNegativeInt,
  maxRssBytes: NonNegativeInt,
  sampleCount: NonNegativeInt,
});
export type ServerProcessResourceHistorySummary = typeof ServerProcessResourceHistorySummary.Type;

export const ServerProcessResourceHistoryFailureTag = Schema.Literals([
  "ProcessDiagnosticsQueryTimeoutError",
  "ProcessDiagnosticsQueryFailedError",
  "ProcessDiagnosticsServerProcessSignalError",
  "ProcessDiagnosticsNotDescendantError",
  "ProcessDiagnosticsSignalFailedError",
]);
export type ServerProcessResourceHistoryFailureTag =
  typeof ServerProcessResourceHistoryFailureTag.Type;

export const ServerProcessResourceHistoryResult = Schema.Struct({
  readAt: Schema.DateTimeUtc,
  windowMs: NonNegativeInt,
  bucketMs: NonNegativeInt,
  sampleIntervalMs: NonNegativeInt,
  retainedSampleCount: NonNegativeInt,
  totalCpuSecondsApprox: Schema.Number,
  buckets: Schema.Array(ServerProcessResourceHistoryBucket),
  topProcesses: Schema.Array(ServerProcessResourceHistorySummary),
  error: Schema.Option(
    Schema.Struct({
      failureTag: ServerProcessResourceHistoryFailureTag,
      message: TrimmedNonEmptyString,
    }),
  ),
  /** True when `buckets` contains only the recomputed leading boundary and incremental tail for `sinceTimestamp`. */
  incremental: Schema.optional(Schema.Boolean),
});
export type ServerProcessResourceHistoryResult = typeof ServerProcessResourceHistoryResult.Type;

export const ServerSignalProcessInput = Schema.Struct({
  pid: PositiveInt,
  startTimeMs: NonNegativeInt,
  signal: ServerProcessSignal,
});
export type ServerSignalProcessInput = typeof ServerSignalProcessInput.Type;

export const ServerSignalProcessResult = Schema.Struct({
  pid: PositiveInt,
  signal: ServerProcessSignal,
  signaled: Schema.Boolean,
  message: Schema.Option(TrimmedNonEmptyString),
});
export type ServerSignalProcessResult = typeof ServerSignalProcessResult.Type;

export const EnvironmentThemeColor = Schema.String.check(
  Schema.isPattern(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/),
);
export type EnvironmentThemeColor = typeof EnvironmentThemeColor.Type;

export { EnvironmentThemeId };

const EnvironmentThemeColors = Schema.Record(
  Schema.String.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9]{0,63}$/)),
  TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
);

export const THEME_CSS_MAX_LENGTH = 100_000;

const environmentThemeFields = {
  version: Schema.optional(Schema.Literal(1)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(48)),
  appearance: Schema.Literals(["light", "dark"]),
  /** Derive the palette from canvas/accent, then overlay colors; without them, colors is the palette. */
  canvas: Schema.optional(EnvironmentThemeColor),
  accent: Schema.optional(EnvironmentThemeColor),
  colors: Schema.optional(EnvironmentThemeColors),
  variants: Schema.optional(
    Schema.Struct({
      light: Schema.optional(EnvironmentThemeColors),
      dark: Schema.optional(EnvironmentThemeColors),
    }),
  ),
  /** Custom styles for web and desktop clients. */
  css: Schema.optional(Schema.String.check(Schema.isMaxLength(THEME_CSS_MAX_LENGTH))),
};

export const EnvironmentThemeFile = Schema.Struct(environmentThemeFields);
export type EnvironmentThemeFile = typeof EnvironmentThemeFile.Type;

export const EnvironmentTheme = Schema.Struct({
  id: EnvironmentThemeId,
  ...environmentThemeFields,
  /** Revision of the image file published beside the theme; absent without one. */
  background: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
});
export type EnvironmentTheme = typeof EnvironmentTheme.Type;

export function environmentThemeFileHasColors(file: EnvironmentThemeFile): boolean {
  return (
    (file.canvas !== undefined && file.accent !== undefined) ||
    (file.colors !== undefined && Object.keys(file.colors).length > 0)
  );
}

/** tailnet means this machine's Tailscale interface; other private addresses are lan. */
export const ServerDirectEndpointKind = Schema.Literals(["lan", "tailnet"]);
export type ServerDirectEndpointKind = typeof ServerDirectEndpointKind.Type;

export const ServerDirectEndpoint = Schema.Struct({
  kind: ServerDirectEndpointKind,
  httpBaseUrl: TrimmedNonEmptyString,
});
export type ServerDirectEndpoint = typeof ServerDirectEndpoint.Type;

/**
 * A stretch where the server's event loop could not run, so it answered
 * nothing and clients may have dropped the connection.
 */
export const ServerEventLoopStall = Schema.Struct({
  detectedAt: IsoDateTime,
  durationMs: NonNegativeInt,
  /** One-minute load average when the stall was seen. Absent on Windows, which has none. */
  loadAverage: Schema.optionalKey(Schema.Number),
  cpuCount: PositiveInt,
});
export type ServerEventLoopStall = typeof ServerEventLoopStall.Type;

/** The boolean `T3CODE_FEATURE_FLAGS` a server started with. Unset flags are off. */
export const ServerFeatureFlags = Schema.Struct({
  secretProviders: Schema.optionalKey(Schema.Boolean),
});
export type ServerFeatureFlags = typeof ServerFeatureFlags.Type;

export const ServerConfig = Schema.Struct({
  environment: ExecutionEnvironmentDescriptor,
  auth: ServerAuthDescriptor,
  cwd: TrimmedNonEmptyString,
  /** The machine's own name, which file URIs from its shells may carry. Older servers omit it. */
  hostname: Schema.optionalKey(Schema.String),
  /** The server user's home folder, which `~/` file links name. Older servers omit it. */
  homeDirectory: Schema.optionalKey(Schema.String),
  keybindingsConfigPath: TrimmedNonEmptyString,
  keybindings: ResolvedKeybindingsConfig,
  issues: ServerConfigIssues,
  providers: ServerProviders,
  availableEditors: ForwardCompatibleArray(EditorId),
  remoteOpenTargets: Schema.optionalKey(ForwardCompatibleArray(RemoteOpenTarget)),
  /** Hints only; verify each address answers as this environment. */
  directEndpoints: Schema.optionalKey(ForwardCompatibleArray(ServerDirectEndpoint)),
  observability: ServerObservability,
  settings: ServerSettingsFullWire,
  /** Present when an administrator's policy file manages this environment. */
  managedPolicy: Schema.optionalKey(ManagedPolicySummary),
  shellResumeCompletionMarker: Schema.optionalKey(Schema.Boolean),
  /**
   * The shell can leave idle subagent children out of snapshots (`omitIdleSubagents`), and
   * `getThreadFamily` and `getWorktreeThreadIds` serve the rows it leaves out.
   */
  shellThreadFamilies: Schema.optionalKey(Schema.Boolean),
  threadLinkMetadata: Schema.optionalKey(Schema.Boolean),
  /**
   * The shell can leave older settled threads out of snapshots (`omitOlderSettled`), and
   * `getOlderSettledThreads` serves them. Only servers that also advertise `shellThreadFamilies`.
   */
  shellOlderSettled: Schema.optionalKey(Schema.Boolean),
  shellRevealInFileManager: Schema.optionalKey(Schema.Boolean),
  shellRevealInFileManagerKind: Schema.optionalKey(FileManagerRevealKind),
  threadResumeCompletionMarker: Schema.optionalKey(Schema.Boolean),
  /** Send window fields only when advertised. */
  threadSnapshotPagination: Schema.optionalKey(Schema.Boolean),
  threadFind: Schema.optionalKey(Schema.Boolean),
  workItems: Schema.optionalKey(Schema.Boolean),
  requirementIssueTrackers: Schema.optionalKey(Schema.Boolean),
  workItemDelivery: Schema.optionalKey(Schema.Boolean),
  workItemDraftGeneration: Schema.optionalKey(Schema.Boolean),
  workItemAnalysis: Schema.optionalKey(Schema.Boolean),
  threadPredictions: Schema.optionalKey(Schema.Boolean),
  promptSuggestionSettings: Schema.optionalKey(Schema.Boolean),
  promptSuggestionFallback: Schema.optionalKey(Schema.Boolean),
  threadFindProgressive: Schema.optionalKey(Schema.Boolean),
  /** Server resolves skill labels from its provider catalog when `searchThread` omits `skills`. */
  threadFindServerSkills: Schema.optionalKey(Schema.Boolean),
  featureFlags: Schema.optionalKey(ServerFeatureFlags),
  /** Settings patches may carry `secretProviders`; older servers drop the key without an error. */
  secretProviderSettings: Schema.optionalKey(Schema.Boolean),
  /** Secret settings may point at a secret provider; older servers drop the reference. */
  secretReferences: Schema.optionalKey(Schema.Boolean),
  /** A secret request card may be answered with a secret provider reference. */
  secretRequestReferences: Schema.optionalKey(Schema.Boolean),
  /** `secrets.storePasted` keeps a key pasted into the composer out of chat. */
  pastedSecretFiles: Schema.optionalKey(Schema.Boolean),
  /** `secrets.storePasted` may read the key through a secret provider reference. */
  pastedSecretReferences: Schema.optionalKey(Schema.Boolean),
  scratchWorkspaceRoot: Schema.optionalKey(TrimmedNonEmptyString),
  newProjectsRoot: Schema.optionalKey(TrimmedNonEmptyString),
  /**
   * The latest stall long enough to notice, sent only for a few minutes after
   * it. A client that reconnects reads it to say why the host stopped
   * answering. Clients do not cache it, since it describes the host at connect.
   */
  lastEventLoopStall: Schema.optionalKey(ServerEventLoopStall),
  /**
   * The host's clock when it built the config, so clients can count live
   * elapsed times against host timestamps despite clock skew. Only a
   * subscription's first snapshot is fresh; later snapshots may repeat it.
   */
  serverTime: Schema.optionalKey(IsoDateTime),
  /**
   * Never sent in a config snapshot: the theme stream emits the current set
   * before any change, so a snapshot carrying it too would hand every
   * subscriber the same array twice per connect.
   */
  environmentThemes: Schema.optional(Schema.Array(EnvironmentTheme)),
  /** Stream-only and opt-in; the source stream emits the current set on subscribe. */
  usageLimitSources: Schema.optional(UsageLimitSourceSnapshots),
  /** Stream-only and opt-in, like `usageLimitSources`; absent while there is none. */
  hostPressure: Schema.optional(HostPressure),
});
export type ServerConfig = typeof ServerConfig.Type;

/** The snapshot a client that asked for a compact encoding gets, as a `compactSnapshot` event. */
export const CompactServerConfig = ServerConfig.mapFields((fields) => ({
  ...fields,
  settings: Schema.optionalKey(fields.settings),
  sparseSettings: Schema.optionalKey(SparseServerSettings),
  modelCapabilityProfiles: Schema.optionalKey(ModelCapabilityProfiles),
  keybindingsOverridesOnly: Schema.optionalKey(Schema.Literal(true)),
})).check(
  Schema.makeFilter((config) =>
    config.settings !== undefined || config.sparseSettings !== undefined
      ? true
      : "CompactServerConfig must include settings or sparseSettings.",
  ),
);
export type CompactServerConfig = typeof CompactServerConfig.Type;

export function expandCompactServerConfig(config: CompactServerConfig): ServerConfig {
  const {
    settings,
    sparseSettings,
    modelCapabilityProfiles,
    keybindingsOverridesOnly: _keybindingsOverridesOnly,
    providers,
    ...rest
  } = config;
  const resolvedSettings =
    sparseSettings !== undefined ? decodeSparseServerSettings(sparseSettings) : settings;
  if (resolvedSettings === undefined) {
    throw new Error("CompactServerConfig must include settings or sparseSettings.");
  }
  return {
    ...rest,
    providers: expandProviderModelCapabilities(providers, modelCapabilityProfiles),
    settings: resolvedSettings,
  };
}

export function resolveEnvironmentMachineKind(
  config: {
    readonly environment: Pick<ExecutionEnvironmentDescriptor, "platform">;
    readonly settings?: Pick<ServerSettings, "environmentIcon">;
  } | null,
): EnvironmentMachineKind {
  return config?.settings?.environmentIcon ?? config?.environment.platform.machine ?? "server";
}

const ServerUpsertKeybindingReplaceTarget = Schema.Struct({
  key: KeybindingValue,
  command: KeybindingCommand,
  when: Schema.optional(KeybindingWhen),
});

export const ServerUpsertKeybindingInput = Schema.Struct({
  key: KeybindingValue,
  command: KeybindingCommand,
  when: Schema.optional(KeybindingWhen),
  replace: Schema.optional(ServerUpsertKeybindingReplaceTarget),
  overridesOnly: Schema.optionalKey(Schema.Boolean),
  keybindingsDefaultsDigest: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ServerUpsertKeybindingInput = typeof ServerUpsertKeybindingInput.Type;

export const ServerRemoveKeybindingInput = Schema.Struct({
  ...ServerUpsertKeybindingReplaceTarget.fields,
  overridesOnly: Schema.optionalKey(Schema.Boolean),
  keybindingsDefaultsDigest: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ServerRemoveKeybindingInput = typeof ServerRemoveKeybindingInput.Type;

export const ServerUpsertKeybindingResult = Schema.Struct({
  keybindings: ResolvedKeybindingsConfig,
  issues: ServerConfigIssues,
  overridesOnly: Schema.optionalKey(Schema.Literal(true)),
});
export type ServerUpsertKeybindingResult = typeof ServerUpsertKeybindingResult.Type;

export const ServerRemoveKeybindingResult = ServerUpsertKeybindingResult;
export type ServerRemoveKeybindingResult = typeof ServerRemoveKeybindingResult.Type;

export const ServerConfigUpdatedPayload = Schema.Struct({
  issues: ServerConfigIssues,
  providers: ServerProviders,
  settings: Schema.optional(ServerSettingsFullWire),
});
export type ServerConfigUpdatedPayload = typeof ServerConfigUpdatedPayload.Type;

export const ServerConfigKeybindingsUpdatedPayload = Schema.Struct({
  keybindings: ResolvedKeybindingsConfig,
  issues: ServerConfigIssues,
  overridesOnly: Schema.optionalKey(Schema.Literal(true)),
});
export type ServerConfigKeybindingsUpdatedPayload =
  typeof ServerConfigKeybindingsUpdatedPayload.Type;

export const ServerConfigProviderStatusesPayload = Schema.Struct({
  providers: ServerProviders,
  modelCapabilityProfiles: Schema.optionalKey(ModelCapabilityProfiles),
});
export type ServerConfigProviderStatusesPayload = typeof ServerConfigProviderStatusesPayload.Type;

export const ServerConfigProviderStatusDeltasPayload = Schema.Struct({
  /** Every provider in order, as `serverProviderDeltas` from the list this client last received. */
  providers: ForwardCompatibleArray(ServerProviderDelta),
  modelCapabilityProfiles: Schema.optionalKey(ModelCapabilityProfiles),
});
export type ServerConfigProviderStatusDeltasPayload =
  typeof ServerConfigProviderStatusDeltasPayload.Type;

export const ServerConfigSettingsUpdatedPayload = Schema.Struct({
  settings: ServerSettingsFullWire,
});
export type ServerConfigSettingsUpdatedPayload = typeof ServerConfigSettingsUpdatedPayload.Type;

export const ServerConfigStreamSnapshotEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("snapshot"),
  config: ServerConfig,
});
export type ServerConfigStreamSnapshotEvent = typeof ServerConfigStreamSnapshotEvent.Type;

export const ServerConfigStreamCompactSnapshotEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("compactSnapshot"),
  config: CompactServerConfig,
});
export type ServerConfigStreamCompactSnapshotEvent =
  typeof ServerConfigStreamCompactSnapshotEvent.Type;

export const ServerConfigStreamSnapshotUnchangedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("snapshotUnchanged"),
  serverTime: Schema.optionalKey(IsoDateTime),
  lastEventLoopStall: Schema.optionalKey(ServerEventLoopStall),
  providerCheckStamps: Schema.optionalKey(ForwardCompatibleArray(ServerProviderCheckStamp)),
});
export type ServerConfigStreamSnapshotUnchangedEvent =
  typeof ServerConfigStreamSnapshotUnchangedEvent.Type;

function normalizeProviderForSnapshotDigest(provider: ServerProvider) {
  const {
    checkedAt: _checkedAt,
    loadedCatalogDigest: _loadedCatalogDigest,
    slashCommands,
    skills,
    usageLimits,
    versionAdvisory,
    ...rest
  } = provider;
  return {
    ...rest,
    ...(provider.catalogDigest !== undefined ? {} : { slashCommands, skills }),
    ...(usageLimits === undefined ? {} : { usageLimits: { ...usageLimits, checkedAt: undefined } }),
    ...(versionAdvisory === undefined
      ? {}
      : { versionAdvisory: { ...versionAdvisory, checkedAt: undefined } }),
  };
}

const encodeServerSettingsJson = Schema.encodeSync(Schema.toCodecJson(ServerSettings));

/**
 * Deterministic digest of a `ServerConfig` snapshot, excluding per-connect transient fields,
 * stream-only fields, provider `checkedAt` stamps, and client-loaded machine catalogs when
 * `catalogDigest` stands for them.
 */
export function serverConfigSnapshotDigest(config: ServerConfig): string {
  const {
    serverTime: _serverTime,
    lastEventLoopStall: _lastEventLoopStall,
    environmentThemes: _environmentThemes,
    usageLimitSources: _usageLimitSources,
    hostPressure: _hostPressure,
    providers,
    settings,
    ...rest
  } = config;
  return canonicalJsonDigest({
    ...rest,
    settings: encodeServerSettingsJson(settings),
    providers: providers.map(normalizeProviderForSnapshotDigest),
  });
}

function serverConfigProviderCheckStamps(
  providers: ReadonlyArray<ServerProvider>,
): ServerProviderCheckStamp[] {
  return providers.map((provider) => ({
    instanceId: provider.instanceId,
    checkedAt: provider.checkedAt,
    ...(provider.usageLimits === undefined
      ? {}
      : { usageLimitsCheckedAt: provider.usageLimits.checkedAt }),
    ...(provider.versionAdvisory === undefined
      ? {}
      : { versionAdvisoryCheckedAt: provider.versionAdvisory.checkedAt }),
  }));
}

/** The reply to a subscriber whose `knownConfigDigest` matches `config`. */
export function serverConfigSnapshotUnchangedEvent(
  config: ServerConfig,
): ServerConfigStreamSnapshotUnchangedEvent {
  const providerCheckStamps = serverConfigProviderCheckStamps(config.providers);
  return {
    version: 1,
    type: "snapshotUnchanged",
    ...(config.serverTime === undefined ? {} : { serverTime: config.serverTime }),
    ...(config.lastEventLoopStall === undefined
      ? {}
      : { lastEventLoopStall: config.lastEventLoopStall }),
    ...(providerCheckStamps.length > 0 ? { providerCheckStamps } : {}),
  };
}

/** Rebuilds an initial `ServerConfig` from a cached copy plus a `snapshotUnchanged` reply. */
export function expandSnapshotUnchangedConfig(
  cachedConfig: ServerConfig,
  event: ServerConfigStreamSnapshotUnchangedEvent,
): ServerConfig {
  const {
    environmentThemes: _themes,
    usageLimitSources: _sources,
    hostPressure: _pressure,
    lastEventLoopStall: _stall,
    serverTime: _serverTime,
    ...base
  } = cachedConfig;
  const providers =
    event.providerCheckStamps !== undefined && event.providerCheckStamps.length > 0
      ? applyServerProviderCheckStamps(base.providers, event.providerCheckStamps)
      : base.providers;
  return {
    ...base,
    providers,
    ...(event.lastEventLoopStall === undefined
      ? {}
      : { lastEventLoopStall: event.lastEventLoopStall }),
    ...(event.serverTime === undefined ? {} : { serverTime: event.serverTime }),
  };
}

export const ServerConfigStreamKeybindingsUpdatedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("keybindingsUpdated"),
  payload: ServerConfigKeybindingsUpdatedPayload,
});
export type ServerConfigStreamKeybindingsUpdatedEvent =
  typeof ServerConfigStreamKeybindingsUpdatedEvent.Type;

export const ServerConfigStreamProviderStatusesEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("providerStatuses"),
  payload: ServerConfigProviderStatusesPayload,
});
export type ServerConfigStreamProviderStatusesEvent =
  typeof ServerConfigStreamProviderStatusesEvent.Type;

export const ServerConfigStreamProviderStatusDeltasEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("providerStatusDeltas"),
  payload: ServerConfigProviderStatusDeltasPayload,
});
export type ServerConfigStreamProviderStatusDeltasEvent =
  typeof ServerConfigStreamProviderStatusDeltasEvent.Type;

export const ServerConfigStreamSettingsUpdatedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("settingsUpdated"),
  payload: ServerConfigSettingsUpdatedPayload,
});
export type ServerConfigStreamSettingsUpdatedEvent =
  typeof ServerConfigStreamSettingsUpdatedEvent.Type;

export const ServerConfigStreamSettingsPatchedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("settingsPatched"),
  payload: ServerSettingsWirePatch,
});
export type ServerConfigStreamSettingsPatchedEvent =
  typeof ServerConfigStreamSettingsPatchedEvent.Type;

export const ServerConfigEnvironmentThemesUpdatedPayload = Schema.Struct({
  themes: Schema.Array(EnvironmentTheme),
});
export type ServerConfigEnvironmentThemesUpdatedPayload =
  typeof ServerConfigEnvironmentThemesUpdatedPayload.Type;

export const ServerConfigStreamEnvironmentThemesUpdatedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("environmentThemesUpdated"),
  payload: ServerConfigEnvironmentThemesUpdatedPayload,
});
export type ServerConfigStreamEnvironmentThemesUpdatedEvent =
  typeof ServerConfigStreamEnvironmentThemesUpdatedEvent.Type;

export const ServerConfigUsageLimitSourcesUpdatedPayload = Schema.Struct({
  sources: UsageLimitSourceSnapshots,
});
export type ServerConfigUsageLimitSourcesUpdatedPayload =
  typeof ServerConfigUsageLimitSourcesUpdatedPayload.Type;

export const ServerConfigStreamUsageLimitSourcesUpdatedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("usageLimitSourcesUpdated"),
  payload: ServerConfigUsageLimitSourcesUpdatedPayload,
});
export type ServerConfigStreamUsageLimitSourcesUpdatedEvent =
  typeof ServerConfigStreamUsageLimitSourcesUpdatedEvent.Type;

export const ServerConfigStreamHostPressureUpdatedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("hostPressureUpdated"),
  payload: HostPressure,
});
export type ServerConfigStreamHostPressureUpdatedEvent =
  typeof ServerConfigStreamHostPressureUpdatedEvent.Type;

export const ServerConfigDiscoveryUpdatedPayload = Schema.Struct({
  availableEditors: Schema.optionalKey(ForwardCompatibleArray(EditorId)),
  shellRevealInFileManager: Schema.optionalKey(Schema.Boolean),
  shellRevealInFileManagerKind: Schema.optionalKey(FileManagerRevealKind),
  remoteOpenTargets: Schema.optionalKey(ForwardCompatibleArray(RemoteOpenTarget)),
  directEndpoints: Schema.optionalKey(ForwardCompatibleArray(ServerDirectEndpoint)),
});
export type ServerConfigDiscoveryUpdatedPayload = typeof ServerConfigDiscoveryUpdatedPayload.Type;

export const ServerConfigStreamDiscoveryUpdatedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("discoveryUpdated"),
  payload: ServerConfigDiscoveryUpdatedPayload,
});
export type ServerConfigStreamDiscoveryUpdatedEvent =
  typeof ServerConfigStreamDiscoveryUpdatedEvent.Type;

export const ServerConfigCheckStampsUpdatedPayload = Schema.Struct({
  providers: Schema.optionalKey(ForwardCompatibleArray(ServerProviderCheckStamp)),
  usageLimitSources: Schema.optionalKey(ForwardCompatibleArray(UsageLimitSourceCheckStamp)),
});
export type ServerConfigCheckStampsUpdatedPayload =
  typeof ServerConfigCheckStampsUpdatedPayload.Type;

export const ServerConfigStreamCheckStampsUpdatedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("checkStampsUpdated"),
  payload: ServerConfigCheckStampsUpdatedPayload,
});
export type ServerConfigStreamCheckStampsUpdatedEvent =
  typeof ServerConfigStreamCheckStampsUpdatedEvent.Type;

export const ServerConfigStreamEvent = Schema.Union([
  ServerConfigStreamSnapshotEvent,
  ServerConfigStreamCompactSnapshotEvent,
  ServerConfigStreamSnapshotUnchangedEvent,
  ServerConfigStreamKeybindingsUpdatedEvent,
  ServerConfigStreamProviderStatusesEvent,
  ServerConfigStreamProviderStatusDeltasEvent,
  ServerConfigStreamSettingsUpdatedEvent,
  ServerConfigStreamSettingsPatchedEvent,
  ServerConfigStreamEnvironmentThemesUpdatedEvent,
  ServerConfigStreamUsageLimitSourcesUpdatedEvent,
  ServerConfigStreamHostPressureUpdatedEvent,
  ServerConfigStreamDiscoveryUpdatedEvent,
  ServerConfigStreamCheckStampsUpdatedEvent,
]);
export type ServerConfigStreamEvent = typeof ServerConfigStreamEvent.Type;

export const ServerSelfUpdateOutcome = Schema.Struct({
  id: TrimmedNonEmptyString,
  fromVersion: TrimmedNonEmptyString,
  targetVersion: TrimmedNonEmptyString,
  status: Schema.Literals(["committed", "rolled-back", "failed"]),
  reason: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ServerSelfUpdateOutcome = typeof ServerSelfUpdateOutcome.Type;

export const ServerLifecycleReadyPayload = Schema.Struct({
  at: IsoDateTime,
  environment: ExecutionEnvironmentDescriptor,
  updateOutcome: Schema.optionalKey(ServerSelfUpdateOutcome),
});
export type ServerLifecycleReadyPayload = typeof ServerLifecycleReadyPayload.Type;

export const ServerLifecycleWelcomePayload = Schema.Struct({
  environment: ExecutionEnvironmentDescriptor,
  cwd: TrimmedNonEmptyString,
  projectName: TrimmedNonEmptyString,
  bootstrapStatus: Schema.optional(Schema.Literals(["pending", "complete"])),
  bootstrapProjectId: Schema.optional(ProjectId),
  bootstrapThreadId: Schema.optional(ThreadId),
  bootstrapProjectCreated: Schema.optional(Schema.Boolean),
  bootstrapThreadCreated: Schema.optional(Schema.Boolean),
});
export type ServerLifecycleWelcomePayload = typeof ServerLifecycleWelcomePayload.Type;

export const ServerLifecycleLegacyThreadMigrationPayload = Schema.Struct({
  status: Schema.Union([Schema.Literal("running"), Schema.Literal("complete")]),
  totalThreadCount: NonNegativeInt,
});
export type ServerLifecycleLegacyThreadMigrationPayload =
  typeof ServerLifecycleLegacyThreadMigrationPayload.Type;

export const ServerLifecycleStreamWelcomeEvent = Schema.Struct({
  version: Schema.Literal(1),
  sequence: NonNegativeInt,
  type: Schema.Literal("welcome"),
  payload: ServerLifecycleWelcomePayload,
});
export type ServerLifecycleStreamWelcomeEvent = typeof ServerLifecycleStreamWelcomeEvent.Type;

export const ServerLifecycleStreamReadyEvent = Schema.Struct({
  version: Schema.Literal(1),
  sequence: NonNegativeInt,
  type: Schema.Literal("ready"),
  payload: ServerLifecycleReadyPayload,
});
export type ServerLifecycleStreamReadyEvent = typeof ServerLifecycleStreamReadyEvent.Type;

export const ServerLifecycleStreamLegacyThreadMigrationEvent = Schema.Struct({
  version: Schema.Literal(1),
  sequence: NonNegativeInt,
  type: Schema.Literal("legacyThreadMigration"),
  payload: ServerLifecycleLegacyThreadMigrationPayload,
});
export type ServerLifecycleStreamLegacyThreadMigrationEvent =
  typeof ServerLifecycleStreamLegacyThreadMigrationEvent.Type;

export const ServerLifecycleStreamEvent = Schema.Union([
  ServerLifecycleStreamWelcomeEvent,
  ServerLifecycleStreamReadyEvent,
  ServerLifecycleStreamLegacyThreadMigrationEvent,
]);
export type ServerLifecycleStreamEvent = typeof ServerLifecycleStreamEvent.Type;

export const ServerProviderUpdatedPayload = Schema.Struct({
  providers: ServerProviders,
});
export type ServerProviderUpdatedPayload = typeof ServerProviderUpdatedPayload.Type;

export const ServerProviderUpdateInput = Schema.Struct({
  provider: ProviderDriverKind,
  targetVersion: Schema.optionalKey(TrimmedNonEmptyString),
  instanceId: Schema.optionalKey(ProviderInstanceId),
});
export type ServerProviderUpdateInput = typeof ServerProviderUpdateInput.Type;

export class ServerProviderUpdateError extends Schema.TaggedError<
  ServerProviderUpdateError,
  { readonly brand: unique symbol }
>()("ServerProviderUpdateError", {
  provider: ProviderDriverKind,
  reason: TrimmedNonEmptyString,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Provider update failed for ${this.provider}: ${this.reason}`;
  }
}

export const DatabaseMigrationProgress = Schema.Struct({
  current: Schema.Int.check(Schema.isGreaterThan(0)),
  total: Schema.Int.check(Schema.isGreaterThan(0)),
  long: Schema.optionalKey(Schema.Boolean),
});
export type DatabaseMigrationProgress = typeof DatabaseMigrationProgress.Type;

export const ServerStartupStatus = Schema.Struct({
  status: Schema.Literal("starting"),
  migration: Schema.NullOr(DatabaseMigrationProgress),
});
export type ServerStartupStatus = typeof ServerStartupStatus.Type;

export const ServerNpmReleaseInput = Schema.Struct({
  source: Schema.optionalKey(Schema.Literal("github")),
  spec: Schema.String.check(
    Schema.isMaxLength(64),
    Schema.isPattern(/^(?:latest|nightly|\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/),
  ),
});
export type ServerNpmReleaseInput = typeof ServerNpmReleaseInput.Type;

export const ServerNpmRelease = Schema.Struct({
  version: Schema.String,
  databaseMigration: Schema.optionalKey(Schema.Int),
});
export type ServerNpmRelease = typeof ServerNpmRelease.Type;

export class ServerNpmReleaseError extends Schema.TaggedError<
  ServerNpmReleaseError,
  { readonly brand: unique symbol }
>()("ServerNpmReleaseError", { reason: Schema.String }) {
  override get message(): string {
    return `Could not check releases: ${this.reason}`;
  }
}

export const ServerSelfUpdateInput = Schema.Struct({
  /** Exact npm version, never a dist-tag, so server and client agree on the request. */
  targetVersion: TrimmedNonEmptyString,
  /** Desktop-managed hosts move their app to this update track first. Sent only for a track switch. */
  channel: Schema.optionalKey(DesktopUpdateChannelSchema),
  /** The target release's highest migration; the host refuses to leave Nightly without it. */
  targetDatabaseMigration: Schema.optionalKey(Schema.Int),
  stageOnly: Schema.optionalKey(Schema.Boolean),
});
export type ServerSelfUpdateInput = typeof ServerSelfUpdateInput.Type;

export const ServerSelfUpdateResult = Schema.Struct({
  targetVersion: TrimmedNonEmptyString,
  method: ServerSelfUpdateMethod,
  updateId: Schema.optionalKey(TrimmedNonEmptyString),
  desktopUpdateToken: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ServerSelfUpdateResult = typeof ServerSelfUpdateResult.Type;

export const DesktopUpdateCommitInput = Schema.Struct({
  requestId: TrimmedNonEmptyString,
});
export type DesktopUpdateCommitInput = typeof DesktopUpdateCommitInput.Type;

export const ServerSelfUpdateProgressStage = Schema.Literals(["downloading", "installing"]);
export type ServerSelfUpdateProgressStage = typeof ServerSelfUpdateProgressStage.Type;

export const ServerSelfUpdateProgressEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("progress"),
    stage: ServerSelfUpdateProgressStage,
  }),
  Schema.Struct({
    type: Schema.Literal("complete"),
    result: ServerSelfUpdateResult,
  }),
]);
export type ServerSelfUpdateProgressEvent = typeof ServerSelfUpdateProgressEvent.Type;

export class ServerSelfUpdateError extends Schema.TaggedError<
  ServerSelfUpdateError,
  { readonly brand: unique symbol }
>()("ServerSelfUpdateError", {
  reason: TrimmedNonEmptyString,
  /** Set when the host's desktop app refused only because its build and saved tracks differ. */
  trackMismatch: Schema.optionalKey(
    Schema.Struct({
      buildChannel: DesktopUpdateChannelSchema,
      savedChannel: DesktopUpdateChannelSchema,
    }),
  ),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Server update failed: ${this.reason}`;
  }
}

export const SpotlightExclusionStatus = Schema.Struct({
  available: Schema.Boolean,
  directory: TrimmedNonEmptyString,
  excluded: Schema.Boolean,
  excludedByParent: Schema.NullOr(TrimmedNonEmptyString),
});
export type SpotlightExclusionStatus = typeof SpotlightExclusionStatus.Type;

export const ServerSetSpotlightExclusionInput = Schema.Struct({
  excluded: Schema.Boolean,
});
export type ServerSetSpotlightExclusionInput = typeof ServerSetSpotlightExclusionInput.Type;

export const SpotlightExclusionErrorReason = Schema.Literals([
  "unsupported",
  "unavailable",
  "invalid_directory",
  "read_failed",
  "write_failed",
  "verification_failed",
]);
export type SpotlightExclusionErrorReason = typeof SpotlightExclusionErrorReason.Type;

export class SpotlightExclusionError extends Schema.TaggedError<
  SpotlightExclusionError,
  { readonly brand: unique symbol }
>()("SpotlightExclusionError", {
  reason: SpotlightExclusionErrorReason,
  status: Schema.optional(Schema.Int),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "unsupported":
        return "Spotlight Search Privacy exclusion is only supported on macOS.";
      case "unavailable":
        return "macOS Spotlight Search Privacy controls are unavailable on this system.";
      case "invalid_directory":
        return "The T3 data directory does not exist or is not a directory.";
      case "read_failed":
        return "Could not read the macOS Spotlight Search Privacy list.";
      case "write_failed":
        return "Could not update the macOS Spotlight Search Privacy list.";
      case "verification_failed":
        return "Could not confirm the macOS Spotlight Search Privacy update.";
    }
  }
}
