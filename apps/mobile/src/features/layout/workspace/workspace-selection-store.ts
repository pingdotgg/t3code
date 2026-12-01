import type { NavigationState } from "@react-navigation/native";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Linking from "expo-linking";
import { AppState, Dimensions, Platform } from "react-native";

import { environmentCatalog } from "../../../connection/catalog";
import { shouldHandleAppLink } from "../../../lib/appLinking";
import { deriveLayout } from "../../../lib/layout";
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
import {
  environmentThreadShells,
  startOpeningEnvironmentThread,
  threadEnvironment,
} from "../../../state/threads";
import {
  rememberedSettingsPage,
  workspaceSelectionsIn,
  type WorkspaceSelectionCheck,
} from "./workspace-tab-navigation";

// Read synchronously when a tab opens, so it lives in memory and is saved when the app leaves
// the foreground rather than on every chat switch. Android also writes immediately, where a
// background process kill can otherwise beat an async write.
let selections: WorkspaceSelections = {};
let saved = selections;
let hydration: Promise<void> | null = null;
let hydrated = false;

function save() {
  // Before hydration resolves, selections do not include the saved pages yet; writing then
  // would erase them from disk.
  if (!hydrated) return;
  const writing = selections;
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
  hydration ??= loadPreferences()
    .then((preferences) => {
      const stored = withoutRouteKeys(preferences.workspaceSelections);
      const visited = selections;
      selections = { ...stored, ...visited };
      // Only what is on disk counts as saved; pages visited before hydration still need a write.
      saved = Object.keys(visited).length === 0 ? selections : stored;
      hydrated = true;
      AppState.addEventListener("change", (status) => {
        if (status !== "active") save();
      });
      if (Platform.OS === "android") save();
    })
    .catch(() => undefined);
  return hydration;
}

export function currentWorkspaceSelections() {
  return selections;
}

function hasOpenSavedThread(routes: NavigationState["routes"]): boolean {
  const { workspace } = workspaceRoutesOf(routes);
  const top = workspace.at(-1);
  if (top?.name !== "Thread") return false;
  const params = top.params as Record<string, unknown> | undefined;
  return typeof params?.environmentId === "string" && typeof params?.threadId === "string";
}

/**
 * The navigation container's `onReady` and `onStateChange`: remembers the page each tab is
 * showing and whether a saved thread was open when leaving the app. The initial state, such as
 * a cold start's reopened chat, reaches only `onReady`.
 */
export function recordWorkspaceSelections(state: NavigationState | undefined) {
  if (!state) return;
  const activeRoutes = state.routes.slice(0, state.index + 1);
  const nextSelections = workspaceSelectionsIn(activeRoutes, selections);
  const threadOpen = hasOpenSavedThread(activeRoutes);
  const next =
    nextSelections.threadOpen === threadOpen ? nextSelections : { ...nextSelections, threadOpen };
  if (next === selections) return;
  selections = next;
  if (Platform.OS === "android") save();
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

/**
 * A remembered chat is gone once its environment was removed, or once that environment's
 * snapshot has loaded without it. Before it loads there is nothing to contradict it.
 */
export const workspaceSelectionCheck: WorkspaceSelectionCheck = {
  thread: (selection) => {
    if (environmentRemoved(selection.environmentId)) return false;
    const environmentId = selection.environmentId as EnvironmentId;
    if (!appAtomRegistry.get(threadEnvironment.snapshotAtom(environmentId))) return true;
    return appAtomRegistry
      .get(environmentThreadShells.environmentThreadIndexAtom(environmentId))
      .has(selection.threadId as ThreadId);
  },
  pullRequest: (selection) => !environmentRemoved(selection.environmentId),
  issue: (selection) => !environmentRemoved(selection.environmentId),
};

/** Whether the window lays the workspace out in columns, by the rule the layout itself uses. */
export function workspaceHasColumns() {
  const metrics = currentNativeLayoutMetrics();
  const { width, height } = metrics ?? Dimensions.get("window");
  return deriveLayout({
    width,
    height,
    nativeMetrics: metrics,
    nativeWorkspace: nativeWorkspaceColumnsSupportedFor(metrics),
  }).usesSplitView;
}

/** The Settings page a bare `settings` link opens beside the list when there are columns. */
export function settingsLinkPage() {
  return workspaceHasColumns() ? rememberedSettingsPage(selections) : undefined;
}

export function shouldReopenWorkspaceThread(input: {
  readonly platform: string;
  readonly hasColumns: boolean;
  readonly threadOpen: boolean | undefined;
}): boolean {
  return input.threadOpen === true || (input.platform === "ios" && input.hasColumns);
}

/**
 * Where a cold start without a navigable link opens. Restores a thread that was open when the
 * app was backgrounded or killed (compact Android and iOS included), and on iOS split-view
 * columns reopens the last chat beside the list instead of an empty detail column. The launch
 * URL the OS hands back, such as the Expo dev client's, is used only when it is app navigation.
 */
export async function launchWorkspaceURL(cloudConfigured: boolean): Promise<string | null> {
  const initialUrl = await Linking.getInitialURL();
  if (initialUrl !== null && shouldHandleAppLink(initialUrl, cloudConfigured)) return initialUrl;

  const metrics =
    Platform.OS === "ios" ? firstNativeLayoutMetrics(NATIVE_METRICS_TIMEOUT_MS) : null;
  await hydrateWorkspaceSelections();
  const thread = selections.threads;
  // Read the chat's cached copy while the layout metrics are still on their way.
  if (thread && (selections.threadOpen === true || Platform.OS === "ios")) {
    startOpeningEnvironmentThread(
      thread.environmentId as EnvironmentId,
      thread.threadId as ThreadId,
    );
  }
  if (metrics !== null) await metrics;
  if (
    !thread ||
    !shouldReopenWorkspaceThread({
      platform: Platform.OS,
      hasColumns: workspaceHasColumns(),
      threadOpen: selections.threadOpen,
    }) ||
    !workspaceSelectionCheck.thread(thread)
  ) {
    return null;
  }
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
