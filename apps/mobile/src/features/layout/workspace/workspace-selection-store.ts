import type { NavigationState } from "@react-navigation/native";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Linking from "expo-linking";
import { AppState, Dimensions, Platform } from "react-native";

import { environmentCatalog } from "../../../connection/catalog";
import {
  activeAppWindowId,
  isAppWindowClosed,
  openAppWindowCount,
  subscribeAppWindows,
  type AppWindowId,
} from "../../../lib/appWindows";
import { deriveLayout } from "../../../lib/layout";
import type { NativeLayoutMetrics } from "../../../lib/reserved-regions";
import {
  NATIVE_METRICS_TIMEOUT_MS,
  nativeWorkspaceColumnsSupportedFor,
} from "../../../native/NativeWorkspaceColumns";
import {
  currentNativeLayoutMetrics,
  firstNativeLayoutMetrics,
} from "../../../native/native-layout-metrics";
import { loadPreferences, savePreferencesPatch } from "../../../persistence/imperative";
import { rootStackState, type RootStackNavigation } from "../../../lib/root-stack-reset";
import { workspaceRoutesOf } from "../workspace-overlay-routes";
import type { WorkspaceSelections } from "../../../persistence/mobile-preferences";
import { appAtomRegistry } from "../../../state/atom-registry";
import { environmentPresentations } from "../../../state/presentation";
import { environmentShell } from "../../../state/shell";
import { environmentThreadShells, startOpeningEnvironmentThread } from "../../../state/threads";
import {
  rememberedSettingsPage,
  rememberedThreadReopens,
  threadHasPageOpened,
  workspaceSelectionsIn,
  type WorkspaceSelectionCheck,
} from "./workspace-tab-navigation";

// Only iOS columns reopen a remembered page; Android always opens a tab on its list.
const REMEMBERS = Platform.OS === "ios";

// Read synchronously when a tab opens, so it lives in memory and is saved when the app leaves
// the foreground rather than on every chat switch. Each window owns its in-session selections;
// `persistedSelections` seeds new windows and is written when the app leaves the foreground.
let persistedSelections: WorkspaceSelections = {};
let saved = persistedSelections;
let hydration: Promise<void> | null = null;
const windowSelections = new Map<AppWindowId, WorkspaceSelections>();
// The chat a tab switch or a cold start reopened by itself in each window, until the user opens something.
const reopenedByWindow = new Map<
  AppWindowId | null,
  { readonly thread: WorkspaceSelections["threads"]; readonly count: number }
>();
let reopenings = 0;

subscribeAppWindows(() => {
  for (const windowId of windowSelections.keys()) {
    if (isAppWindowClosed(windowId)) windowSelections.delete(windowId);
  }
  for (const windowId of reopenedByWindow.keys()) {
    if (windowId !== null && isAppWindowClosed(windowId)) reopenedByWindow.delete(windowId);
  }
});

function save() {
  const writing = persistedSelections;
  if (saved === writing) return;
  // Marked saved only once written, so a failed write is retried on the next background.
  void savePreferencesPatch({ workspaceSelections: writing })
    .then(() => {
      saved = writing;
    })
    .catch(() => undefined);
}

// Route keys only name routes of the session that wrote them; a saved one would make a tab rebuild
// its page under a stale key, which UIKit animates as a pop and a push.
function withoutRouteKeys(saved: WorkspaceSelections | undefined): WorkspaceSelections {
  const omitKey = <Selection extends { readonly key?: string }>({ key: _, ...rest }: Selection) =>
    rest;
  const {
    threads,
    pullRequests,
    issues,
    settingsKey: _,
    threadsDraft: _draft,
    ...rest
  } = saved ?? {};
  return {
    ...rest,
    ...(threads ? { threads: omitKey(threads) } : {}),
    ...(pullRequests ? { pullRequests: omitKey(pullRequests) } : {}),
    ...(issues ? { issues: omitKey(issues) } : {}),
  };
}

/** Loads the saved selections once; pages visited before it resolves win over saved ones. */
export function hydrateWorkspaceSelections() {
  if (!REMEMBERS) return Promise.resolve();
  hydration ??= loadPreferences()
    .then((preferences) => {
      const loaded = withoutRouteKeys(preferences.workspaceSelections);
      persistedSelections = { ...loaded, ...persistedSelections };
      for (const [windowId, current] of windowSelections) {
        windowSelections.set(windowId, { ...loaded, ...current });
      }
      saved = persistedSelections;
      AppState.addEventListener("change", (status) => {
        if (status !== "active") save();
      });
    })
    .catch(() => undefined);
  return hydration;
}

export function currentWorkspaceSelections(
  windowId: AppWindowId | null = activeAppWindowId(),
): WorkspaceSelections {
  if (windowId === null) return persistedSelections;
  return windowSelections.get(windowId) ?? withoutRouteKeys(persistedSelections);
}

/**
 * The navigation container's `onReady` and `onStateChange`: remembers the page each tab is
 * showing in `windowId`. The initial state, such as a cold start's reopened chat, reaches only `onReady`.
 */
export function recordWorkspaceSelections(
  state: NavigationState | undefined,
  windowId: AppWindowId | null = activeAppWindowId(),
) {
  if (!REMEMBERS || !state) return;
  const routes = state.routes.slice(0, state.index + 1);
  const previous = currentWorkspaceSelections(windowId);
  const next = workspaceSelectionsIn(routes, previous);
  if (windowId !== null) windowSelections.set(windowId, next);
  if (next !== previous) {
    persistedSelections = { ...persistedSelections, ...withoutRouteKeys(next) };
  }
  // Opening another chat, or anything from the reopened one, makes what is on screen the user's.
  const reopened = reopenedByWindow.get(windowId)?.thread;
  if (reopened && (!sameThread(reopened, next.threads) || threadHasPageOpened(routes, reopened))) {
    reopenedByWindow.delete(windowId);
  }
}

function sameThread(
  left: { readonly environmentId: string; readonly threadId: string },
  right: { readonly environmentId: string; readonly threadId: string } | undefined,
) {
  return left.environmentId === right?.environmentId && left.threadId === right.threadId;
}

/** Marks the chat a tab switch reopened by itself in `windowId`; see `threadReopenedByTab`. */
export function markWorkspaceThreadReopened(
  thread: WorkspaceSelections["threads"],
  windowId: AppWindowId | null = activeAppWindowId(),
) {
  if (!thread) {
    reopenedByWindow.delete(windowId);
    return;
  }
  reopenings += 1;
  reopenedByWindow.set(windowId, { thread, count: reopenings });
}

/**
 * The number of the reopening that put this chat on screen, or null when somebody opened it.
 * Nobody asked for a reopened chat, so its screen closes it when it turns out archived or
 * deleted, where a chat somebody opened shows what it has. iOS keeps a screen mounted across tab
 * switches, so what the screen learned counts for one reopening only.
 */
export function workspaceThreadReopening(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  windowId: AppWindowId | null = activeAppWindowId(),
) {
  const entry = reopenedByWindow.get(windowId);
  return entry?.thread !== undefined && sameThread(entry.thread, { environmentId, threadId })
    ? entry.count
    : null;
}

function environmentRemoved(environmentId: string) {
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  return (
    catalog.isReady &&
    !appAtomRegistry
      .get(environmentPresentations.presentationsAtom)
      .has(environmentId as EnvironmentId)
  );
}

/** Reads what `rememberedThreadReopens` decides from: the shell rows and the removals it applied. */
export const workspaceSelectionCheck: WorkspaceSelectionCheck = {
  thread: (selection) => {
    if (environmentRemoved(selection.environmentId)) return false;
    const environmentId = selection.environmentId as EnvironmentId;
    const threadId = selection.threadId as ThreadId;
    return rememberedThreadReopens({
      listed: appAtomRegistry
        .get(environmentThreadShells.environmentThreadIndexAtom(environmentId))
        .has(threadId),
      removed: appAtomRegistry
        .get(environmentShell.stateValueAtom(environmentId))
        .removedAt.has(threadId),
    });
  },
  pullRequest: (selection) => !environmentRemoved(selection.environmentId),
  issue: (selection) => !environmentRemoved(selection.environmentId),
};

/** Stops reopening a chat its own screen found archived or deleted. */
export function forgetWorkspaceThread(environmentId: EnvironmentId, threadId: ThreadId) {
  const dropThread = (current: WorkspaceSelections) => {
    const { threads, ...rest } = current;
    return threads && sameThread(threads, { environmentId, threadId }) ? rest : current;
  };
  persistedSelections = dropThread(persistedSelections);
  for (const [windowId, current] of windowSelections) {
    const next = dropThread(current);
    if (next !== current) windowSelections.set(windowId, next);
  }
  for (const [windowId, entry] of reopenedByWindow) {
    if (entry.thread && sameThread(entry.thread, { environmentId, threadId })) {
      reopenedByWindow.delete(windowId);
    }
  }
}

/** Whether the window lays the workspace out in columns, by the rule the layout itself uses. */
export function workspaceHasColumns(
  metrics: NativeLayoutMetrics | null = currentNativeLayoutMetrics(),
  options?: { readonly allowSharedFallback?: boolean },
) {
  if (metrics === null && options?.allowSharedFallback === false) return false;
  const { width, height } = metrics ?? Dimensions.get("window");
  return deriveLayout({
    width,
    height,
    nativeMetrics: metrics,
    nativeWorkspace: nativeWorkspaceColumnsSupportedFor(metrics),
  }).usesSplitView;
}

/** The Settings page a bare `settings` link opens beside the list when `windowId` has columns. */
export function settingsLinkPage(windowId: AppWindowId | null = activeAppWindowId()) {
  if (!REMEMBERS) return undefined;
  const metrics = currentNativeLayoutMetrics(windowId);
  if (!workspaceHasColumns(metrics, { allowSharedFallback: openAppWindowCount() <= 1 })) {
    return undefined;
  }
  return rememberedSettingsPage(currentWorkspaceSelections(windowId));
}

/**
 * Where a cold start without a link opens. A window that starts with columns reopens the last
 * chat beside the list instead of an empty detail column; a compact window opens on the list.
 * It waits for the first layout metrics as long as the workspace itself does.
 */
export async function launchWorkspaceURL(windowId: AppWindowId): Promise<string | null> {
  if (!REMEMBERS) return null;
  const metrics = firstNativeLayoutMetrics(windowId, NATIVE_METRICS_TIMEOUT_MS);
  await hydrateWorkspaceSelections();
  const thread = currentWorkspaceSelections(windowId).threads;
  // Read the chat's cached copy while the layout metrics are still on their way.
  if (thread) {
    startOpeningEnvironmentThread(
      thread.environmentId as EnvironmentId,
      thread.threadId as ThreadId,
    );
  }
  // Re-read the opening window's latest metrics after hydration: it may have resized while loading.
  const awaitedMetrics = await metrics;
  const windowMetrics = currentNativeLayoutMetrics(windowId) ?? awaitedMetrics;
  if (
    !thread ||
    !workspaceHasColumns(windowMetrics, { allowSharedFallback: openAppWindowCount() <= 1 }) ||
    !workspaceSelectionCheck.thread(thread)
  ) {
    return null;
  }
  markWorkspaceThreadReopened(thread, windowId);
  // createURL runs encodeURI over its path, which would encode each segment a second time.
  return `${Linking.createURL("/")}threads/${encodeURIComponent(thread.environmentId)}/${encodeURIComponent(thread.threadId)}`;
}

/** Whether the workspace shows its first detail page, directly above its list. */
export function firstWorkspaceDetailOpen(navigation: RootStackNavigation) {
  const state = rootStackState(navigation);
  if (!state) return false;
  const { workspace, overlays } = workspaceRoutesOf(state.routes.slice(0, state.index + 1));
  const list = (name: string | undefined) => name === "Home" || name === "Settings";
  return overlays.length === 0 && !list(workspace.at(-1)?.name) && list(workspace.at(-2)?.name);
}
