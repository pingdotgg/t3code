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
import { ManagedPolicySummary } from "./managedPolicy.ts";
import { ModelCapabilities, ModelCapabilityProfiles, ProviderOptionDescriptor } from "./model.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { HostPressure } from "./resourceTelemetry.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import {
  ServerProviderUsageLimits,
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshot,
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
  /** The fields as written in the file. One that is missing or not a string is left out. */
  entry: Schema.optionalKey(
    Schema.Struct({
      key: Schema.optionalKey(Schema.String),
      command: Schema.optionalKey(Schema.String),
      when: Schema.optionalKey(Schema.String),
    }),
  ),
  invalidField: Schema.optionalKey(Schema.Literals(["key", "command", "when"])),
});
export type KeybindingsInvalidEntryIssue = typeof KeybindingsInvalidEntryIssue.Type;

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
  /** The last lookup failed, so `latestVersion` is missing or left from an earlier one. */
  checkFailed: Schema.optionalKey(Schema.Boolean),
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

function sameJsonValue(left: unknown, right: unknown): boolean {
  if (left === right || Object.is(left, right)) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    for (let index = 0; index < left.length; index += 1) {
      if (!sameJsonValue(left[index], right[index])) return false;
    }
    return true;
  }
  const before = left as Record<string, unknown>;
  const after = right as Record<string, unknown>;
  for (const key of Object.keys(before)) {
    if (!sameJsonValue(before[key], Object.hasOwn(after, key) ? after[key] : undefined)) {
      return false;
    }
  }
  for (const key of Object.keys(after)) {
    if (!Object.hasOwn(before, key) && after[key] !== undefined) {
      return false;
    }
  }
  return true;
}

const sameJson = sameJsonValue;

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

export const ServerProviderUsageLimitsDelta = Schema.Struct({
  instanceId: ProviderInstanceId,
  checkedAt: IsoDateTime,
  /** `null` clears `usageLimits`; an object replaces it. */
  usageLimits: Schema.NullOr(ServerProviderUsageLimits),
});
export type ServerProviderUsageLimitsDelta = typeof ServerProviderUsageLimitsDelta.Type;

export const UsageLimitSourceAccountDelta = UsageLimitSourceAccount.mapFields((fields) => ({
  ...fields,
  /** Omitted when unchanged from the held account; `null` clears or marks no routed models. */
  models: Schema.optionalKey(Schema.NullOr(Schema.Array(TrimmedNonEmptyString))),
}));
export type UsageLimitSourceAccountDelta = typeof UsageLimitSourceAccountDelta.Type;

export const UsageLimitSourceDelta = UsageLimitSourceSnapshot.mapFields((fields) => ({
  ...fields,
  /** Omitted when the source's accounts are unchanged from the held snapshot. */
  accounts: Schema.optionalKey(ForwardCompatibleArray(UsageLimitSourceAccountDelta)),
}));
export type UsageLimitSourceDelta = typeof UsageLimitSourceDelta.Type;

function sameProviderExceptUsageLimits(before: ServerProvider, after: ServerProvider): boolean {
  if (Object.is(before, after)) return true;
  const left = before as Record<string, unknown>;
  const right = after as Record<string, unknown>;
  for (const key of Object.keys(left)) {
    if (key === "checkedAt" || key === "usageLimits") continue;
    if (!sameJsonValue(left[key], Object.hasOwn(right, key) ? right[key] : undefined)) {
      return false;
    }
  }
  for (const key of Object.keys(right)) {
    if (key === "checkedAt" || key === "usageLimits") continue;
    if (!Object.hasOwn(left, key) && right[key] !== undefined) {
      return false;
    }
  }
  return true;
}

/**
 * Extracts compact usage-limit deltas when only `checkedAt` or `usageLimits` changed on existing
 * providers in order; returns `null` if list membership or any other field changed.
 */
export function serverProviderUsageLimitsDeltas(
  previous: ReadonlyArray<ServerProvider>,
  next: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ServerProviderUsageLimitsDelta> | null {
  if (previous.length !== next.length) return null;
  const deltas: ServerProviderUsageLimitsDelta[] = [];
  for (let index = 0; index < next.length; index += 1) {
    const before = previous[index]!;
    const after = next[index]!;
    if (before.instanceId !== after.instanceId) return null;
    if (before === after) continue;
    if (!sameProviderExceptUsageLimits(before, after)) return null;
    if (
      before.checkedAt === after.checkedAt &&
      sameJsonValue(before.usageLimits, after.usageLimits)
    ) {
      continue;
    }
    deltas.push({
      instanceId: after.instanceId,
      checkedAt: after.checkedAt,
      usageLimits: after.usageLimits ?? null,
    });
  }
  return deltas;
}

/**
 * Applies `serverProviderUsageLimitsDeltas`, preserving reference equality for unchanged providers.
 * Returns `null` when any delta targets an `instanceId` missing from `previous`.
 */
export function applyServerProviderUsageLimitsDeltas(
  previous: ReadonlyArray<ServerProvider>,
  deltas: ReadonlyArray<ServerProviderUsageLimitsDelta>,
): ReadonlyArray<ServerProvider> | null {
  if (deltas.length === 0) return previous;
  const knownInstanceIds = new Set(previous.map((provider) => provider.instanceId));
  for (const delta of deltas) {
    if (!knownInstanceIds.has(delta.instanceId)) return null;
  }
  const byInstanceId = new Map(deltas.map((delta) => [delta.instanceId, delta]));
  let changed = false;
  const next = previous.map((provider) => {
    const delta = byInstanceId.get(provider.instanceId);
    if (delta === undefined) return provider;
    if (delta.usageLimits === null) {
      if (provider.usageLimits === undefined && provider.checkedAt === delta.checkedAt) {
        return provider;
      }
      changed = true;
      const { usageLimits: _cleared, ...rest } = provider;
      return { ...rest, checkedAt: delta.checkedAt };
    }
    const usageLimits =
      provider.usageLimits !== undefined && sameJsonValue(provider.usageLimits, delta.usageLimits)
        ? provider.usageLimits
        : delta.usageLimits;
    if (provider.checkedAt === delta.checkedAt && usageLimits === provider.usageLimits) {
      return provider;
    }
    changed = true;
    return {
      ...provider,
      checkedAt: delta.checkedAt,
      usageLimits,
    };
  });
  return changed ? next : previous;
}

function indexSourceAccounts(
  accounts: ReadonlyArray<UsageLimitSourceAccount>,
): Map<string, Map<string, UsageLimitSourceAccount | null>> {
  const byId = new Map<string, Map<string, UsageLimitSourceAccount | null>>();
  for (const account of accounts) {
    let byDriver = byId.get(account.id);
    if (byDriver === undefined) {
      byDriver = new Map();
      byId.set(account.id, byDriver);
    }
    // `null` marks duplicate `(id, driver)` entries so model-list omission stays unambiguous.
    byDriver.set(account.driver, byDriver.has(account.driver) ? null : account);
  }
  return byId;
}

function lookupUniqueSourceAccount(
  index: ReadonlyMap<string, ReadonlyMap<string, UsageLimitSourceAccount | null>>,
  id: string,
  driver: string,
): UsageLimitSourceAccount | undefined {
  const match = index.get(id)?.get(driver);
  return match === null ? undefined : match;
}

/**
 * Extracts sparse deltas for changed usage-limit sources, omitting unchanged `accounts` arrays and
 * unchanged per-account `models` lists. Returns `null` if source membership or order changed.
 */
export function usageLimitSourceDeltas(
  previous: ReadonlyArray<UsageLimitSourceSnapshot>,
  next: ReadonlyArray<UsageLimitSourceSnapshot>,
): ReadonlyArray<UsageLimitSourceDelta> | null {
  if (previous.length !== next.length) return null;
  const deltas: UsageLimitSourceDelta[] = [];
  for (let index = 0; index < next.length; index += 1) {
    const before = previous[index]!;
    const after = next[index]!;
    if (before.id !== after.id) return null;
    if (sameJsonValue(before, after)) continue;
    const { accounts, ...rest } = after;
    if (sameJsonValue(before.accounts, accounts)) {
      deltas.push(rest);
      continue;
    }
    const previousAccounts = indexSourceAccounts(before.accounts);
    const accountDeltas: UsageLimitSourceAccountDelta[] = accounts.map((account) => {
      const prevAccount = lookupUniqueSourceAccount(previousAccounts, account.id, account.driver);
      const { models, ...accountRest } = account;
      if (prevAccount !== undefined && sameJsonValue(prevAccount.models, models)) {
        return accountRest;
      }
      return { ...accountRest, models: models ?? null };
    });
    deltas.push({ ...rest, accounts: accountDeltas });
  }
  return deltas;
}

/**
 * Applies `usageLimitSourceDeltas`, preserving reference equality for unchanged sources and
 * accounts. Returns `null` when a source baseline or an omitted account `models` baseline is missing.
 */
export function applyUsageLimitSourceDeltas(
  previous: ReadonlyArray<UsageLimitSourceSnapshot>,
  deltas: ReadonlyArray<UsageLimitSourceDelta>,
): ReadonlyArray<UsageLimitSourceSnapshot> | null {
  if (deltas.length === 0) return previous;
  const knownSourceIds = new Set(previous.map((source) => source.id));
  for (const delta of deltas) {
    if (!knownSourceIds.has(delta.id)) return null;
  }
  const bySourceId = new Map(deltas.map((delta) => [delta.id, delta]));
  let changed = false;
  const next: UsageLimitSourceSnapshot[] = [];
  for (const base of previous) {
    const delta = bySourceId.get(base.id);
    if (delta === undefined) {
      next.push(base);
      continue;
    }
    const {
      accounts: deltaAccounts,
      quotaAccounts: deltaQuotaAccounts,
      unreadProviders: deltaUnreadProviders,
      ...deltaRest
    } = delta;
    let accounts: ReadonlyArray<UsageLimitSourceAccount>;
    if (deltaAccounts === undefined) {
      accounts = base.accounts;
    } else {
      const previousAccounts = indexSourceAccounts(base.accounts);
      const rebuiltAccounts: UsageLimitSourceAccount[] = [];
      let accountsChanged = deltaAccounts.length !== base.accounts.length;
      for (let index = 0; index < deltaAccounts.length; index += 1) {
        const deltaAccount = deltaAccounts[index]!;
        const prevAccount = lookupUniqueSourceAccount(
          previousAccounts,
          deltaAccount.id,
          deltaAccount.driver,
        );
        const { models: deltaModels, ...accountRest } = deltaAccount;
        let resolvedModels: ReadonlyArray<string> | undefined;
        if (deltaModels === undefined) {
          if (prevAccount === undefined) return null;
          resolvedModels = prevAccount.models;
        } else if (deltaModels === null) {
          resolvedModels = undefined;
        } else {
          resolvedModels =
            prevAccount !== undefined && sameJsonValue(prevAccount.models, deltaModels)
              ? prevAccount.models
              : deltaModels;
        }
        const candidate: UsageLimitSourceAccount =
          resolvedModels === undefined ? accountRest : { ...accountRest, models: resolvedModels };
        const rebuiltAccount =
          prevAccount !== undefined && sameJsonValue(prevAccount, candidate)
            ? prevAccount
            : candidate;
        if (rebuiltAccount !== base.accounts[index]) {
          accountsChanged = true;
        }
        rebuiltAccounts.push(rebuiltAccount);
      }
      accounts = accountsChanged ? rebuiltAccounts : base.accounts;
    }
    const quotaAccounts =
      deltaQuotaAccounts !== undefined && sameJsonValue(base.quotaAccounts, deltaQuotaAccounts)
        ? base.quotaAccounts
        : deltaQuotaAccounts;
    const unreadProviders =
      deltaUnreadProviders !== undefined &&
      sameJsonValue(base.unreadProviders, deltaUnreadProviders)
        ? base.unreadProviders
        : deltaUnreadProviders;
    const candidateSource: UsageLimitSourceSnapshot = {
      ...deltaRest,
      ...(quotaAccounts === undefined ? {} : { quotaAccounts }),
      ...(unreadProviders === undefined ? {} : { unreadProviders }),
      accounts,
    };
    if (sameJsonValue(base, candidateSource)) {
      next.push(base);
    } else {
      changed = true;
      next.push(candidateSource);
    }
  }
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

/** The boolean `T3CODE_FEATURE_FLAGS` a server started with. Unset flags are off. */
export const ServerFeatureFlags = Schema.Struct({
  secretProviders: Schema.optionalKey(Schema.Boolean),
});
export type ServerFeatureFlags = typeof ServerFeatureFlags.Type;

export const ServerUpdateRefusal = Schema.Struct({
  targetVersion: TrimmedNonEmptyString,
  reason: TrimmedNonEmptyString,
});
export type ServerUpdateRefusal = typeof ServerUpdateRefusal.Type;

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
  /** Releases this server refuses to install until it restarts, oldest first. */
  refusedUpdates: Schema.optionalKey(Schema.Array(ServerUpdateRefusal)),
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

/** Unvalidated, so a rule the server reported as invalid can be removed too. */
export const ServerRemoveKeybindingInput = Schema.Struct({
  key: Schema.String,
  command: Schema.String,
  when: Schema.optional(Schema.String),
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
  refusedUpdates: Schema.optionalKey(Schema.Array(ServerUpdateRefusal)),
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

export const ServerConfigUsageLimitsUpdatedPayload = Schema.Struct({
  providers: Schema.optionalKey(ForwardCompatibleArray(ServerProviderUsageLimitsDelta)),
  usageLimitSources: Schema.optionalKey(ForwardCompatibleArray(UsageLimitSourceDelta)),
});
export type ServerConfigUsageLimitsUpdatedPayload =
  typeof ServerConfigUsageLimitsUpdatedPayload.Type;

export const ServerConfigStreamUsageLimitsUpdatedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("usageLimitsUpdated"),
  payload: ServerConfigUsageLimitsUpdatedPayload,
});
export type ServerConfigStreamUsageLimitsUpdatedEvent =
  typeof ServerConfigStreamUsageLimitsUpdatedEvent.Type;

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
  ServerConfigStreamUsageLimitsUpdatedEvent,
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
