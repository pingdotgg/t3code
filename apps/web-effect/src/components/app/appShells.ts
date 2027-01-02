import { hiddenSettingsVisible } from "@t3tools/client-runtime/hidden-settings";
import { hasWrappedYear } from "@t3tools/client-runtime/state/wrapped-notice";
import type { ProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { getThreadSortTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { movedThreadCopyKeys } from "@t3tools/client-runtime/state/threads";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind, type ServerConfig } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Component from "effect/ui/Component";

import { expectsPrimaryEnvironment } from "../../cloud/hostedApp.ts";
import { isElectron } from "../../lib/desktop.ts";
import { DEFAULT_PROJECT_GROUPING, groupProjects } from "../../lib/projectGroups.ts";
import { type ClientSettings, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  extractModelOptions,
  extractServerSummary,
  type OlderSettledCut,
  type ProjectItem,
  type ProviderModelOption,
  type ServerSummary,
  type ShellState,
  type TagFilter,
  type ThreadItem,
} from "../../model.ts";
import type { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import type { LiveShells } from "../../queries/LiveShells.ts";
import type { EnvironmentEntry } from "../../services/Environments.ts";
import { sidebarProjectOf, sidebarThreadOf } from "../sidebar/sidebarLogic.ts";
import type { AppModel } from "./appSchema.ts";
import { mergeShells } from "./appState.ts";

/** Every environment's shell as one value; see `mergeShells`. */
export interface Shells {
  readonly projects: ReadonlyArray<ProjectItem>;
  readonly threads: ReadonlyArray<ThreadItem>;
  readonly archivedThreads: ReadonlyArray<ThreadItem>;
  /** The primary shell's older settled threads, which message search reaches. */
  readonly olderSettled: OlderSettledCut | null;
  /** Every shell's older settled threads, which the Settled shelf pages in. */
  readonly olderSettledCuts: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly cut: OlderSettledCut;
  }>;
  /** `live` once the primary environment's shell has arrived. */
  readonly connectionStatus: "live" | "connecting";
  /** What the environments' tag filters hide; null while none hides tags. */
  readonly tagFilter: TagFilter | null;
}

/** The Model with the shells the `shells` query holds: what App's view and update read. */
/** The client settings App reads, from the `clientSettings` query; defaults until it loads. */
export interface AppSettings {
  readonly projectGrouping: ProjectGroupingSettings;
  /** The `sidebarProjectSortOrder` client setting, which the palette's project rows follow. */
  readonly projectSortOrder: ClientSettings["sidebarProjectSortOrder"];
  /** The `inAppNotificationsEnabled` client setting, as apps/web's coordinator reads it. */
  readonly inAppNotifications: boolean;
  /** The `notificationMode` client setting: sounds and browser notifications. */
  readonly notificationMode: ClientSettings["notificationMode"];
  /** The saved client settings loaded; until then these are defaults. */
  readonly settingsLoaded: boolean;
  /** The `notificationsOnlyWhenNeeded` client setting: finished turns stay quiet. */
  readonly notificationsOnlyWhenNeeded: boolean;
  /** The `screenReaderWindowTitle` client setting: the title leads with the thread's status. */
  readonly screenReaderWindowTitle: boolean;
  /** The Labs folder sidebar, whose New always opens the picker. */
  readonly folderSidebar: boolean;
  /** apps/web's hiddenSettingsVisible: the palette's settings search lists the hidden Labs rows. */
  readonly hiddenSettings: boolean;
  /** The Labs warning was accepted, so the palette may toggle the folder sidebar. */
  /** Labs thread pop-out windows, on in a desktop app, where the windows can open. */
  readonly threadPopoutsEnabled: boolean;
  /** Labs Broadcast mode: on until the settings load, so nothing shows before they say. */
  readonly broadcastMode: boolean;
}

const DEFAULT_SETTINGS: AppSettings = {
  projectGrouping: DEFAULT_PROJECT_GROUPING,
  projectSortOrder: DEFAULT_CLIENT_SETTINGS.sidebarProjectSortOrder,
  inAppNotifications: false,
  notificationMode: "off",
  settingsLoaded: false,
  notificationsOnlyWhenNeeded: false,
  screenReaderWindowTitle: false,
  folderSidebar: false,
  hiddenSettings: false,
  threadPopoutsEnabled: false,
  broadcastMode: true,
};

const settingsCache = new WeakMap<ClientSettings, AppSettings>();

/** App's settings from the loaded client settings, the same object while they are unchanged. */
export function settingsOf(result: AsyncResult.AsyncResult<ClientSettings, unknown>): AppSettings {
  if (!AsyncResult.isSuccess(result)) return DEFAULT_SETTINGS;
  const settings = result.value;
  const cached = settingsCache.get(settings);
  if (cached !== undefined) return cached;
  const value: AppSettings = {
    projectGrouping: {
      sidebarProjectGroupingMode: settings.sidebarProjectGroupingMode,
      sidebarProjectGroupingOverrides: settings.sidebarProjectGroupingOverrides,
    },
    projectSortOrder: settings.sidebarProjectSortOrder,
    inAppNotifications: settings.inAppNotificationsEnabled,
    notificationMode: settings.notificationMode,
    settingsLoaded: true,
    notificationsOnlyWhenNeeded: settings.notificationsOnlyWhenNeeded,
    screenReaderWindowTitle: settings.screenReaderWindowTitle,
    folderSidebar: settings.boringSidebarEnabled,
    // Captains come from the servers' configs, which stateOf adds.
    hiddenSettings: hiddenSettingsVisible({ ...settings, captainsEnabled: false }),
    threadPopoutsEnabled: isElectron && settings.threadPopoutWindowsEnabled,
    broadcastMode: settings.broadcastMode,
  };
  settingsCache.set(settings, value);
  return value;
}

/** What App reads of the servers' configs, from the `config` and `environmentConfigs` queries. */
export interface ServerConfigs {
  /** The primary's model options. */
  readonly modelOptions: ReadonlyArray<ProviderModelOption>;
  readonly serverSummary: ServerSummary | null;
  /** Each other environment's model options. */
  readonly environmentModels: ReadonlyMap<EnvironmentId, ReadonlyArray<ProviderModelOption>>;
  /** Each loaded environment's machine icon, as apps/web's resolveEnvironmentMachineKind. */
  readonly environmentMachines: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  /** The loaded environments whose server searches threads (`threadFind`), as apps/web's gate. */
  readonly findEnvironments: ReadonlySet<EnvironmentId>;
  /**
   * apps/web's useScratchProject `scratchEnvironmentId`: the primary when it has a scratch root,
   * else the only environment that has one.
   */
  readonly scratchEnvironmentId: EnvironmentId | null;
  /** Each loaded environment's scratch folder, whose project reads as "No project". */
  readonly scratchRoots: ReadonlyMap<EnvironmentId, string>;
  /** The loaded environments with a folder new projects (and clones) go in. */
  readonly newProjectEnvironments: ReadonlySet<EnvironmentId>;
  /** Each loaded environment's config, for whether its providers can start a thread. */
  readonly serverConfigs: ReadonlyMap<EnvironmentId, ServerConfig>;
}

const projected = new WeakMap<
  ServerConfig["providers"],
  {
    readonly config: ServerConfig;
    readonly models: ReadonlyArray<ProviderModelOption>;
    readonly summary: ServerSummary;
  }
>();

// Keyed on the providers, so a config push that changes neither them nor the summary's other
// fields keeps the same lists for the pages that take them.
const projectConfig = (config: ServerConfig) => {
  const cached = projected.get(config.providers);
  if (
    cached !== undefined &&
    cached.config.cwd === config.cwd &&
    cached.config.environment.environmentId === config.environment.environmentId &&
    cached.config.environment.label === config.environment.label &&
    cached.config.settings.providerModelPreferences === config.settings.providerModelPreferences
  ) {
    return cached;
  }
  const value = {
    config,
    models: extractModelOptions(config),
    summary: extractServerSummary(config),
  };
  projected.set(config.providers, value);
  return value;
};

const NO_MODELS: ReadonlyArray<ProviderModelOption> = [];

/** The servers' configs as App reads them; empty until each loads. */
export function serverConfigsOf(
  primary: AsyncResult.AsyncResult<ServerConfig, unknown>,
  others: Component.KeyedResults<typeof LiveServerConfig>,
): ServerConfigs {
  const own = AsyncResult.isSuccess(primary) ? projectConfig(primary.value) : null;
  const offering = others.flatMap((entry) =>
    AsyncResult.isSuccess(entry.result) && entry.result.value.scratchWorkspaceRoot != null
      ? [entry.args.environmentId]
      : [],
  );
  return {
    scratchEnvironmentId:
      AsyncResult.isSuccess(primary) && primary.value.scratchWorkspaceRoot != null
        ? primary.value.environment.environmentId
        : offering.length === 1
          ? (offering[0] ?? null)
          : null,
    scratchRoots: new Map(
      [primary, ...others.map((entry) => entry.result)].flatMap(
        (result): ReadonlyArray<readonly [EnvironmentId, string]> =>
          AsyncResult.isSuccess(result) && result.value.scratchWorkspaceRoot != null
            ? [[result.value.environment.environmentId, result.value.scratchWorkspaceRoot]]
            : [],
      ),
    ),
    newProjectEnvironments: new Set(
      [primary, ...others.map((entry) => entry.result)].flatMap((result) =>
        AsyncResult.isSuccess(result) && result.value.newProjectsRoot != null
          ? [result.value.environment.environmentId]
          : [],
      ),
    ),
    serverConfigs: new Map(
      [primary, ...others.map((entry) => entry.result)].flatMap(
        (result): ReadonlyArray<readonly [EnvironmentId, ServerConfig]> =>
          AsyncResult.isSuccess(result)
            ? [[result.value.environment.environmentId, result.value]]
            : [],
      ),
    ),
    modelOptions: own?.models ?? NO_MODELS,
    serverSummary: own?.summary ?? null,
    environmentMachines: new Map(
      [primary, ...others.map((entry) => entry.result)].flatMap(
        (result): ReadonlyArray<readonly [EnvironmentId, EnvironmentMachineKind]> =>
          AsyncResult.isSuccess(result)
            ? [
                [
                  result.value.environment.environmentId,
                  resolveEnvironmentMachineKind(result.value),
                ],
              ]
            : [],
      ),
    ),
    findEnvironments: new Set(
      [primary, ...others.map((entry) => entry.result)].flatMap((result) =>
        AsyncResult.isSuccess(result) && result.value.threadFind === true
          ? [result.value.environment.environmentId]
          : [],
      ),
    ),
    environmentModels: new Map(
      others.flatMap(
        (entry): ReadonlyArray<readonly [EnvironmentId, ReadonlyArray<ProviderModelOption>]> =>
          AsyncResult.isSuccess(entry.result)
            ? [[entry.args.environmentId, projectConfig(entry.result.value).models]]
            : [],
      ),
    ),
  };
}

/** Whether the app shell runs: signed in to the page's server, or with no server to sign in to. */
export const appSignedIn = (authState: AppModel["authState"]) =>
  authState === "authenticated" || authState === "hosted-static";

/** The `environmentConfigs` query's args: every environment but the primary, once signed in. */
export const otherConfigArgs = (model: Pick<AppModel, "authState" | "environments">) =>
  appSignedIn(model.authState)
    ? model.environments.flatMap((env) =>
        env.primary ? [] : [{ environmentId: env.environmentId }],
      )
    : [];

export type AppState = AppModel &
  Shells &
  AppSettings &
  ServerConfigs & {
    readonly shells: Shells;
    /** apps/web's allEnvironmentShellsBootstrapped: an empty workspace may say so. */
    readonly shellsBootstrapped: boolean;
  };

/** The `shells` query's args: one entry per environment, once signed in. */
export const shellArgs = (model: Pick<AppModel, "authState" | "environments">) =>
  appSignedIn(model.authState)
    ? model.environments.map((env) => ({ environmentId: env.environmentId }))
    : [];

// Fixed for the page's life: the desktop's local-environment switch applies on relaunch.
const EXPECTS_PRIMARY = expectsPrimaryEnvironment();

const EMPTY: Shells = {
  projects: [],
  threads: [],
  archivedThreads: [],
  olderSettled: null,
  olderSettledCuts: [],
  connectionStatus: "connecting",
  tagFilter: null,
};

interface Input {
  readonly env: EnvironmentEntry;
  readonly shell: ShellState;
}

// Projections keyed on the pushed shells, so renders that change neither reuse the same lists
// and the sidebar's lazy rows stay equal.
const merged = new WeakMap<
  ShellState,
  { inputs: ReadonlyArray<Input>; enabledKey: string; value: Shells }
>();

const sameInputs = (a: ReadonlyArray<Input>, b: ReadonlyArray<Input>) =>
  a.length === b.length &&
  a.every(
    (input, index) =>
      input.shell === b[index]?.shell &&
      input.env.environmentId === b[index]?.env.environmentId &&
      input.env.label === b[index]?.env.label &&
      input.env.primary === b[index]?.env.primary,
  );

/**
 * client-runtime's listed delegators: tasks delegated from an environment this client does not
 * have list on their own, so the Settled shelf counts and pages them. None while a tag filter is
 * on, which hides every such task.
 */
const withListedDelegated = (
  cut: OlderSettledCut,
  enabled: ReadonlySet<string>,
  filtered: boolean,
): OlderSettledCut => {
  const delegated = cut.delegatedCounts ?? [];
  const delegators = filtered
    ? []
    : [...new Set(delegated.map((entry) => entry.environmentId))]
        .filter((id) => !enabled.has(id))
        .sort();
  if (delegators.length === 0) return cut;
  const byProject = { ...cut.byProject };
  let count = cut.count;
  for (const entry of delegated) {
    if (!delegators.includes(entry.environmentId)) continue;
    count += entry.count;
    byProject[entry.project] = (byProject[entry.project] ?? 0) + entry.count;
  }
  return { ...cut, count, byProject, delegatedFrom: delegators };
};

/** Merges the `shells` query's results in the environments' order, the primary's first. */
export function shellsOf(
  results: Component.KeyedResults<typeof LiveShells>,
  environments: ReadonlyArray<EnvironmentEntry>,
): Shells {
  const inputs = environments.flatMap((env): ReadonlyArray<Input> => {
    const entry = results.find((candidate) => candidate.args.environmentId === env.environmentId);
    return entry !== undefined && AsyncResult.isSuccess(entry.result)
      ? [{ env, shell: entry.result.value }]
      : [];
  });
  const first = inputs[0];
  if (first === undefined) return EMPTY;
  const enabled = new Set(
    environments.flatMap((env) => (env.enabled === false ? [] : [env.environmentId])),
  );
  // Which environments are on decides which delegated tasks the Settled shelf counts.
  const enabledKey = [...enabled].join(",");
  const cached = merged.get(first.shell);
  if (
    cached !== undefined &&
    cached.enabledKey === enabledKey &&
    sameInputs(cached.inputs, inputs)
  ) {
    return cached.value;
  }
  const primary = inputs.find((input) => input.env.primary);
  const filtered = inputs.some((input) => input.shell.hiddenThreadIds !== undefined);
  const cutOf = (shell: ShellState) =>
    shell.olderSettled == null ? null : withListedDelegated(shell.olderSettled, enabled, filtered);
  const value: Shells = {
    ...mergeShells(
      new Map(inputs.map((input) => [input.env.environmentId, input.shell])),
      environments,
    ),
    olderSettled: primary === undefined ? null : cutOf(primary.shell),
    olderSettledCuts: inputs.flatMap(({ env, shell }) => {
      const cut = cutOf(shell);
      return cut === null ? [] : [{ environmentId: env.environmentId, cut }];
    }),
    // Without a primary, the shells this client reached are all there is to wait for.
    connectionStatus: primary !== undefined || !EXPECTS_PRIMARY ? "live" : "connecting",
  };
  merged.set(first.shell, { inputs, enabledKey, value });
  return value;
}

/**
 * apps/web's allEnvironmentShellsBootstrapped: the saved environments are known, the primary among
 * them when one is expected, and each switched-on one has its shell or has stopped trying (an
 * environment reads as available until its supervisor publishes, and the first retries still count).
 */
export function shellsBootstrapped(
  results: Component.KeyedResults<typeof LiveShells>,
  model: Pick<AppModel, "environments" | "environmentsReady">,
): boolean {
  if (!model.environmentsReady) return false;
  if (EXPECTS_PRIMARY && !model.environments.some((env) => env.primary)) return false;
  return model.environments.every(
    (env) =>
      env.enabled === false ||
      results.some(
        (entry) =>
          entry.args.environmentId === env.environmentId && AsyncResult.isSuccess(entry.result),
      ) ||
      env.phase === "offline" ||
      env.phase === "blocked" ||
      (env.phase === "backoff" && (env.attempt ?? 0) > 2),
  );
}

/** App's state for `update` and the view: the Model and the merged shells. */
export const stateOf = (
  model: AppModel,
  queries: {
    readonly shells: Component.KeyedResults<typeof LiveShells>;
    readonly clientSettings: AsyncResult.AsyncResult<ClientSettings, unknown>;
    readonly config: AsyncResult.AsyncResult<ServerConfig, unknown>;
    readonly environmentConfigs: Component.KeyedResults<typeof LiveServerConfig>;
  },
): AppState => {
  const shells = shellsOf(queries.shells, model.environments);
  const settings = settingsOf(queries.clientSettings);
  const configs = serverConfigsOf(queries.config, queries.environmentConfigs);
  // apps/web's useHiddenSettingsState: captains on for any connected environment.
  const captainsEnabled = model.environments.some(
    (env) =>
      env.phase === "connected" &&
      configs.serverConfigs.get(env.environmentId)?.settings.captainsEnabled === true,
  );
  return {
    ...model,
    ...shells,
    ...settings,
    hiddenSettings: settings.hiddenSettings || captainsEnabled,
    ...configs,
    shells,
    shellsBootstrapped: shellsBootstrapped(queries.shells, model),
  };
};

const grouped = new WeakMap<
  Shells,
  {
    readonly settings: ProjectGroupingSettings;
    readonly primaryId: EnvironmentId | null;
    readonly value: ReturnType<typeof computeGrouped>;
  }
>();

const computeGrouped = (
  shells: Shells,
  settings: ProjectGroupingSettings,
  primaryId: EnvironmentId | null,
) => {
  // apps/web's filterVisibleThreadListThreads: a moved thread is listed once, as its continuation.
  const copies = movedThreadCopyKeys(
    shells.threads.map((thread) => ({ ...thread, handoff: thread.handoff ?? null })),
  );
  const threads =
    copies.size === 0
      ? shells.threads
      : shells.threads.filter(
          (thread) =>
            !copies.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id })),
        );
  const groups = groupProjects(shells.projects, threads, settings, primaryId);
  return {
    groups,
    rows: {
      projects: groups.projects.map(sidebarProjectOf),
      threads: groups.threads.map(sidebarThreadOf),
      archivedThreads: shells.archivedThreads.map(sidebarThreadOf),
    },
  };
};

const sidebarFiltered = new WeakMap<
  Shells,
  { readonly excluded: ReadonlyArray<EnvironmentId>; readonly value: Shells }
>();

/** The shells the sidebar lists: apps/web's environment filter hides its machines' rows. */
export function sidebarShells(shells: Shells, excluded: ReadonlyArray<EnvironmentId>): Shells {
  if (excluded.length === 0) return shells;
  const cached = sidebarFiltered.get(shells);
  if (
    cached !== undefined &&
    cached.excluded.length === excluded.length &&
    cached.excluded.every((id, index) => id === excluded[index])
  ) {
    return cached.value;
  }
  const hidden = new Set(excluded);
  const shown = <A extends { readonly environmentId: EnvironmentId }>(items: ReadonlyArray<A>) =>
    items.filter((item) => !hidden.has(item.environmentId));
  const value: Shells = {
    ...shells,
    projects: shown(shells.projects),
    threads: shown(shells.threads),
    archivedThreads: shown(shells.archivedThreads),
    olderSettledCuts: shown(shells.olderSettledCuts),
  };
  sidebarFiltered.set(shells, { excluded, value });
  return value;
}

/** The sidebar's and palette's project groups and rows; a repository on two machines is one. */
export function groupedShells(
  shells: Shells,
  settings: ProjectGroupingSettings,
  primaryId: EnvironmentId | null,
) {
  const cached = grouped.get(shells);
  if (cached !== undefined && cached.settings === settings && cached.primaryId === primaryId) {
    return cached.value;
  }
  const value = computeGrouped(shells, settings, primaryId);
  grouped.set(shells, { settings, primaryId, value });
  return value;
}

/**
 * apps/web's index landing waits for the primary's own shell while it is on its way, for at most
 * PRIMARY_STARTUP_TIMEOUT_MS: discovery can fail before the primary has a connection state.
 */
export function waitsForPrimary(
  shell: Pick<
    AppState,
    "environments" | "connectionStatus" | "shellsBootstrapped" | "primaryWaitElapsed"
  >,
): boolean {
  const primary = shell.environments.find((env) => env.primary);
  const phase = primary?.phase ?? "available";
  return (
    primary !== undefined &&
    shell.primaryWaitElapsed !== true &&
    !shell.shellsBootstrapped &&
    shell.connectionStatus !== "live" &&
    (phase === "available" || phase === "connecting" || phase === "connected") &&
    expectsPrimaryEnvironment()
  );
}

/**
 * apps/web's index landing: the project with the latest thread activity on a connected machine,
 * or on the primary while it connects. A linked machine's cached shell can arrive before the
 * primary's, so the landing waits for the primary's own while it is still on its way.
 */
export function mostRecentProject(
  shell: Pick<
    AppState,
    "projects" | "environments" | "connectionStatus" | "shellsBootstrapped" | "primaryWaitElapsed"
  > & {
    readonly threads: ReadonlyArray<
      Pick<
        ThreadItem,
        | "environmentId"
        | "projectId"
        | "createdAt"
        | "updatedAt"
        | "latestUserMessageAt"
        | "latestUserAuthoredMessageAt"
      >
    >;
  },
): ProjectItem | null {
  const primary = shell.environments.find((env) => env.primary);
  const phase = primary?.phase ?? "available";
  const starting = phase === "available" || phase === "connecting";
  if (waitsForPrimary(shell)) return null;
  const connected = new Set(
    shell.environments.flatMap((env) => (env.phase === "connected" ? [env.environmentId] : [])),
  );
  const latestByProject = new Map<string, number>();
  for (const thread of shell.threads) {
    const key = `${thread.environmentId}\0${thread.projectId}`;
    const at = getThreadSortTimestamp(
      {
        createdAt: thread.createdAt ?? thread.updatedAt,
        updatedAt: thread.updatedAt,
        latestUserMessageAt: thread.latestUserMessageAt ?? null,
        ...(thread.latestUserAuthoredMessageAt === undefined
          ? {}
          : { latestUserAuthoredMessageAt: thread.latestUserAuthoredMessageAt }),
      },
      "updated_at",
    );
    latestByProject.set(key, Math.max(latestByProject.get(key) ?? Number.NEGATIVE_INFINITY, at));
  }
  const at = (project: ProjectItem) =>
    latestByProject.get(`${project.environmentId}\0${project.id}`) ?? Number.NEGATIVE_INFINITY;
  const recent = shell.projects
    .filter((project) => project.archived !== true)
    .toSorted((left, right) => at(right) - at(left) || left.title.localeCompare(right.title));
  // With every machine offline, the recency order stands.
  return (
    recent.find(
      (project) =>
        connected.has(project.environmentId) ||
        (starting && project.environmentId === primary?.environmentId),
    ) ??
    recent[0] ??
    null
  );
}

const wrappedYears = new WeakMap<Shells, boolean>();

/**
 * apps/web's has-wrapped-year: any thread of every enabled machine, listed in the sidebar or not,
 * or older settled ones, is from Wrapped's year.
 */
export function wrappedYearOf(shells: Shells): boolean {
  const cached = wrappedYears.get(shells);
  if (cached !== undefined) return cached;
  const value = hasWrappedYear(
    shells.threads.flatMap((thread) =>
      thread.createdAt === undefined ? [] : [{ createdAt: thread.createdAt }],
    ),
    shells.olderSettledCuts.map(({ cut }) => cut.count),
  );
  wrappedYears.set(shells, value);
  return value;
}
