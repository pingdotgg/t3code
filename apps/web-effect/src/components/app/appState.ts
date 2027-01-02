import { THREAD_SNAPSHOT_IDLE_TTL_MS } from "@t3tools/client-runtime/state/thread-retention";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";

import {
  ProjectItem,
  sameThreadRef,
  ShellState,
  type TagFilter,
  ThreadItem,
  threadRefOf,
} from "../../model.ts";
import { AppRoute, threadRoute } from "../../routes.ts";
import type { EnvironmentEntry } from "../../services/Environments.ts";
import { projectRefKey } from "../../services/SourceControlApi.ts";
import type { ExpectedHost } from "../pullRequest/pullRequestList.ts";
import type { AppModel } from "./appSchema.ts";
import type { AppState } from "./appShells.ts";

/**
 * The popped-out thread whose window draws the command palette, as apps/web's DialogWindow: the
 * picker that opened for it there, while its window lasts. Null draws it in the main window.
 */
export const palettePopoutOf = (
  model: Pick<AppModel, "commandPalettePopout" | "threadPopouts">,
): ScopedThreadRef | null => {
  const thread = model.commandPalettePopout;
  return thread !== null && model.threadPopouts.some((item) => sameThreadRef(item.thread, thread))
    ? thread
    : null;
};

/** The palette is open in a pop-out's window, not the main one. */
export const paletteOpenInPopout = (
  model: Pick<
    AppModel,
    "commandPalettePopout" | "threadPopouts" | "commandPaletteMode" | "commandPaletteOpen"
  >,
): boolean =>
  model.commandPaletteOpen &&
  (model.commandPaletteMode === "move-thread" || model.commandPaletteMode === "workspace-folder") &&
  palettePopoutOf(model) !== null;

/** "Continue without project" draws in its thread's pop-out window, where it was asked. */
export const workspaceDialogInPopout = (
  model: Pick<
    AppModel,
    "threadWorkspaceDialog" | "threadWorkspaceDialogInPopout" | "threadPopouts"
  >,
): boolean => {
  const thread = model.threadWorkspaceDialog;
  return (
    thread !== null &&
    model.threadWorkspaceDialogInPopout &&
    model.threadPopouts.some((item) => sameThreadRef(item.thread, thread))
  );
};

/** "Continue elsewhere" is open in its thread's pop-out window. */
export const handoffDialogInPopout = (
  model: Pick<AppModel, "threadHandoffDialog" | "threadHandoffDialogInPopout" | "threadPopouts">,
): boolean => {
  const thread = model.threadHandoffDialog;
  return (
    thread !== null &&
    model.threadHandoffDialogInPopout === true &&
    model.threadPopouts.some((item) => sameThreadRef(item.thread, thread))
  );
};

/** The page origin's environment, once the registry has reported it. */
export const primaryEnvironmentOf = (
  model: Pick<AppModel, "environments">,
): Option.Option<EnvironmentId> =>
  Option.map(
    Option.fromUndefinedOr(model.environments.find((env) => env.primary)),
    (env) => env.environmentId,
  );

/**
 * The machine whose config stands for the app (its keymap, models and server summary): the
 * primary, or on a client with none this computer's own service while it is connected (a desktop
 * with Local off), else the first connected one, as apps/web's shortcut keybindings.
 */
export const homeEnvironmentOf = (
  model: Pick<AppModel, "environments">,
): Option.Option<EnvironmentId> =>
  Option.orElse(primaryEnvironmentOf(model), () => {
    const connected = model.environments.filter((env) => env.phase === "connected");
    return Option.map(
      Option.fromUndefinedOr(connected.find((env) => env.host === true) ?? connected[0]),
      (env) => env.environmentId,
    );
  });

/**
 * Thread views stay mounted off-screen after the user leaves them, so switching back paints at
 * once instead of building the view again. Each goes once it has been hidden as long as
 * client-runtime keeps a left thread's snapshot (apps/web's retention), and at most this many stay.
 */
export const KEPT_THREAD_VIEWS = 20;

/** How long a hidden thread view stays mounted: as long as its thread's snapshot is kept. */
export const KEPT_THREAD_VIEW_IDLE_MS = THREAD_SNAPSHOT_IDLE_TTL_MS;

/** The open thread; the primary's older `/threads/:id` route waits for the primary to be known. */
export const activeThreadOf = (
  model: Pick<AppModel, "environments" | "route">,
  route: AppRoute = model.route,
): ScopedThreadRef | null => {
  if (route._tag === "EnvironmentThread") return route.params;
  if (route._tag !== "Thread") return null;
  const threadId = route.params.threadId;
  return Option.match(primaryEnvironmentOf(model), {
    onNone: () => null,
    onSome: (environmentId) => ({ environmentId, threadId }),
  });
};

/** The last open thread that still exists, else the newest one: where "home" leads. */
export const homeRoute = (model: AppState): AppRoute => {
  const last = model.lastActiveThread;
  const target =
    last !== null && model.threads.some((t) => sameThreadRef(threadRefOf(t), last))
      ? last
      : model.threads[0] === undefined
        ? null
        : threadRefOf(model.threads[0]);
  return target === null ? AppRoute.Home() : threadRoute(target);
};

export const isActive = (model: AppModel, thread: ScopedThreadRef) =>
  sameThreadRef(activeThreadOf(model), thread);

/** The direct route of a linked thread whose environment this client is connected to. */
export const linkedRedirect = (
  model: Pick<AppModel, "environments">,
  route: AppRoute,
): AppRoute | null => {
  if (route._tag !== "LinkedThread") return null;
  const own = model.environments.find(
    (env) => env.environmentId === route.params.linkedEnvironmentId && env.phase === "connected",
  );
  if (own === undefined) return null;
  return threadRoute({ environmentId: own.environmentId, threadId: route.params.linkedThreadId });
};

/**
 * apps/web ThreadRouteView's hiddenByTagFilter and offShellBlocked for the thread `ref`: a hidden
 * thread, or one off the shells that is not the child of a loaded, visible parent, is never
 * mounted (`blocked`); the route leaves once that is known (`leave`).
 */
export function tagFilterRoute(
  model: Pick<
    AppState,
    | "tagFilter"
    | "threads"
    | "archivedThreads"
    | "projects"
    | "unlistedThread"
    | "shellsBootstrapped"
  >,
  ref: ScopedThreadRef,
): "open" | "blocked" | "leave" {
  const filter = model.tagFilter;
  if (filter === null) return "open";
  if (filter.hidden.has(threadKey(ref))) return "leave";
  const { item, unlisted } = threadContextOf(model, ref);
  if (item !== null) return "open";
  const parent = unlisted?.visibilityParent ?? null;
  if (parent !== null && filter.live.has(parent) && !filter.hidden.has(parent)) return "open";
  // Cached detail can predate a tag or an archive, so the route waits for the shells.
  return unlisted?.status === "ready" && model.shellsBootstrapped ? "leave" : "blocked";
}

/**
 * Every environment's shell in one list, the primary's first; the others carry their label.
 * Rows already name their environment, so equal ids on two machines stay apart.
 */
export function mergeShells(
  shells: ReadonlyMap<EnvironmentId, ShellState>,
  environments: ReadonlyArray<EnvironmentEntry>,
) {
  const ordered = environments.flatMap((env) => {
    const shell = shells.get(env.environmentId);
    return shell === undefined ? [] : [{ env, shell }];
  });
  const filter = tagFilterOf(ordered.map(({ env, shell }) => [env.environmentId, shell]));
  const shown = (threads: ReadonlyArray<ThreadItem>) =>
    filter === null ? threads : threads.filter((thread) => tagFilterShows(filter, thread));
  const label = <A extends ProjectItem | ThreadItem>(
    items: ReadonlyArray<A>,
    env: EnvironmentEntry,
  ) => (env.primary ? items : items.map((item) => ({ ...item, environmentLabel: env.label })));
  const parentMoved = parentMovedOf(ordered.map(({ shell }) => shell));
  return {
    projects: ordered.flatMap(({ env, shell }) => label(shell.projects, env)),
    threads: ordered.flatMap(({ env, shell }) => label(parentMoved(shown(shell.threads)), env)),
    archivedThreads: ordered.flatMap(({ env, shell }) =>
      label(parentMoved(shown(shell.archivedThreads ?? [])), env),
    ),
    tagFilter: filter,
  };
}

/**
 * client-runtime's delegatingParent across the shells: a delegated task whose parent departed,
 * or that a continuation names as its source, is marked `parentMoved`. A side chat's departed
 * parent leaves it too; the shells don't carry a subagent's parent, so that chain ends there.
 */
function parentMovedOf(shells: ReadonlyArray<ShellState>) {
  const byKey = new Map<string, ThreadItem>();
  const continued = new Set<string>();
  for (const shell of shells) {
    for (const thread of [...shell.threads, ...(shell.unlistedThreads ?? [])]) {
      byKey.set(threadKey(threadRefOf(thread)), thread);
      if (thread.movedFrom !== undefined) continued.add(threadKey(thread.movedFrom));
    }
    for (const thread of shell.archivedThreads ?? []) {
      byKey.set(threadKey(threadRefOf(thread)), thread);
    }
  }
  const leftByMove = (environmentId: EnvironmentId, threadId: ThreadId) => {
    const visited = new Set<ThreadId>();
    let current: ThreadId | undefined = threadId;
    while (current !== undefined && !visited.has(current)) {
      visited.add(current);
      const key = threadKey({ environmentId, threadId: current });
      if (continued.has(key)) return true;
      const thread = byKey.get(key);
      if (thread === undefined) return false;
      if (thread.handoff?.state === "departed") return true;
      current = thread.sideChatParentId;
    }
    return false;
  };
  return (threads: ReadonlyArray<ThreadItem>) =>
    threads.map((thread) =>
      thread.delegatedFromEnvironmentId !== undefined &&
      thread.delegatedFromThreadId !== undefined &&
      leftByMove(thread.delegatedFromEnvironmentId, thread.delegatedFromThreadId)
        ? { ...thread, parentMoved: true }
        : thread,
    );
}

/** Whether a listed row from one environment's shell stays listed across every shell. */
export const tagFilterShows = (filter: TagFilter, thread: ThreadItem) =>
  thread.delegatedFromThreadId === undefined || !filter.hidden.has(threadKey(threadRefOf(thread)));

/**
 * The environments' tag filters across their shells; null while none hides tags. Each shell
 * hides its own threads; a task delegated from another environment follows its parent there,
 * and stays hidden while that parent is not loaded, as client-runtime's hiddenThreadKeys.
 */
export function tagFilterOf(
  shells: ReadonlyArray<readonly [EnvironmentId, ShellState]>,
): TagFilter | null {
  if (!shells.some(([, shell]) => shell.hiddenThreadIds !== undefined)) return null;
  const hidden = new Set<string>();
  const live = new Set<string>();
  for (const [environmentId, shell] of shells) {
    for (const threadId of shell.hiddenThreadIds ?? []) {
      hidden.add(threadKey({ environmentId, threadId }));
    }
    for (const thread of [...shell.threads, ...(shell.unlistedThreads ?? [])]) {
      live.add(threadKey({ environmentId, threadId: thread.id }));
    }
  }
  for (const [environmentId, shell] of shells) {
    for (const thread of [...shell.threads, ...(shell.archivedThreads ?? [])]) {
      const parentEnvironment = thread.delegatedFromEnvironmentId;
      const parentThread = thread.delegatedFromThreadId;
      if (
        parentEnvironment === undefined ||
        parentThread === undefined ||
        parentEnvironment === environmentId
      ) {
        continue;
      }
      const parent = threadKey({ environmentId: parentEnvironment, threadId: parentThread });
      if (hidden.has(parent) || !live.has(parent)) {
        hidden.add(threadKey({ environmentId, threadId: thread.id }));
      }
    }
  }
  return { hidden, live };
}

/** ConnectionBanner's wording for a supervisor phase; null while live or first connecting. */
/** apps/web's right-panel store key for the open thread. */
export const rightPanelKey = (model: AppModel): string | null => {
  const ref = activeThreadOf(model);
  return ref === null ? null : scopedThreadKey(ref);
};

/** apps/web's persisted right-panel and terminal UI stores, as JSON records. */
export interface PanelStores {
  readonly rightPanel: Readonly<Record<string, unknown>>;
  readonly terminal: Readonly<Record<string, unknown>>;
}

const RIGHT_PANEL_STORE_VERSION = 16;
const TERMINAL_STORE_VERSION = 4;

/** An empty store apps/web reads as nothing saved yet. */
export const emptyStore = (store: keyof PanelStores): Readonly<Record<string, unknown>> =>
  store === "rightPanel"
    ? {
        state: { byThreadKey: {}, threadPanelVisibilityByThreadKey: {} },
        version: RIGHT_PANEL_STORE_VERSION,
      }
    : { state: { terminalUiStateByThreadKey: {} }, version: TERMINAL_STORE_VERSION };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const fieldOf = (value: unknown, name: string): unknown =>
  isRecord(value) && Object.hasOwn(value, name) ? value[name] : undefined;
const recordOf = (value: unknown): Readonly<Record<string, unknown>> =>
  isRecord(value) ? value : {};

/** Every thread key whose right panel is open, as apps/web's store saves it. */
export const openRightPanelKeys = (store: Readonly<Record<string, unknown>>): Array<string> =>
  Object.entries(recordOf(fieldOf(store.state, "byThreadKey"))).flatMap(([key, panel]) =>
    fieldOf(panel, "isOpen") === true ? [key] : [],
  );

/** Whether `threadKey`'s right panel is open, as apps/web's store saves it. */
export const rightPanelOpenIn = (stores: PanelStores, threadKey: string): boolean =>
  fieldOf(fieldOf(fieldOf(stores.rightPanel.state, "byThreadKey"), threadKey), "isOpen") === true;

/** Whether `threadKey`'s terminal drawer is open, as apps/web's store saves it. */
export const terminalOpenIn = (stores: PanelStores, threadKey: string): boolean =>
  fieldOf(
    fieldOf(fieldOf(stores.terminal.state, "terminalUiStateByThreadKey"), threadKey),
    "terminalOpen",
  ) === true;

/** Whether `threadKey`'s right panel was ever opened: it then stays mounted, collapsed, while closed. */
export const rightPanelOpenedIn = (stores: PanelStores, threadKey: string): boolean =>
  fieldOf(fieldOf(fieldOf(stores.rightPanel.state, "byThreadKey"), threadKey), "isOpen") !==
  undefined;

/**
 * Whether `threadKey`'s drawer was ever opened (the store keeps its entry once it was): its
 * drawer then stays mounted while closed, as apps/web's persistent drawer, so shells live on.
 */
export const terminalOpenedIn = (stores: PanelStores, threadKey: string): boolean =>
  fieldOf(
    fieldOf(fieldOf(stores.terminal.state, "terminalUiStateByThreadKey"), threadKey),
    "terminalOpen",
  ) !== undefined;

/** The right-panel store with `threadKey`'s panel open or closed and every other field kept. */
export function withRightPanelOpen(
  store: Readonly<Record<string, unknown>>,
  threadKey: string,
  open: boolean,
): Readonly<Record<string, unknown>> {
  const state = recordOf(store.state);
  const byThreadKey = recordOf(state.byThreadKey);
  return {
    ...store,
    state: {
      threadPanelVisibilityByThreadKey: {},
      ...state,
      byThreadKey: {
        ...byThreadKey,
        [threadKey]: { ...recordOf(byThreadKey[threadKey]), isOpen: open },
      },
    },
    version: store.version ?? RIGHT_PANEL_STORE_VERSION,
  };
}

/** Whether `threadKey`'s right panel is maximized, as apps/web's store saves it. */
export const rightPanelMaximizedIn = (
  store: Readonly<Record<string, unknown>>,
  threadKey: string,
): boolean =>
  fieldOf(fieldOf(fieldOf(store.state, "byThreadKey"), threadKey), "maximized") === true;

/** apps/web's setMaximized: `maximized: true` on the thread's panel, or no field at all. */
export function withRightPanelMaximized(
  store: Readonly<Record<string, unknown>>,
  threadKey: string,
  maximized: boolean,
): Readonly<Record<string, unknown>> {
  const state = recordOf(store.state);
  const byThreadKey = recordOf(state.byThreadKey);
  const { maximized: _previous, ...rest } = recordOf(byThreadKey[threadKey]);
  return {
    ...store,
    state: {
      threadPanelVisibilityByThreadKey: {},
      ...state,
      byThreadKey: {
        ...byThreadKey,
        [threadKey]: maximized ? { ...rest, maximized: true } : rest,
      },
    },
    version: store.version ?? RIGHT_PANEL_STORE_VERSION,
  };
}

/** The terminal UI store with `threadKey`'s drawer open or closed and every other field kept. */
export function withTerminalOpen(
  store: Readonly<Record<string, unknown>>,
  threadKey: string,
  open: boolean,
): Readonly<Record<string, unknown>> {
  const state = recordOf(store.state);
  const byThreadKey = recordOf(state.terminalUiStateByThreadKey);
  return {
    ...store,
    state: {
      ...state,
      terminalUiStateByThreadKey: {
        ...byThreadKey,
        [threadKey]: { ...recordOf(byThreadKey[threadKey]), terminalOpen: open },
      },
    },
    version: store.version ?? TERMINAL_STORE_VERSION,
  };
}

/** Whether the open thread's right panel is open. */
export const rightPanelOpen = (model: AppModel, stores: PanelStores): boolean => {
  const key = rightPanelKey(model);
  return key !== null && rightPanelOpenIn(stores, key);
};

/** apps/web's expectedHosts: each project's change-request host, once per host. */
export function expectedPullRequestHosts(
  projects: ReadonlyArray<ProjectItem>,
): ReadonlyArray<ExpectedHost> {
  const byHost = new Map<string, { host: string; kind: string; projectKeys: Array<string> }>();
  for (const project of projects) {
    const identity = project.repositoryIdentity;
    const kind = identity?.provider;
    if (identity == null || kind === undefined) continue;
    const host = sourceControlClients.changeRequestHost(identity, kind);
    const entry = byHost.get(host) ?? { host, kind, projectKeys: [] };
    entry.projectKeys.push(projectRefKey(project.environmentId, project.id));
    byHost.set(host, entry);
  }
  return [...byHost.values()];
}

/** Whether the open thread's terminal drawer is open. */
export const terminalOpenOf = (model: AppModel, stores: PanelStores): boolean => {
  const key = rightPanelKey(model);
  return key !== null && terminalOpenIn(stores, key);
};

/**
 * A thread's row, project and title: from the shells when they list it, else from its own load,
 * so a paged-out thread never borrows another project's name and checkout.
 */
export function threadContextOf(
  model: Pick<AppState, "threads" | "archivedThreads" | "projects" | "unlistedThread">,
  ref: ScopedThreadRef,
) {
  const item =
    model.threads.find((t) => sameThreadRef(threadRefOf(t), ref)) ??
    model.archivedThreads.find((t) => sameThreadRef(threadRefOf(t), ref)) ??
    null;
  const unlisted =
    model.unlistedThread !== null &&
    model.unlistedThread.environmentId === ref.environmentId &&
    model.unlistedThread.threadId === ref.threadId
      ? model.unlistedThread
      : null;
  const projectId = item?.projectId ?? unlisted?.projectId ?? null;
  const project =
    projectId === null
      ? null
      : (model.projects.find((p) => p.environmentId === ref.environmentId && p.id === projectId) ??
        null);
  return { item, unlisted, project, title: item?.title ?? unlisted?.title ?? null };
}
