import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";

import { ProjectItem, sameThreadRef, ShellState, ThreadItem, threadRefOf } from "../../model.ts";
import { AppRoute, threadRoute } from "../../routes.ts";
import type { EnvironmentEntry } from "../../services/Environments.ts";
import type { AppModel } from "./appSchema.ts";
import type { ThreadNotification, ThreadNotificationKind } from "./ThreadNotifications.ts";

/** The page origin's environment, once the registry has reported it. */
export const primaryEnvironmentOf = (
  model: Pick<AppModel, "environments">,
): Option.Option<EnvironmentId> =>
  Option.map(
    Option.fromUndefinedOr(model.environments.find((env) => env.primary)),
    (env) => env.environmentId,
  );

/** How many thread views stay mounted off-screen after the user leaves them. */
export const KEPT_THREAD_VIEWS = 5;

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
export const homeRoute = (model: AppModel): AppRoute => {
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
  const label = <A extends ProjectItem | ThreadItem>(
    items: ReadonlyArray<A>,
    env: EnvironmentEntry,
  ) => (env.primary ? items : items.map((item) => ({ ...item, environmentLabel: env.label })));
  return {
    projects: ordered.flatMap(({ env, shell }) => label(shell.projects, env)),
    threads: ordered.flatMap(({ env, shell }) => label(shell.threads, env)),
    archivedThreads: ordered.flatMap(({ env, shell }) => label(shell.archivedThreads ?? [], env)),
  };
}

/** ConnectionBanner's wording for a supervisor phase; null while live or first connecting. */
/** apps/web's right-panel store key for the open thread. */
export const rightPanelKey = (model: AppModel): string | null => {
  const ref = activeThreadOf(model);
  return ref === null ? null : scopedThreadKey(ref);
};

export const rightPanelOpen = (model: AppModel): boolean => {
  const key = rightPanelKey(model);
  return key !== null && model.rightPanelOpenByThread[key] === true;
};

const notificationKindOf = (
  thread: ThreadItem,
  prev: ThreadItem,
): ThreadNotificationKind | null => {
  if (thread.hasPendingApproval && !prev.hasPendingApproval) {
    return thread.pendingRequestKind === "user_input" ? "input" : "approval";
  }
  // A run that newly completed, as apps/web's coordinator hears it; marking unread is no news.
  const completed =
    thread.latestRunCompletedAt != null &&
    thread.latestRunCompletedAt !== prev.latestRunCompletedAt &&
    thread.status !== "interrupted" &&
    thread.status !== "cancelled" &&
    !thread.hasPendingApproval;
  return completed ? "completion" : null;
};

/** The first thread, other than the open one, that newly finished or started waiting on the user. */
export function notificationOf(
  threads: ReadonlyArray<ThreadItem>,
  prevByKey: ReadonlyMap<string, ThreadItem>,
  activeThread: ScopedThreadRef | null,
  current: ThreadNotification | null,
): ThreadNotification | null {
  if (prevByKey.size === 0) return current;
  for (const thread of threads) {
    const ref = threadRefOf(thread);
    if (sameThreadRef(ref, activeThread)) continue;
    const prev = prevByKey.get(threadKey(ref));
    if (prev === undefined) continue;
    const kind = notificationKindOf(thread, prev);
    if (kind !== null) {
      return { seq: (current?.seq ?? 0) + 1, thread: ref, title: thread.title, kind };
    }
  }
  return current;
}

/** apps/web's expectedHosts: each project's change-request host, once per host. */
export function expectedPullRequestHosts(
  projects: ReadonlyArray<ProjectItem>,
): ReadonlyArray<{ readonly host: string; readonly kind: string }> {
  const byHost = new Map<string, { readonly host: string; readonly kind: string }>();
  for (const project of projects) {
    const identity = project.repositoryIdentity;
    const kind = identity?.provider;
    if (identity == null || kind === undefined) continue;
    const host = sourceControlClients.changeRequestHost(identity, kind);
    if (!byHost.has(host)) byHost.set(host, { host, kind });
  }
  return [...byHost.values()];
}

/** Whether the open thread's terminal drawer is open. */
export const terminalOpenOf = (model: AppModel): boolean => {
  const key = rightPanelKey(model);
  return key !== null && model.terminalOpenByThread[key] === true;
};

/**
 * A thread's row, project and title: from the shells when they list it, else from its own load,
 * so a paged-out thread never borrows another project's name and checkout.
 */
export function threadContextOf(
  model: Pick<AppModel, "threads" | "archivedThreads" | "projects" | "unlistedThread">,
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

/** Below md the sidebar overlays the page, so it starts closed and closes once a thread opens. */
export const narrowViewport = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(max-width: 767px)").matches;
