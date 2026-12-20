import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  ClientSettingsSchema,
  type ClientSettingsPatch,
  type EnvironmentId,
  globalIdleCompaction,
  idleCompactionPatch,
  isNullableProjectSettingsOverride,
  isProviderCheckoutInvestigationCapable,
  resolveReportedProviderEnabled,
  readsIdleCompactionModes,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectId,
  type ProjectScopedServerSettingKey,
  type ProjectSettingsOverrides,
  type ServerProvider,
  ServerSettings,
  type T3ProjectFile,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import {
  clearProjectSettingsOverrides,
  resolveProjectSettings,
  resolveWorktreeCleanup,
  type ProjectSettingSource,
} from "@t3tools/shared/projectSettings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Equal from "effect/Equal";
import * as Cause from "effect/Cause";
import { Atom } from "effect/reactivity";
import { type M, mSource, getMessages, msg } from "gt-react";

import { matchingScopedModel, type ScopedModelTarget } from "../../providerInstances";
import { resolveVersionMismatch } from "../../versionSkew";
import type { ResolvedSettingsScope } from "./settingsScope";

export type ScopedSettingsPatch = ServerSettingsPatch & ClientSettingsPatch;

interface ScopedSettingsEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: {
    readonly settings: ServerSettings;
    readonly environment?: { readonly serverVersion: string };
  } | null;
}

const SERVER_KEYS = new Set<string>(Object.keys(ServerSettings.fields));
const CLIENT_KEYS = new Set<string>(Object.keys(ClientSettingsSchema.fields));
const PROJECT_SCOPED_KEYS = new Set<string>(PROJECT_SCOPED_SERVER_SETTING_KEYS);
const MODEL_KEYS = [
  "defaultModelSelection",
  "fallbackModelSelection",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "speechPostProcessingModelSelection",
] as const satisfies readonly (keyof ServerSettings)[];
export type ScopedModelKey = (typeof MODEL_KEYS)[number];

export function isProjectScopedSettingKey(key: string): key is ProjectScopedServerSettingKey {
  return PROJECT_SCOPED_KEYS.has(key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isConnectedWithConfig(
  environment: Pick<ScopedSettingsEnvironment, "connection" | "serverConfig">,
) {
  return environment.connection.phase === "connected" && environment.serverConfig !== null;
}

export function isConfigPending(
  environment: Pick<ScopedSettingsEnvironment, "connection" | "serverConfig">,
) {
  return (
    environment.connection.phase === "connecting" ||
    (environment.connection.phase === "connected" && environment.serverConfig === null)
  );
}

/**
 * A server save shown before its environment pushes the new settings back. It applies while in
 * flight, and after success only until that environment's settings change from `settledOver`.
 */
export interface PendingScopedWrite {
  readonly save: object;
  readonly environmentId: EnvironmentId;
  readonly patch: ServerSettingsPatch;
  /** Until the save is sent, its patch is planned again over the saves queued before it. */
  readonly plan?:
    | ((environments: readonly ScopedSettingsEnvironment[]) => ScopedSettingsPlan)
    | undefined;
  readonly settledOver?: ServerSettings;
}

export const pendingScopedWritesAtom = Atom.make<readonly PendingScopedWrite[]>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-settings:pending-scoped-writes"),
);

const pendingWriteApplies = (write: PendingScopedWrite, settings: ServerSettings | undefined) =>
  settings !== undefined && (write.settledOver === undefined || write.settledOver === settings);

/** Settles one environment's write: a failure or an already-pushed result drops it. */
export function settlePendingScopedWrites(
  writes: readonly PendingScopedWrite[],
  target: Pick<PendingScopedWrite, "save" | "environmentId">,
  readSettings: (environmentId: EnvironmentId) => ServerSettings | undefined,
  saved?: ServerSettings,
): readonly PendingScopedWrite[] {
  return writes.flatMap((write) => {
    const current = readSettings(write.environmentId);
    if (write.save !== target.save || write.environmentId !== target.environmentId) {
      return pendingWriteApplies(write, current) ? [write] : [];
    }
    if (saved === undefined || current === undefined || Equal.equals(current, saved)) return [];
    return [{ ...write, settledOver: current }];
  });
}

export function applyPendingScopedWrites<T extends ScopedSettingsEnvironment>(
  environments: readonly T[],
  writes: readonly PendingScopedWrite[],
): readonly T[] {
  if (writes.length === 0) return environments;
  return environments.map((environment) => {
    const config = environment.serverConfig;
    if (config === null) return environment;
    const settings = writes.reduce((current, write) => {
      if (
        write.environmentId !== environment.environmentId ||
        !pendingWriteApplies(write, config.settings)
      ) {
        return current;
      }
      const replanned = write.plan?.([
        { ...environment, serverConfig: { ...config, settings: current } },
      ]);
      if (replanned?.unavailableReason) return current;
      const patch = replanned?.serverWrites.find(
        (next) => next.environmentId === write.environmentId,
      )?.patch;
      return applyServerSettingsPatch(current, patch ?? write.patch);
    }, config.settings);
    if (settings === config.settings) return environment;
    // Legacy servers read `compactIdleThreads`, so project the mode back onto it.
    const { idleCompaction: _mode, ...legacy } = settings;
    const projected =
      config.settings.idleCompaction === undefined
        ? { ...legacy, ...idleCompactionPatch(config.settings, globalIdleCompaction(settings)) }
        : settings;
    return { ...environment, serverConfig: { ...config, settings: projected } };
  });
}

/** The representative supplies display values, never the set of write targets. */
export function selectScopedSettingsEnvironments<T extends ScopedSettingsEnvironment>(
  scope: ResolvedSettingsScope,
  available: readonly T[],
  primaryEnvironmentId: EnvironmentId | null,
) {
  const selectedIds = new Set(scope.environmentIds);
  const environments = available.filter((environment) =>
    selectedIds.has(environment.environmentId),
  );
  const connectedEnvironments = environments.filter(isConnectedWithConfig);
  const environment =
    connectedEnvironments.find((candidate) => candidate.environmentId === primaryEnvironmentId) ??
    connectedEnvironments[0] ??
    null;
  const configPending = connectedEnvironments.length === 0 && environments.some(isConfigPending);
  return { environments, connectedEnvironments, environment, configPending };
}

export interface ScopedSettingsTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly projectId: ProjectId | null;
  readonly settings: ServerSettings;
  readonly sources: Readonly<Record<ProjectScopedServerSettingKey, ProjectSettingSource>>;
}

export function resolveScopedSettingsTargets(
  scope: ResolvedSettingsScope,
  connectedEnvironments: readonly ScopedSettingsEnvironment[],
  // A member absent here has no file tier yet; null is a missing or invalid file.
  projectFiles?: ReadonlyMap<string, T3ProjectFile | null>,
): readonly ScopedSettingsTarget[] {
  const byId = new Map(
    connectedEnvironments.map((environment) => [environment.environmentId, environment]),
  );
  if (scope.kind === "project" || scope.kind === "checkout") {
    return scope.members.flatMap((member) => {
      const environment = byId.get(member.environmentId);
      if (!environment?.serverConfig) return [];
      const projectFile = projectFiles?.get(member.physicalProjectKey);
      const resolved =
        projectFile === undefined
          ? resolveProjectSettings(environment.serverConfig.settings, member.id)
          : resolveProjectSettings(environment.serverConfig.settings, member.id, null, projectFile);
      return [
        {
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

export function scopedSettingsTargetMember(
  scope: ResolvedSettingsScope,
  target: Pick<ScopedSettingsTarget, "environmentId" | "projectId">,
) {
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

interface ScopedServerWrite {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly serverVersion: string | undefined;
  readonly patch: ServerSettingsPatch;
  readonly previous: ServerSettings;
}

function projectOverrideWrites(
  scope: Extract<ResolvedSettingsScope, { kind: "project" | "checkout" }>,
  environments: readonly ScopedSettingsEnvironment[],
  update: (
    current: ProjectSettingsOverrides,
    settings: ServerSettings,
    member: ResolvedSettingsScope["members"][number],
  ) => ProjectSettingsOverrides | null,
): ScopedServerWrite[] {
  const byId = new Map(environments.map((environment) => [environment.environmentId, environment]));
  const writes = new Map<EnvironmentId, ScopedServerWrite>();
  for (const member of scope.members) {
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

export function planScopedSettingsPatch(
  scope: ResolvedSettingsScope,
  environments: readonly ScopedSettingsEnvironment[],
  patch: ScopedSettingsPatch,
  options?: {
    readonly deviceOnly?: boolean;
    readonly resetTextGenerationModel?: boolean;
    readonly modelSource?: ScopedModelTarget & {
      readonly providersFor: (id: EnvironmentId) => readonly ServerProvider[] | undefined;
    };
  },
  m: M = mSource,
) {
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const refusesClientKeys = isProjectScope && options?.deviceOnly !== true;
  const clientKeys = Object.keys(patch).filter(
    (key) => CLIENT_KEYS.has(key) && !SERVER_KEYS.has(key),
  );
  const sharedPatch = Object.fromEntries(
    Object.entries(patch).filter(([key]) => SERVER_KEYS.has(key)),
  ) as ServerSettingsPatch;
  const serverKeys = Object.keys(sharedPatch);
  const { connectedEnvironments } = selectScopedSettingsEnvironments(scope, environments, null);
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
  // Resolve before planning any writes. A missing or ambiguous account must not leave a partial save.
  // Checkouts on the same server can enable different instances.
  const patches = new Map<string, ServerSettingsPatch>();
  const source = options?.modelSource;
  if (source && unscopableKeys.length === 0) {
    for (const key of MODEL_KEYS) {
      const selection = sharedPatch[key];
      if (!selection?.instanceId) continue;
      // Reset restores each server's stock selection, even across different accounts.
      if (key === "textGenerationModelSelection" && options?.resetTextGenerationModel) continue;
      const needsTextGeneration =
        key !== "defaultModelSelection" && key !== "fallbackModelSelection";
      for (const { environmentId, label, projectId, settings } of resolveScopedSettingsTargets(
        scope,
        connectedEnvironments,
      )) {
        // Like the picker's availability check, providers that have not loaded yet do not refuse the save.
        const providers = source.providersFor(environmentId);
        if (!providers) continue;
        const local = matchingScopedModel(
          { instanceId: selection.instanceId, model: selection.model ?? "" },
          source,
          { providers, settings, projectId },
          needsTextGeneration,
        );
        if (local === "generator") continue;
        if (
          !local ||
          !resolveReportedProviderEnabled(settings, projectId, local) ||
          (needsTextGeneration &&
            (local.supportsTextGeneration === false ||
              local.models.some(
                (model) => model.slug === selection.model && model.supportsTextGeneration === false,
              ))) ||
          (key === "reviewGuideModelSelection" && !isProviderCheckoutInvestigationCapable(local))
        ) {
          return {
            clientPatch: {},
            hasClientWrite: false,
            serverWrites: [],
            unavailableReason: m(
              msg`This model is unavailable on ${{ environment: label }}. Select that environment to choose its model separately.`,
            ),
          };
        }
        if (local.instanceId !== selection.instanceId) {
          const target =
            projectId === null ? environmentId : scopedProjectKey({ environmentId, projectId });
          patches.set(target, {
            ...(patches.get(target) ?? sharedPatch),
            [key]: { ...selection, instanceId: local.instanceId },
          });
        }
      }
    }
  }
  const serverWrites: ScopedServerWrite[] =
    serverKeys.length === 0
      ? []
      : isProjectScope
        ? unscopableKeys.length > 0
          ? []
          : projectOverrideWrites(scope, environments, (current, settings, member) => {
              const projectId = member.id;
              const serverPatch =
                patches.get(scopedProjectKey({ environmentId: member.environmentId, projectId })) ??
                sharedPatch;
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
            })
        : scope.kind === "all" || scope.kind === "environment"
          ? connectedEnvironments.flatMap((environment) => {
              const previous = environment.serverConfig?.settings;
              if (!previous) return [];
              const serverPatch = patches.get(environment.environmentId) ?? sharedPatch;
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
          : isProjectScope
            ? m(
                msg(
                  "Connect the selected checkouts, or update their environments, to save a project override.",
                ),
              )
            : scope.kind === "environment"
              ? m(msg`Connect ${{ environment: scope.label }} to save this setting.`)
              : m(msg("Connect an environment to save this setting."));
  return { clientPatch, hasClientWrite, serverWrites, unavailableReason };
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
  scope: ResolvedSettingsScope,
  environments: readonly ScopedSettingsEnvironment[],
  keys: readonly ProjectScopedServerSettingKey[],
  field?: SettingField,
  m: M = mSource,
) {
  const serverWrites =
    scope.kind === "project" || scope.kind === "checkout"
      ? projectOverrideWrites(scope, environments, (_current, settings, member) =>
          clearProjectOverrideField(settings, member.id, keys, field),
        )
      : [];
  return {
    clientPatch: {} as ClientSettingsPatch,
    hasClientWrite: false,
    serverWrites,
    unavailableReason:
      serverWrites.length > 0
        ? null
        : m(
            msg(
              "Connect the selected checkouts, or update their environments, to reset this override.",
            ),
          ),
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
) {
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
    clientPatch: {} as ClientSettingsPatch,
    hasClientWrite: false,
    serverWrites,
    unavailableReason:
      serverWrites.length > 0 ? null : m(msg("Connect the environments to reset these overrides.")),
  };
}

function writeWasDropped(value: unknown, before: unknown, saved: unknown): boolean {
  if (value === null) return before != null && Equal.equals(saved, before);
  if (isPlainObject(value) && !Array.isArray(before) && !Array.isArray(saved)) {
    const field = (source: unknown, key: string) =>
      isPlainObject(source) ? source[key] : undefined;
    return Object.entries(value).some(([key, next]) =>
      writeWasDropped(next, field(before, key), field(saved, key)),
    );
  }
  const unchanged =
    typeof value === "string" && typeof before === "string"
      ? value.trim() === before
      : Equal.equals(value, before);
  return !unchanged && Equal.equals(saved, before);
}

/** Older servers silently drop unknown keys; report them so rows cannot stay mixed forever. */
function droppedSettingKeys(write: ScopedServerWrite, saved: ServerSettings | undefined) {
  if (saved === undefined) return [];
  return Object.entries(write.patch).flatMap(([key, value]) => {
    if (key === "backgroundActivity" && write.patch.backgroundActivity !== undefined) {
      // Servers normalize this object, so compare effective values rather than the raw patch.
      const before = resolveServerBackgroundActivitySettings(write.previous);
      const expected = resolveServerBackgroundActivitySettings(
        applyServerSettingsPatch(write.previous, {
          backgroundActivity: write.patch.backgroundActivity,
        }),
      );
      const after = resolveServerBackgroundActivitySettings(saved);
      const fields = Object.keys(before) as Array<keyof typeof before>;
      return fields.some(
        (field) =>
          !Equal.equals(expected[field], before[field]) &&
          Equal.equals(after[field], before[field]),
      )
        ? [key]
        : [];
    }
    return writeWasDropped(
      value,
      write.previous[key as keyof ServerSettings],
      saved[key as keyof ServerSettings],
    )
      ? [key]
      : [];
  });
}

type ScopedSettingsPlan = ReturnType<typeof planScopedSettingsPatch>;

type ScopedSettingsPersistServer = (input: {
  environmentId: EnvironmentId;
  input: { patch: ServerSettingsPatch };
}) => Promise<{
  readonly _tag: "Success" | "Failure";
  readonly cause?: Cause.Cause<unknown>;
  readonly value?: ServerSettings;
}>;

export async function persistScopedSettingsPatch(
  plan: ScopedSettingsPlan,
  persistServer: ScopedSettingsPersistServer,
  persistClient: (patch: ClientSettingsPatch) => void,
) {
  return persistScopedSettingsPlan(
    plan,
    async (write) => ({
      write,
      result: await persistServer({
        environmentId: write.environmentId,
        input: { patch: write.patch },
      }),
    }),
    persistClient,
  );
}

const OWN_ECHO_LIMIT = 8;

/**
 * Project overrides are whole entries built from this client's copy of the settings, and that
 * copy hears about a save only when the server pushes it back. So saves to one environment run
 * one at a time, each planned as it starts from the newest settings this client holds: the
 * previous save's response, unless an independently changed copy has arrived.
 */
export function createScopedSettingsWriter(
  readSettings: (environmentId: EnvironmentId) => ServerSettings | null,
) {
  const queues = new Map<EnvironmentId, Promise<unknown>>();
  const responses = new Map<
    EnvironmentId,
    {
      readonly settings: ServerSettings;
      readonly copy: ServerSettings;
      readonly saved: readonly ServerSettings[];
    }
  >();
  return (
    environments: readonly ScopedSettingsEnvironment[],
    plan: (environments: readonly ScopedSettingsEnvironment[]) => ScopedSettingsPlan,
    persistServer: ScopedSettingsPersistServer,
    persistClient: (patch: ClientSettingsPatch) => void,
    onRejected?: (environmentId: EnvironmentId) => void,
  ) =>
    persistScopedSettingsPlan(
      plan(environments),
      (planned) => {
        const { environmentId } = planned;
        const save = (queues.get(environmentId) ?? Promise.resolve()).then(async () => {
          const copy = readSettings(environmentId);
          const response = responses.get(environmentId);
          // A copy equal to one of our earlier responses is a delayed echo, older than the latest.
          // Echoes arrive in order, so a seen echo and the responses before it cannot arrive again.
          const sinceEcho = (saved: readonly ServerSettings[], settings: ServerSettings) => {
            const index = saved.findIndex((entry) => Equal.equals(entry, settings));
            return index === -1 ? null : saved.slice(index + 1);
          };
          const echoed =
            copy === null || !response || response.copy === copy
              ? null
              : sinceEcho(response.saved, copy);
          const continues =
            copy !== null && response !== undefined && (response.copy === copy || echoed !== null);
          const settings = continues ? response.settings : copy;
          const replanned =
            settings === null ? null : plan(withSettings(environments, environmentId, settings));
          if (replanned?.unavailableReason) throw new Error(replanned.unavailableReason);
          const write =
            replanned?.serverWrites.find((next) => next.environmentId === environmentId) ?? planned;
          const result = await persistServer({ environmentId, input: { patch: write.patch } });
          const savedCopy = readSettings(environmentId);
          if (result._tag === "Success" && result.value !== undefined && savedCopy !== null) {
            // A changed copy may be a newer remote push or the delayed echo of our previous save.
            const history = [...(continues ? (echoed ?? response.saved) : []), result.value];
            const savedEcho = savedCopy === copy ? history : sinceEcho(history, savedCopy);
            if (savedEcho !== null || Equal.equals(savedCopy, settings)) {
              responses.set(environmentId, {
                settings: result.value,
                copy: savedCopy,
                saved: (savedEcho ?? history).slice(-OWN_ECHO_LIMIT),
              });
            } else {
              responses.delete(environmentId);
            }
          }
          return { write, result };
        });
        queues.set(
          environmentId,
          save.catch(() => onRejected?.(environmentId)),
        );
        return save;
      },
      persistClient,
    );
}

function withSettings(
  environments: readonly ScopedSettingsEnvironment[],
  environmentId: EnvironmentId,
  settings: ServerSettings,
) {
  return environments.map((environment) =>
    environment.environmentId === environmentId && environment.serverConfig
      ? { ...environment, serverConfig: { ...environment.serverConfig, settings } }
      : environment,
  );
}

async function persistScopedSettingsPlan(
  plan: ScopedSettingsPlan,
  persistWrite: (write: ScopedServerWrite) => Promise<{
    readonly write: ScopedServerWrite;
    readonly result: Awaited<ReturnType<ScopedSettingsPersistServer>>;
  }>,
  persistClient: (patch: ClientSettingsPatch) => void,
) {
  if (plan.hasClientWrite) persistClient(plan.clientPatch);
  const results = await Promise.allSettled(plan.serverWrites.map(persistWrite));
  const m = await getMessages();
  // A queued write is replanned before it is sent, so judge the write that was sent.
  const writes = results.map((result, index) =>
    result.status === "fulfilled" ? result.value.write : plan.serverWrites[index]!,
  );
  const saved = (index: number) => {
    const result = results[index];
    return (
      result?.status === "fulfilled" &&
      result.value.result._tag === "Success" &&
      droppedSettingKeys(writes[index]!, result.value.result.value).length === 0
    );
  };
  const failedEnvironments = writes.flatMap((environment, index) => {
    if (saved(index)) return [];
    const result = results[index];
    if (result?.status === "fulfilled" && result.value.result._tag === "Success") {
      return [
        {
          ...environment,
          // A newer server drops keys it retired, so only an older one is fixed by updating it.
          message:
            environment.serverVersion !== undefined &&
            resolveVersionMismatch(environment.serverVersion) === null
              ? m(
                  msg(
                    "This setting no longer exists in the T3 Code version this environment runs.",
                  ),
                )
              : m(msg("This environment does not support this setting. Update T3 Code on it.")),
        },
      ];
    }
    const error: unknown =
      result?.status === "rejected"
        ? result.reason
        : result?.status === "fulfilled" && result.value.result.cause
          ? Cause.squash(result.value.result.cause)
          : undefined;
    return [
      {
        ...environment,
        message:
          error instanceof Error
            ? (errorDisplayMessage(error, m) ?? error.message)
            : m(msg("The save failed. Try reconnecting and saving again.")),
      },
    ];
  });
  const savedEnvironments = writes.filter((_, index) => saved(index));
  return {
    failedEnvironments,
    savedEnvironments,
    savedEnvironmentCount: savedEnvironments.length,
  };
}
