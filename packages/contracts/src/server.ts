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
  ForwardCompatibleArray,
  ForwardCompatibleOptional,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ProviderThreadId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { canonicalJsonDigest } from "./canonicalDigest.ts";
import {
  KeybindingCommand,
  KeybindingValue,
  KeybindingWhen,
  ResolvedKeybindingsConfig,
} from "./keybindings.ts";
import { EditorId, FileManagerRevealKind, RemoteOpenTarget } from "./editor.ts";
import { AppErrorReport } from "./errorTelemetry.ts";
import { ManagedPolicySummary } from "./managedPolicy.ts";
import { ModelCapabilities, ModelCapabilityProfiles, ProviderOptionDescriptor } from "./model.ts";
import { RuntimeMode } from "./providerPolicy.ts";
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
  TelemetryTier,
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

/** Cue: why a status check did not reach `ready`, in categories only, never its text. */
export const ServerProviderStatusReason = Schema.Literals([
  "migration",
  "startup_timeout",
  "models_missing",
  "auth",
  "unknown",
]);
export type ServerProviderStatusReason = typeof ServerProviderStatusReason.Type;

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
  /** The instance's routing could not be read, so it may send its requests to a custom endpoint. */
  endpointUnknown: Schema.optional(Schema.Boolean),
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
  /** What the provider wants users to know before they pick this model, in plain text. */
  notice: Schema.optional(TrimmedNonEmptyString),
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
  // Cue: set on the placeholder a driver publishes until its first
  // status check finishes, so clients do not present it as a real result.
  statusPending: Schema.optionalKey(Schema.Boolean),
  // A category this build does not know reads as absent, so the provider still decodes.
  statusReason: ForwardCompatibleOptional(ServerProviderStatusReason),
  availability: Schema.optional(ServerProviderAvailability),
  unavailableReason: Schema.optional(TrimmedNonEmptyString),
  models: Schema.Array(ServerProviderModel),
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

/**
 * Whether a person or agent can start work on this instance now. Matches the
 * composer's model picker, which only offers `ready` instances: `warning`
 * covers disabled, not yet checked, and unverified sign-in states.
 */
export const isProviderReady = (snapshot: ServerProvider): boolean =>
  snapshot.enabled &&
  snapshot.installed &&
  isProviderAvailable(snapshot) &&
  snapshot.status === "ready" &&
  snapshot.auth.status !== "unauthenticated";

/** Legacy producers omit this field and support text generation. */
export const isProviderTextGenerationCapable = (snapshot: ServerProvider): boolean =>
  snapshot.supportsTextGeneration !== false;

/** Legacy servers omit this field; keep existing behavior until the server reports it. */
export const isProviderCheckoutInvestigationCapable = (snapshot: ServerProvider): boolean =>
  snapshot.investigatesCheckout !== false;

export const OtlpEndpointSource = Schema.Literals(["environment", "bootstrap", "settings"]);
export type OtlpEndpointSource = typeof OtlpEndpointSource.Type;

export const TelemetryLockSource = Schema.Literals(["managed_policy", "environment"]);
export type TelemetryLockSource = typeof TelemetryLockSource.Type;

export const ServerTelemetryStatus = Schema.Struct({
  /** The tier this host runs at, after managed policy and environment variables. */
  effectiveTier: TelemetryTier,
  /** The saved choice. It differs from `effectiveTier` while a lock overrides it. */
  configuredTier: TelemetryTier,
  /** Present while a managed policy or the environment decides the tier. */
  lockedBy: Schema.optionalKey(TelemetryLockSource),
  /** The environment variable (such as `DO_NOT_TRACK`) or the policy's organization. */
  lockDetail: Schema.optionalKey(TrimmedNonEmptyString),
  /**
   * True while a desktop host waits for the user's login shell, which can hold an opt-out.
   * Nothing leaves the host until then. Not a saved choice and not a lock.
   */
  paused: Schema.optionalKey(Schema.Boolean),
});
export type ServerTelemetryStatus = typeof ServerTelemetryStatus.Type;

/** What telemetry may leave a host right now. */
export const sendingTelemetryTier = (status: ServerTelemetryStatus): TelemetryTier =>
  status.paused === true ? "off" : status.effectiveTier;

export class TelemetryLockedError extends Schema.TaggedError<TelemetryLockedError>()(
  "TelemetryLockedError",
  {
    lockedBy: TelemetryLockSource,
    lockDetail: Schema.optionalKey(TrimmedNonEmptyString),
    effectiveTier: TelemetryTier,
  },
) {
  override get message(): string {
    return `Telemetry is locked to ${this.effectiveTier} by ${
      this.lockDetail ??
      (this.lockedBy === "managed_policy" ? "a managed policy" : "the environment")
    }.`;
  }
}

export const ServerSetTelemetryTierInput = Schema.Struct({
  tier: TelemetryTier,
  /** When the user made the choice. Defaults to now. */
  updatedAt: Schema.optionalKey(IsoDateTime),
  /**
   * `fleet_sync` carries a choice from another device or host. It can only lower the tier, and
   * it loses to a newer choice saved on this host.
   */
  source: Schema.optionalKey(Schema.Literal("fleet_sync")),
  /**
   * True when the user reviewed this host and chose to send more from it. Without it the host
   * keeps its tier when the write would raise it, also when the host was lowered in the meantime.
   */
  raise: Schema.optionalKey(Schema.Boolean),
});
export type ServerSetTelemetryTierInput = typeof ServerSetTelemetryTierInput.Type;

export const ClientErrorSource = Schema.Literals([
  "window.error",
  "window.unhandledrejection",
  "router.error",
  "react.error_boundary",
]);
export type ClientErrorSource = typeof ClientErrorSource.Type;

/** An automatic client error report: closed categories and app frames, never free text. */
export const ServerReportClientErrorInput = Schema.Struct({
  runtime: Schema.Literals(["web", "desktop"]),
  source: ClientErrorSource,
  /** An error class name such as `TypeError`, never its message. */
  errorTag: Schema.String.check(Schema.isPattern(/^[A-Za-z_$][\w$.]{0,63}$/)),
  /** App source files or bundle chunks with a line, such as `assets/index-abc.js:1`. */
  appFrames: Schema.optionalKey(
    Schema.Array(
      Schema.String.check(
        Schema.isPattern(/^(?:apps|packages|dist|assets)\/[A-Za-z0-9_./-]{1,200}(?::\d{1,7})?$/),
      ),
    ).check(Schema.isMaxLength(8)),
  ),
});
export type ServerReportClientErrorInput = typeof ServerReportClientErrorInput.Type;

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
  /** This host's telemetry tier and any lock. Absent on servers from before the three tiers. */
  telemetry: Schema.optionalKey(ServerTelemetryStatus),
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

/** Whether this environment's product telemetry is marked as a team or test device. */
export const TelemetryInternalDevice = Schema.Struct({ enabled: Schema.Boolean });
export type TelemetryInternalDevice = typeof TelemetryInternalDevice.Type;

export class TelemetryInternalDeviceError extends Schema.TaggedError<TelemetryInternalDeviceError>()(
  "TelemetryInternalDeviceError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "Could not change the internal device setting.";
  }
}

/**
 * The install's "Share anonymous usage data" switch. `lockedBy` names what keeps it off
 * whatever the user picks: an environment variable or the organization's managed policy.
 */
export const TelemetryPreference = Schema.Struct({
  enabled: Schema.Boolean,
  lockedBy: Schema.NullOr(Schema.Literals(["environment", "policy"])),
});
export type TelemetryPreference = typeof TelemetryPreference.Type;

export const SetTelemetryPreferenceInput = Schema.Struct({ enabled: Schema.Boolean });
export type SetTelemetryPreferenceInput = typeof SetTelemetryPreferenceInput.Type;

export class TelemetryPreferenceError extends Schema.TaggedError<TelemetryPreferenceError>()(
  "TelemetryPreferenceError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "Could not save the usage data setting.";
  }
}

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

export class ServerPrepareTriageError extends Schema.TaggedError<ServerPrepareTriageError>()(
  "ServerPrepareTriageError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "Could not write the triage session files.";
  }
}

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
  /** Display name. Servers that omit it may send arguments in `command`. */
  name: Schema.optionalKey(TrimmedNonEmptyString),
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
  /** Display name. Servers that omit it may send arguments in `command`. */
  name: Schema.optionalKey(TrimmedNonEmptyString),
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

/** Reserve appearance keywords so published themes cannot replace stock preferences. */
export const EnvironmentThemeId = Schema.String.check(
  Schema.isPattern(/^(?!(?:system|light|dark)$)[a-z0-9](?:[a-z0-9-]{0,47})$/),
);
export type EnvironmentThemeId = typeof EnvironmentThemeId.Type;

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

/**
 * A failure in background work that belongs to no thread: reminders,
 * automations, scheduled runs, worktree cleanup, remote access. Clients list
 * them in one notifications place instead of separate banners.
 */
export const BackgroundNotice = Schema.Struct({
  /** Stable per problem, so a repeat updates the notice instead of adding one. */
  id: TrimmedNonEmptyString,
  area: Schema.Literals([
    "reminders",
    "automations",
    "scheduled-tasks",
    "worktrees",
    "remote-access",
    "updates",
    "settings",
    "tasks",
    "app",
  ]),
  severity: Schema.Literals(["info", "warning", "error"]),
  title: TrimmedNonEmptyString,
  message: TrimmedNonEmptyString,
  detail: Schema.optionalKey(Schema.String),
  /** An in-app path that fixes the problem; clients add the notice's environment. */
  link: Schema.optionalKey(
    Schema.Struct({ label: TrimmedNonEmptyString, path: TrimmedNonEmptyString }),
  ),
  occurredAt: IsoDateTime,
});
export type BackgroundNotice = typeof BackgroundNotice.Type;

/** Reported while Cue Connect holds an older key for the environment, so clients read its link state again. */
export const LINK_KEY_STALE_NOTICE_ID = "remote-access:link-key-stale";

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
  /** Only for subscribers that asked for background notices. */
  backgroundNotices: Schema.optionalKey(ForwardCompatibleArray(BackgroundNotice)),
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

/** Sent with a settings push when the host's telemetry status changes. Older servers send none. */
const TelemetryStatusPush = {
  telemetry: Schema.optionalKey(ServerTelemetryStatus),
  relayTracingAllowed: Schema.optionalKey(Schema.Boolean),
};

export const ServerConfigSettingsUpdatedPayload = Schema.Struct({
  settings: ServerSettingsFullWire,
  ...TelemetryStatusPush,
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
  payload: Schema.Struct({ ...ServerSettingsWirePatch.fields, ...TelemetryStatusPush }),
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

export const ServerConfigStreamBackgroundNoticesUpdatedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("backgroundNoticesUpdated"),
  payload: Schema.Struct({ notices: ForwardCompatibleArray(BackgroundNotice) }),
});
export type ServerConfigStreamBackgroundNoticesUpdatedEvent =
  typeof ServerConfigStreamBackgroundNoticesUpdatedEvent.Type;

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
  ServerConfigStreamBackgroundNoticesUpdatedEvent,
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

export class ServerProviderUpdateError extends Schema.TaggedError<ServerProviderUpdateError>()(
  "ServerProviderUpdateError",
  {
    provider: ProviderDriverKind,
    reason: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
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

export class ServerNpmReleaseError extends Schema.TaggedError<ServerNpmReleaseError>()(
  "ServerNpmReleaseError",
  { reason: Schema.String },
) {
  override get message(): string {
    return `Could not check the configured npm registry: ${this.reason}`;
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

/** Sections of docs/user/updating.md (GitHub heading anchors). */
const UPDATING_TROUBLESHOOTING_SECTIONS = ["update-refused-old-service-launcher"] as const;
export type UpdatingTroubleshootingSection = (typeof UPDATING_TROUBLESHOOTING_SECTIONS)[number];

/** Server update refusals link here as "More info". */
export function updatingTroubleshootingUrl(section: UpdatingTroubleshootingSection): string {
  return `https://github.com/pingdotgg/t3code/blob/main/docs/user/updating.md#${section}`;
}

export class ServerSelfUpdateError extends Schema.TaggedError<ServerSelfUpdateError>()(
  "ServerSelfUpdateError",
  {
    reason: TrimmedNonEmptyString,
    /** Set when the host's desktop app refused only because its build and saved tracks differ. */
    trackMismatch: Schema.optionalKey(
      Schema.Struct({
        buildChannel: DesktopUpdateChannelSchema,
        savedChannel: DesktopUpdateChannelSchema,
      }),
    ),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Server update failed: ${this.reason}`;
  }
}

const OnboardingStep = Schema.Literals(["connection", "agents", "import"]);
/**
 * Which first-run screens sent the event; absent means upstream's wizard.
 * `first_run` is no screen at all: a new user lands in the app while it
 * installs OpenCode for them. `welcome` is upstream's Welcome page;
 * `cue` was the agent table it replaced.
 */
const OnboardingFlow = Schema.optionalKey(
  Schema.Literals(["upstream", "cue", "first_run", "welcome"]),
);

// Driver kinds are free-form slugs, so a client could put any text there. Telemetry names
// only the drivers we ship; anything else is "other".
const TELEMETRY_PROVIDERS = [
  "codex",
  "claudeAgent",
  "cursor",
  "grok",
  "opencode",
  "antigravity",
  "muse",
  "pi",
  "ollama",
  "acpRegistry",
] as const;
const TelemetryProvider = Schema.Literals([...TELEMETRY_PROVIDERS, "other"]);
const isShippedTelemetryProvider = Schema.is(Schema.Literals(TELEMETRY_PROVIDERS));

export const toTelemetryProvider = (driver: string): typeof TelemetryProvider.Type =>
  isShippedTelemetryProvider(driver) ? driver : "other";

/**
 * The app section a UI event happened in, derived from the route's shape. Never
 * a route param, so no thread, task or project id reaches analytics.
 */
export const AppView = Schema.Literals([
  "home",
  "threads",
  "new_thread",
  "tasks",
  "planner",
  "automations",
  "agents",
  "bots",
  "settings",
  "usage",
  "projects",
  "pull_requests",
  "onboarding",
  "other",
]);
export type AppView = typeof AppView.Type;

/**
 * Click targets are `data-track` names written in our code. Button text, labels
 * and titles carry thread, task and project names, so they are never a target.
 */
export const UI_TRACK_TARGET_PATTERN = /^[a-z0-9_.-]{1,64}$/;
/** A click on an element without a valid `data-track` name. */
export const UI_UNTRACKED_TARGET = "untracked";

export const FirstRunAgentFailureReason = Schema.Literals([
  "install",
  ...ServerProviderStatusReason.literals,
]);
export type FirstRunAgentFailureReason = typeof FirstRunAgentFailureReason.Type;

/** The failures the no-agent screen tells apart. */
export const NoAgentScreenFailure = Schema.Literals(["install", "timeout", "models"]);
export type NoAgentScreenFailure = typeof NoAgentScreenFailure.Type;

/**
 * UI events the server records as product telemetry, so they share the
 * install's identity with its server events. Bounded values only.
 */
export const ClientTelemetryEvent = Schema.Union([
  Schema.Struct({
    event: Schema.Literal("onboarding.step.viewed"),
    step: OnboardingStep,
    flow: OnboardingFlow,
  }),
  Schema.Struct({
    event: Schema.Literal("onboarding.step.completed"),
    step: OnboardingStep,
    flow: OnboardingFlow,
    outcome: Schema.Literals(["continued", "skipped"]),
    /** Agents step: providers ready on the environments being set up. */
    readyProviders: Schema.optionalKey(NonNegativeInt),
  }),
  Schema.Struct({
    event: Schema.Literal("onboarding.agent.action"),
    provider: TelemetryProvider,
    action: Schema.Literals(["install", "sign_in", "continue_with_chatgpt", "use_existing_cli"]),
  }),
  Schema.Struct({
    event: Schema.Literal("onboarding.agent.terminal_closed"),
    provider: TelemetryProvider,
    action: Schema.Literals(["install", "sign_in"]),
    installed: Schema.Boolean,
    authStatus: ServerProviderAuthStatus,
  }),
  Schema.Struct({
    event: Schema.Literal("onboarding.first_run_agent"),
    outcome: Schema.Literals(["started", "ready", "failed", "retried", "connect_other"]),
    /** With `failed`: the install, or the first agent's start after it. */
    reason: Schema.optionalKey(FirstRunAgentFailureReason),
    /** With `retried`: the app's own second attempt after the first failed, not a Retry press. */
    automatic: Schema.optionalKey(Schema.Literal(true)),
    /** The user picked the install on the no-agent screen; without it, the app installed on its own. */
    source: Schema.optionalKey(Schema.Literal("no_agent_screen")),
  }),
  Schema.Struct({
    /** The first-launch screen for a user with no coding agent installed, and each click on it. */
    event: Schema.Literal("onboarding.no_agent_screen"),
    action: Schema.Literals([
      "shown",
      "install_clicked",
      "copy_prompt_clicked",
      "setup_myself_clicked",
      "try_again_clicked",
      "setup_another_way_clicked",
    ]),
    /** With `shown`: the user's agents found installed, and those of them signed out. */
    installedAgents: Schema.optionalKey(NonNegativeInt),
    signedOutAgents: Schema.optionalKey(NonNegativeInt),
    /** With `shown`: some agent checks had not answered when the wait for them ran out. */
    checksTimedOut: Schema.optionalKey(Schema.Boolean),
    /** With `install_clicked`: 1 for this window's first click, higher for later ones. */
    attempt: Schema.optionalKey(PositiveInt),
    /** With `copy_prompt_clicked` and `setup_myself_clicked`: a failed install was shown before. */
    afterFailure: Schema.optionalKey(Schema.Boolean),
    /** With `setup_myself_clicked`: the setup prompt was copied before. */
    copiedPrompt: Schema.optionalKey(Schema.Boolean),
    /** With `try_again_clicked`: the failure it retries. */
    reason: Schema.optionalKey(NoAgentScreenFailure),
    /** With `setup_another_way_clicked`: the install in progress, or the failure shown. */
    during: Schema.optionalKey(Schema.Literals(["installing", ...NoAgentScreenFailure.literals])),
  }),
  Schema.Struct({
    /** The free agent's first message, and each quick reply clicked under it. */
    event: Schema.Literal("onboarding.agent_setup_offer"),
    action: Schema.Literals(["shown", "choice_clicked"]),
    /** With `choice_clicked`. Typed names after `something_else` are never sent. */
    choice: Schema.optionalKey(
      Schema.Literals(["claude", "codex", "antigravity", "something_else", "not_now"]),
    ),
  }),
  Schema.Struct({
    /** The first message after the no-agent screen, once per install of the app. */
    event: Schema.Literal("onboarding.first_message_sent"),
    /** The way the user chose on the screen last, if any. */
    path: Schema.optionalKey(
      Schema.Literals(["installed_free_agent", "setup_myself", "copied_prompt"]),
    ),
    provider: TelemetryProvider,
    msSinceScreen: NonNegativeInt,
  }),
  Schema.Struct({
    event: Schema.Literal("onboarding.completed"),
    flow: OnboardingFlow,
    importedProject: Schema.Boolean,
    importedThreads: NonNegativeInt,
  }),
  Schema.Struct({
    event: Schema.Literals(["composer.provider_setup.shown", "composer.provider_setup.clicked"]),
    /** The provider "Open provider settings" leads to, if any. */
    target: Schema.optionalKey(TelemetryProvider),
  }),
  Schema.Struct({
    /** First-run setup finished in this window, then no turn within `thresholdMs`. */
    event: Schema.Literal("onboarding.first_screen_idle"),
    thresholdMs: PositiveInt,
  }),
  Schema.Struct({
    event: Schema.Literal("app.view.opened"),
    view: AppView,
  }),
  Schema.Struct({
    /** An error the client did not handle; see `AppErrorReport`. */
    event: Schema.Literal("app.error"),
    ...AppErrorReport.fields,
  }),
  Schema.Struct({
    event: Schema.Literal("ui.click"),
    view: AppView,
    role: Schema.Literals(["button", "tab", "menuitem", "link"]),
    target: Schema.String.check(Schema.isPattern(UI_TRACK_TARGET_PATTERN)),
  }),
]);
export type ClientTelemetryEvent = typeof ClientTelemetryEvent.Type;
