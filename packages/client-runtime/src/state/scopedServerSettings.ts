import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import {
  ClientSettingsSchema,
  globalIdleCompaction,
  idleCompactionPatch,
  isNullableProjectSettingsOverride,
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  readsIdleCompactionModes,
  ServerSettings,
  type ClientSettingsPatch,
  type ProjectScopedServerSettingKey,
  type ProjectSettingsOverrides,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import type { T3ProjectFile } from "@t3tools/contracts/t3ProjectFile";
import {
  clearProjectSettingsOverrides,
  resolveProjectSettings,
  resolveWorktreeCleanup,
  type ProjectSettingSource,
} from "@t3tools/shared/projectSettings";
import * as Equal from "effect/Equal";
import { type M, mSource, msg } from "gt-i18n";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { managedRuntimeModeDenial } from "../contractLabels.ts";
import { isSettingsConfigPending, supportsSharedSettingsSync } from "./sharedSettings.ts";

export type ScopedSettingsPatch = ServerSettingsPatch & ClientSettingsPatch;

export interface ScopedSettingsEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: {
    readonly settings: ServerSettings;
    readonly environment?: { readonly serverVersion: string };
    readonly managedPolicy?: ManagedPolicySummary | undefined;
  } | null;
}

interface SettingsScopeMember {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  /** Finds the checkout's t3.json, for a client that reads those files. */
  readonly physicalProjectKey?: string;
}

/** What a settings page edits: environments, or one project's checkouts on them. */
export type SettingsScope = {
  readonly environmentIds: readonly EnvironmentId[];
  readonly members: readonly SettingsScopeMember[];
} & (
  | { readonly kind: "all" | "project" | "checkout" }
  | { readonly kind: "environment"; readonly label: string }
  | { readonly kind: "unavailable"; readonly message: string }
);

/** The scope of a filter that selects environments and optionally a project; null means none. */
export function settingsFilterScope(
  environments: readonly Pick<ScopedSettingsEnvironment, "environmentId">[],
  members: readonly SettingsScopeMember[] | null,
): SettingsScope {
  const selectedIds = environments.map((environment) => environment.environmentId);
  if (members === null) return { kind: "all", environmentIds: selectedIds, members: [] };
  const selected = members.filter((member) => selectedIds.includes(member.environmentId));
  return {
    kind: "project",
    environmentIds: [...new Set(selected.map((member) => member.environmentId))],
    members: selected,
  };
}

const SERVER_KEYS = new Set<string>(Object.keys(ServerSettings.fields));
const CLIENT_KEYS = new Set<string>(Object.keys(ClientSettingsSchema.fields));
const PROJECT_SCOPED_KEYS = new Set<string>(PROJECT_SCOPED_SERVER_SETTING_KEYS);

export function isProjectScopedSettingKey(key: string): key is ProjectScopedServerSettingKey {
  return PROJECT_SCOPED_KEYS.has(key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The representative supplies display values, never the set of write targets. */
export function selectScopedSettingsEnvironments<T extends ScopedSettingsEnvironment>(
  scope: SettingsScope,
  available: readonly T[],
  primaryEnvironmentId: EnvironmentId | null,
) {
  const selectedIds = new Set(scope.environmentIds);
  const environments = available.filter((environment) =>
    selectedIds.has(environment.environmentId),
  );
  const connectedEnvironments = environments.filter(supportsSharedSettingsSync);
  const environment =
    connectedEnvironments.find((candidate) => candidate.environmentId === primaryEnvironmentId) ??
    connectedEnvironments[0] ??
    null;
  const configPending = isSettingsConfigPending(environments);
  return { environments, connectedEnvironments, environment, configPending };
}

/** One value of each setting on the page: an environment's, or a project's checkout on it. */
export interface ScopedSettingsTarget<
  E extends ScopedSettingsEnvironment = ScopedSettingsEnvironment,
> {
  readonly environment: E;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly projectId: ProjectId | null;
  readonly settings: ServerSettings;
  readonly sources: Readonly<Record<ProjectScopedServerSettingKey, ProjectSettingSource>>;
}

export function resolveScopedSettingsTargets<E extends ScopedSettingsEnvironment>(
  scope: SettingsScope,
  connectedEnvironments: readonly E[],
  // A member absent here has no file tier yet; null is a missing or invalid file.
  projectFiles?: ReadonlyMap<string, T3ProjectFile | null>,
): readonly ScopedSettingsTarget<E>[] {
  const byId = new Map(
    connectedEnvironments.map((environment) => [environment.environmentId, environment]),
  );
  if (scope.kind === "project" || scope.kind === "checkout") {
    return scope.members.flatMap((member) => {
      const environment = byId.get(member.environmentId);
      if (!environment?.serverConfig) return [];
      const projectFile =
        member.physicalProjectKey === undefined
          ? undefined
          : projectFiles?.get(member.physicalProjectKey);
      const resolved =
        projectFile === undefined
          ? resolveProjectSettings(environment.serverConfig.settings, member.id)
          : resolveProjectSettings(environment.serverConfig.settings, member.id, null, projectFile);
      return [
        {
          environment,
          environmentId: member.environmentId,
          label: environment.label,
          projectId: member.id,
          settings: resolved.settings,
          sources: resolved.sources,
        },
      ];
    });
  }
  return connectedEnvironments.flatMap((environment) =>
    environment.serverConfig
      ? [
          {
            environment,
            environmentId: environment.environmentId,
            label: environment.label,
            projectId: null,
            settings: environment.serverConfig.settings,
            sources: resolveProjectSettings(environment.serverConfig.settings, null).sources,
          },
        ]
      : [],
  );
}

export function scopedSettingsTargetMember<Scope extends SettingsScope>(
  scope: Scope,
  target: Pick<ScopedSettingsTarget, "environmentId" | "projectId">,
): Scope["members"][number] | undefined {
  if (scope.kind !== "project" && scope.kind !== "checkout") return undefined;
  return scope.members.find(
    (member) => member.environmentId === target.environmentId && member.id === target.projectId,
  );
}

export function scopedSettingsAreMixed(
  targets: readonly Pick<ScopedSettingsTarget, "settings">[],
  keys: readonly (keyof ServerSettings)[],
): boolean {
  const first = targets[0];
  return (
    first !== undefined &&
    targets.some((candidate) =>
      keys.some((key) => !Equal.equals(first.settings[key], candidate.settings[key])),
    )
  );
}

/**
 * Servers store the idle compaction mode differently by version, so selected
 * environments are compared by the mode each resolves to, and "Never" is offered
 * only when every one of them can store it.
 */
export function scopedIdleCompaction(targets: readonly Pick<ScopedSettingsTarget, "settings">[]) {
  const modes = targets.map((candidate) => globalIdleCompaction(candidate.settings));
  return {
    mixed: modes.some((mode) => mode !== modes[0]),
    neverAvailable: targets.every((candidate) => readsIdleCompactionModes(candidate.settings)),
  };
}

export type ScopedSettingSource = ProjectSettingSource | "mixed";

export function scopedSettingsSource(
  targets: readonly Pick<ScopedSettingsTarget, "sources">[],
  keys: readonly (keyof ServerSettings)[],
): ScopedSettingSource {
  const scoped = keys.filter(isProjectScopedSettingKey);
  if (scoped.length === 0 || targets.length === 0) return "environment";
  const sources = new Set(targets.flatMap((target) => scoped.map((key) => target.sources[key])));
  return sources.size > 1
    ? "mixed"
    : sources.has("project")
      ? "project"
      : sources.has("t3.json")
        ? "t3.json"
        : "environment";
}

/** The value all targets share, or null when they differ. */
export function uniformMobileSetting<K extends keyof ServerSettings>(
  targets: readonly Pick<ScopedSettingsTarget, "settings">[],
  key: K,
): ServerSettings[K] | null {
  const reference = targets[0];
  if (!reference) return null;
  const value = reference.settings[key];
  return targets.every((target) => Equal.equals(target.settings[key], value)) ? value : null;
}

/** Dot paths of what `patch` sets, as a policy names them. */
const patchPaths = (patch: object, prefix = ""): string[] =>
  Object.entries(patch).flatMap(([key, value]) =>
    isPlainObject(value) && Object.keys(value).length > 0
      ? patchPaths(value, `${prefix}${key}.`)
      : [`${prefix}${key}`],
  );

/** What a control changes: a patch, or the paths of its settings when any value may follow. */
type SettingChange = ServerSettingsPatch | readonly string[];

const isPaths = (change: SettingChange): change is readonly string[] => Array.isArray(change);

type CanWriteSettings = (environmentId: EnvironmentId) => boolean;

/** Why `change` can't go to an environment, or null when it can. */
function settingBlock(
  {
    environmentId,
    serverConfig,
  }: Pick<ScopedSettingsEnvironment, "environmentId"> & {
    readonly serverConfig: { readonly managedPolicy?: ManagedPolicySummary | undefined } | null;
  },
  change: SettingChange,
  canWrite: CanWriteSettings,
  m: M,
): string | null {
  const policy = serverConfig?.managedPolicy;
  const paths = isPaths(change) ? change : patchPaths(change);
  if (policy !== undefined && paths.some((path) => isManagedSettingPath(policy, path))) {
    return m(msg`Managed by ${{ organization: policy.organization }}.`);
  }
  // The server accepts a mode above its ceiling and lowers it, so the save would look lost.
  const mode = isPaths(change) ? undefined : change.defaultRuntimeMode;
  const denial = mode === undefined ? undefined : managedRuntimeModeDenial(policy, mode, m);
  return denial ?? (canWrite(environmentId) ? null : m(msg("You don't have permission")));
}

/**
 * How a control for `change` stands: a change goes to every target that allows it, as
 * `planScopedSettingsPatch` with `canWrite` plans it.
 */
export function settingAvailability<
  T extends {
    readonly environment: Parameters<typeof settingBlock>[0] & { readonly label: string };
  },
>(
  targets: readonly T[],
  change: SettingChange,
  canWrite: CanWriteSettings,
  resolve: M = mSource,
): {
  /** Where a change goes, or every target when it goes nowhere: whose value to show. */
  readonly targets: readonly T[];
  readonly disabled: boolean;
  /** Why nothing can change, or which environments stay as they are. */
  readonly note: string | undefined;
} {
  const open = targets.filter(
    ({ environment }) => settingBlock(environment, change, canWrite, resolve) === null,
  );
  if (open.length === targets.length) {
    return { targets, disabled: targets.length === 0, note: undefined };
  }
  if (open.length === 0) {
    const block = settingBlock(targets[0]!.environment, change, canWrite, resolve);
    return { targets, disabled: true, note: block ?? undefined };
  }
  const blocked = new Map(
    targets
      .filter((target) => !open.includes(target))
      .map(({ environment }) => [environment.environmentId, environment.label]),
  );
  return {
    targets: open,
    disabled: false,
    note:
      blocked.size === 1
        ? resolve(msg`Can't change ${{ environment: [...blocked.values()][0] }}`)
        : resolve(msg`Can't change ${{ count: blocked.size }} environments`),
  };
}

interface SettingsWriteLimits {
  /** Whether this connection may change settings there. Leaves out what a policy locks, too. */
  readonly canWrite?: CanWriteSettings;
  /** Why a target can't use a setting's new value, such as a model it lacks, or null when it can. */
  readonly refuses?: (
    target: Pick<ScopedSettingsTarget, "environmentId" | "projectId">,
    change: SettingChange,
  ) => string | null;
}

/**
 * Splits `changes`, one per setting, by target. A server refuses a whole write for one locked
 * setting, so each target gets only what it allows.
 */
function splitRefusedSettings(
  scope: SettingsScope,
  environments: readonly ScopedSettingsEnvironment[],
  changes: ReadonlyMap<string, SettingChange>,
  { canWrite, refuses }: SettingsWriteLimits,
  m: M,
) {
  const { connectedEnvironments } = selectScopedSettingsEnvironments(scope, environments, null);
  const targets =
    canWrite === undefined && refuses === undefined
      ? []
      : connectedEnvironments.flatMap((environment) =>
          (scope.kind === "project" || scope.kind === "checkout"
            ? scope.members
                .filter((member) => member.environmentId === environment.environmentId)
                .map((member) => member.id)
            : [null]
          ).map((projectId) => ({ environment, projectId })),
        );
  const leftOut = targets.flatMap(({ environment, projectId }) => {
    const { environmentId, label } = environment;
    const refused = [...changes].flatMap(([key, change]) => {
      const reason =
        (canWrite === undefined ? null : settingBlock(environment, change, canWrite, m)) ??
        refuses?.({ environmentId, projectId }, change) ??
        null;
      return reason === null ? [] : [{ key, reason }];
    });
    return refused[0] === undefined
      ? []
      : [
          {
            environmentId,
            projectId,
            label,
            settings: refused.map(({ key }) => key),
            reason: refused[0].reason,
          },
        ];
  });
  const allows = (environmentId: EnvironmentId, projectId: ProjectId | null, key: string) =>
    !leftOut.some(
      (entry) =>
        entry.environmentId === environmentId &&
        entry.projectId === projectId &&
        entry.settings.includes(key),
    );
  const reaches = (environmentId: EnvironmentId, projectId: ProjectId | null) =>
    [...changes.keys()].some((key) => allows(environmentId, projectId, key));
  return {
    leftOut,
    allows,
    connectedEnvironments: connectedEnvironments.filter(({ environmentId }) =>
      reaches(environmentId, null),
    ),
    members: scope.members.filter((member) => reaches(member.environmentId, member.id)),
  };
}

export interface ScopedSettingsPlan {
  readonly clientPatch: ClientSettingsPatch;
  readonly hasClientWrite: boolean;
  readonly serverWrites: readonly ScopedServerWrite[];
  /** The settings a target didn't get, and why: a policy, this connection's access or `refuses`. */
  readonly leftOut: readonly {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId | null;
    readonly label: string;
    readonly settings: readonly string[];
    readonly reason: string;
  }[];
  readonly unavailableReason: string | null;
}

export interface ScopedServerWrite {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly serverVersion: string | undefined;
  readonly patch: ServerSettingsPatch;
  readonly previous: ServerSettings;
}

function projectOverrideWrites(
  members: readonly SettingsScopeMember[],
  environments: readonly ScopedSettingsEnvironment[],
  update: (
    current: ProjectSettingsOverrides,
    settings: ServerSettings,
    member: SettingsScopeMember,
  ) => ProjectSettingsOverrides | null,
): ScopedServerWrite[] {
  const byId = new Map(environments.map((environment) => [environment.environmentId, environment]));
  const writes = new Map<EnvironmentId, ScopedServerWrite>();
  for (const member of members) {
    const environment = byId.get(member.environmentId);
    if (!environment?.serverConfig || environment.connection.phase !== "connected") {
      continue;
    }
    const settings = environment.serverConfig.settings;
    const entry = update(settings.projectSettingsOverrides[member.id] ?? {}, settings, member);
    const existing = writes.get(member.environmentId);
    writes.set(member.environmentId, {
      environmentId: member.environmentId,
      label: environment.label,
      serverVersion: environment.serverConfig.environment?.serverVersion,
      previous: settings,
      patch: {
        projectSettingsOverrides: {
          ...existing?.patch.projectSettingsOverrides,
          [member.id]: entry,
        },
      },
    });
  }
  return [...writes.values()];
}

/** Puts an idle compaction mode in the form each destination server reads. */
function forDestination(previous: ServerSettings, patch: ServerSettingsPatch): ServerSettingsPatch {
  if (patch.idleCompaction === undefined) return patch;
  const { idleCompaction, compactIdleThreads: _legacy, ...rest } = patch;
  return { ...rest, ...idleCompactionPatch(previous, idleCompaction) };
}

/**
 * With `canWrite` or `refuses`, each target gets only the settings it allows, and `leftOut` names
 * the rest. Without them, the server refuses a write that holds a locked one.
 */
export function planScopedSettingsPatch(
  scope: SettingsScope,
  environments: readonly ScopedSettingsEnvironment[],
  patch: ScopedSettingsPatch,
  options?: SettingsWriteLimits & { readonly deviceOnly?: boolean },
  m: M = mSource,
): ScopedSettingsPlan {
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const refusesClientKeys = isProjectScope && options?.deviceOnly !== true;
  const clientKeys = Object.keys(patch).filter(
    (key) => CLIENT_KEYS.has(key) && !SERVER_KEYS.has(key),
  );
  const wholePatch = Object.fromEntries(
    Object.entries(patch).filter(([key]) => SERVER_KEYS.has(key)),
  ) as ServerSettingsPatch;
  const serverKeys = Object.keys(wholePatch);
  const { leftOut, allows, connectedEnvironments, members } = splitRefusedSettings(
    scope,
    environments,
    new Map(
      Object.entries(wholePatch).map(([key, value]) => [
        key,
        { [key]: value } as ServerSettingsPatch,
      ]),
    ),
    options ?? {},
    m,
  );
  const patchFor = (environmentId: EnvironmentId, projectId: ProjectId | null) =>
    Object.fromEntries(
      Object.entries(wholePatch).filter(([key]) => allows(environmentId, projectId, key)),
    ) as ServerSettingsPatch;
  // Client settings are stored per device, so a project has nowhere to keep an override.
  const unscopableKeys = isProjectScope
    ? [
        ...(refusesClientKeys ? clientKeys : []),
        ...serverKeys.filter((key) => !isProjectScopedSettingKey(key)),
      ]
    : [];
  const clientPatch = Object.fromEntries(
    refusesClientKeys ? [] : Object.entries(patch).filter(([key]) => clientKeys.includes(key)),
  ) as ClientSettingsPatch;
  const serverWrites: ScopedServerWrite[] =
    serverKeys.length === 0
      ? []
      : isProjectScope
        ? unscopableKeys.length > 0
          ? []
          : projectOverrideWrites(
              members,
              environments,
              (current, settings, { environmentId, id: projectId }) => {
                const serverPatch = patchFor(environmentId, projectId);
                // Override entries store whole objects; complete partial patches from each target's effective
                // value.
                const effective = resolveProjectSettings(settings, projectId).settings;
                const next: Record<string, unknown> = { ...current };
                for (const [key, value] of Object.entries<unknown>(serverPatch)) {
                  if (key === "worktreeCleanup" && serverPatch.worktreeCleanup != null) {
                    next[key] =
                      serverPatch.worktreeCleanup.mode === "custom"
                        ? {
                            mode: "custom",
                            rules: {
                              ...resolveWorktreeCleanup(settings, projectId),
                              ...serverPatch.worktreeCleanup.rules,
                            },
                          }
                        : { mode: "off" };
                    continue;
                  }
                  // Inherit sends null; remove overrides whose keys cannot store null.
                  if (
                    value === null &&
                    !isNullableProjectSettingsOverride(key as ProjectScopedServerSettingKey)
                  ) {
                    delete next[key];
                    continue;
                  }
                  const base: unknown = effective[key as keyof ServerSettings];
                  // A new model must not inherit the previous model's options.
                  if (
                    isPlainObject(value) &&
                    isPlainObject(base) &&
                    (key === "defaultModelSelection" ||
                      key === "sourceControlWriterModelSelection" ||
                      key === "reviewGuideModelSelection" ||
                      key === "textGenerationModelSelection") &&
                    (value.instanceId !== undefined || value.model !== undefined)
                  ) {
                    next[key] = { instanceId: base.instanceId, model: base.model, ...value };
                    continue;
                  }
                  next[key] =
                    isPlainObject(value) && isPlainObject(base) ? { ...base, ...value } : value;
                }
                return next as ProjectSettingsOverrides;
              },
            )
        : scope.kind === "all" || scope.kind === "environment"
          ? connectedEnvironments.flatMap((environment) => {
              const previous = environment.serverConfig?.settings;
              if (!previous) return [];
              const serverPatch = patchFor(environment.environmentId, null);
              return [
                {
                  environmentId: environment.environmentId,
                  label: environment.label,
                  serverVersion: environment.serverConfig?.environment?.serverVersion,
                  previous,
                  patch: forDestination(
                    previous,
                    previous.worktreeCleanup != null &&
                      serverPatch.storageCleanup &&
                      Object.keys(serverPatch.storageCleanup).some((key) =>
                        key.startsWith("worktree"),
                      )
                      ? {
                          ...serverPatch,
                          worktreeCleanup: {
                            mode: "custom",
                            rules: {
                              ...resolveWorktreeCleanup(previous, null),
                              ...Object.fromEntries(
                                Object.entries(serverPatch.storageCleanup).filter(([key]) =>
                                  key.startsWith("worktree"),
                                ),
                              ),
                            },
                          },
                        }
                      : serverPatch,
                  ),
                },
              ];
            })
          : [];
  const hasClientWrite = Object.keys(clientPatch).length > 0;
  const hasWrite = hasClientWrite || serverWrites.length > 0;
  const unavailableReason =
    hasWrite || Object.keys(patch).length === 0
      ? null
      : scope.kind === "unavailable"
        ? scope.message
        : unscopableKeys.length > 0
          ? m(msg("This setting is environment-wide and cannot be overridden by a project."))
          : leftOut[0] !== undefined
            ? leftOut[0].reason
            : isProjectScope
              ? m(
                  msg(
                    "Connect the selected checkouts, or update their environments, to save a project override.",
                  ),
                )
              : scope.kind === "environment"
                ? m(msg`Connect ${{ environment: scope.label }} to save this setting.`)
                : m(msg("Connect an environment to save this setting."));
  return { clientPatch, hasClientWrite, serverWrites, leftOut, unavailableReason };
}

/** The fields of an object setting a row edits: one, or several (the rest belong to other rows). */
export type SettingField = string | readonly string[];

/** A row's part of an object setting value; any other value comes back as is. */
export function pickSettingField(value: unknown, field: SettingField | undefined): unknown {
  if (field === undefined || typeof value !== "object" || value === null) return value;
  const record = value as Record<string, unknown>;
  return typeof field === "string"
    ? record[field]
    : Object.fromEntries(field.map((name) => [name, record[name]]));
}

/** A row that edits fields of an object setting resets only those fields, keeping the rest of the override. */
function clearProjectOverrideField(
  settings: ServerSettings,
  projectId: ProjectId,
  keys: readonly ProjectScopedServerSettingKey[],
  field: SettingField | undefined,
): ProjectSettingsOverrides | null {
  const current = settings.projectSettingsOverrides[projectId];
  if (field === undefined || current === undefined) {
    return clearProjectSettingsOverrides(settings, projectId, keys);
  }
  const names = typeof field === "string" ? [field] : field;
  const next: Record<string, unknown> = { ...current };
  for (const key of keys) {
    const override = next[key];
    const inherited: unknown = settings[key];
    if (
      typeof override === "object" &&
      override !== null &&
      typeof inherited === "object" &&
      inherited !== null &&
      names.every((name) => Object.hasOwn(inherited, name))
    ) {
      const kept = { ...override, ...(pickSettingField(inherited, names) as object) };
      if (!Equal.equals(kept, inherited)) {
        next[key] = kept;
        continue;
      }
    }
    delete next[key];
  }
  return Object.keys(next).length === 0 ? null : (next as ProjectSettingsOverrides);
}

export function planScopedSettingsClear(
  scope: SettingsScope,
  environments: readonly ScopedSettingsEnvironment[],
  keys: readonly ProjectScopedServerSettingKey[],
  options?: SettingsWriteLimits & { readonly field?: SettingField | undefined },
  m: M = mSource,
): ScopedSettingsPlan {
  const { leftOut, allows, members } = splitRefusedSettings(
    scope,
    environments,
    new Map(keys.map((key) => [key, [key]])),
    options ?? {},
    m,
  );
  const serverWrites =
    scope.kind === "project" || scope.kind === "checkout"
      ? projectOverrideWrites(members, environments, (_current, settings, { environmentId, id }) =>
          clearProjectOverrideField(
            settings,
            id,
            keys.filter((key) => allows(environmentId, id, key)),
            options?.field,
          ),
        )
      : [];
  return {
    clientPatch: {},
    hasClientWrite: false,
    serverWrites,
    leftOut,
    unavailableReason:
      serverWrites.length > 0
        ? null
        : (leftOut[0]?.reason ??
          m(
            msg(
              "Connect the selected checkouts, or update their environments, to reset this override.",
            ),
          )),
  };
}

export interface ProjectOverrideEntry {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

/** For a row that edits one field of an object setting, an override counts only when that field differs. */
export function overrideChangesField(
  override: unknown,
  inherited: unknown,
  field: SettingField | undefined,
): boolean {
  if (field === undefined) return true;
  return !Equal.equals(pickSettingField(override, field), pickSettingField(inherited, field));
}

export function listProjectOverrides(
  environments: readonly ScopedSettingsEnvironment[],
  keys: readonly (keyof ServerSettings)[],
  field?: SettingField,
): readonly ProjectOverrideEntry[] {
  const scoped = keys.filter(isProjectScopedSettingKey);
  if (scoped.length === 0) return [];
  return environments.flatMap((environment) => {
    const settings = environment.serverConfig?.settings;
    if (!settings) return [];
    return Object.entries(settings.projectSettingsOverrides).flatMap(([projectId, entry]) =>
      scoped.some(
        (key) =>
          Object.hasOwn(entry, key) && overrideChangesField(entry[key], settings[key], field),
      )
        ? [{ environmentId: environment.environmentId, projectId: projectId as ProjectId }]
        : [],
    );
  });
}

export function planProjectOverridesClear(
  environments: readonly ScopedSettingsEnvironment[],
  entries: readonly ProjectOverrideEntry[],
  keys: readonly ProjectScopedServerSettingKey[],
  field?: SettingField,
  m: M = mSource,
): ScopedSettingsPlan {
  const byId = new Map(environments.map((environment) => [environment.environmentId, environment]));
  const writes = new Map<EnvironmentId, ScopedServerWrite>();
  for (const { environmentId, projectId } of entries) {
    const environment = byId.get(environmentId);
    if (!environment?.serverConfig || environment.connection.phase !== "connected") continue;
    const settings = environment.serverConfig.settings;
    const existing = writes.get(environmentId);
    writes.set(environmentId, {
      environmentId,
      label: environment.label,
      serverVersion: environment.serverConfig.environment?.serverVersion,
      previous: settings,
      patch: {
        projectSettingsOverrides: {
          ...existing?.patch.projectSettingsOverrides,
          [projectId]: clearProjectOverrideField(settings, projectId, keys, field),
        },
      },
    });
  }
  const serverWrites = [...writes.values()];
  return {
    clientPatch: {},
    hasClientWrite: false,
    serverWrites,
    leftOut: [],
    unavailableReason:
      serverWrites.length > 0 ? null : m(msg("Connect the environments to reset these overrides.")),
  };
}

/** One patch per environment for a change that is not the same patch everywhere; null skips it. */
export function planEnvironmentPatches(
  environments: readonly ScopedSettingsEnvironment[],
  patchFor: (environmentId: EnvironmentId, settings: ServerSettings) => ServerSettingsPatch | null,
  m: M = mSource,
): ScopedSettingsPlan {
  const serverWrites = environments.filter(supportsSharedSettingsSync).flatMap((environment) => {
    const previous = environment.serverConfig?.settings;
    const patch = previous ? patchFor(environment.environmentId, previous) : null;
    if (!previous || patch === null) return [];
    return [
      {
        environmentId: environment.environmentId,
        label: environment.label,
        serverVersion: environment.serverConfig?.environment?.serverVersion,
        previous,
        patch,
      },
    ];
  });
  return {
    clientPatch: {},
    hasClientWrite: false,
    serverWrites,
    leftOut: [],
    unavailableReason:
      serverWrites.length > 0 ? null : m(msg("Connect an environment to save this setting.")),
  };
}

export type AutoSettleSettings = Pick<
  ServerSettings,
  "sidebarAutoSettleAfterDays" | "sidebarAutoSettleOnMerge"
>;

interface AutoSettleSyncTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null;
  readonly label: string;
  readonly settings: AutoSettleSettings | null;
}

export function clampAutoSettleDays(value: number): number {
  if (!Number.isFinite(value)) return MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS;
  return Math.min(
    MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
    Math.max(MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS, Math.round(value)),
  );
}

/**
 * Toggles one connected environment in the Settings scope. `null` means every environment.
 * Known offline environments keep their selection when they reconnect.
 */
export function toggleSettingsEnvironment(
  selected: ReadonlySet<EnvironmentId> | null,
  available: readonly { readonly environmentId: EnvironmentId }[],
  toggledId: EnvironmentId,
  known: readonly { readonly environmentId: EnvironmentId }[] = available,
): ReadonlySet<EnvironmentId> | null {
  if (!available.some((entry) => entry.environmentId === toggledId)) return selected;
  const ids = known.map((entry) => entry.environmentId);
  const next = new Set(selected ?? ids);
  if (next.has(toggledId)) next.delete(toggledId);
  else next.add(toggledId);
  return ids.every((id) => next.has(id)) ? null : next;
}

export function planAutoSettleSettingsSync(
  reference: {
    readonly environmentId: EnvironmentId;
    readonly projectId?: ProjectId | null;
    readonly settings: AutoSettleSettings;
  },
  targets: readonly AutoSettleSyncTarget[],
) {
  const patch: AutoSettleSettings = {
    sidebarAutoSettleAfterDays: reference.settings.sidebarAutoSettleAfterDays,
    sidebarAutoSettleOnMerge: reference.settings.sidebarAutoSettleOnMerge,
  };
  const mismatches = targets.filter(
    (target) =>
      (target.environmentId !== reference.environmentId ||
        target.projectId !== reference.projectId) &&
      target.settings !== null &&
      (target.settings.sidebarAutoSettleAfterDays !== patch.sidebarAutoSettleAfterDays ||
        target.settings.sidebarAutoSettleOnMerge !== patch.sidebarAutoSettleOnMerge),
  );
  return { patch, mismatches };
}
