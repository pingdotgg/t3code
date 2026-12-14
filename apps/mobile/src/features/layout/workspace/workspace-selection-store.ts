import type { NavigationState } from "@react-navigation/native";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Linking from "expo-linking";
import { AppState, Dimensions, Platform } from "react-native";

import { environmentCatalog } from "../../../connection/catalog";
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
import type { ThreadWorkGroupScrollPosition } from "../../threads/thread-feed-scroll-position";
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
// the foreground rather than on every chat switch.
let selections: WorkspaceSelections = {};
let saved = selections;
let lastThread: WorkspaceSelections["threads"];
let savedLastThread: WorkspaceSelections["threads"];
let hydrated = false;
let hydration: Promise<void> | null = null;
let appStateSubscribed = false;
// The chat a tab switch or a cold start reopened by itself, until the user opens something.
let reopened: WorkspaceSelections["threads"];
let reopenings = 0;

function save() {
  if (REMEMBERS) {
    const writing = selections;
    if (saved === writing) return;
    // Marked saved only once written, so a failed write is retried on the next background.
    void savePreferencesPatch({ workspaceSelections: writing })
      .then(() => {
        saved = writing;
      })
      .catch(() => undefined);
    return;
  }
  const writing = lastThread;
  if (savedLastThread === writing) return;
  void savePreferencesPatch({
    workspaceSelections:
      writing === undefined
        ? {}
        : { threads: { environmentId: writing.environmentId, threadId: writing.threadId } },
  })
    .then(() => {
      savedLastThread = writing;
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
      if (REMEMBERS) {
        selections = { ...stored, ...selections };
        saved = selections;
      } else {
        lastThread ??= stored.threads;
        savedLastThread = stored.threads;
      }
      if (!appStateSubscribed) {
        appStateSubscribed = true;
        AppState.addEventListener("change", (status) => {
          if (status !== "active") save();
        });
      }
    })
    .catch(() => undefined)
    .then(() => {
      hydrated = true;
    });
  return hydration;
}

export function isWorkspaceSelectionsHydrated(): boolean {
  return hydrated;
}

export function lastOpenedWorkspaceThread(): {
  readonly environmentId: string;
  readonly threadId: string;
} | null {
  const thread = REMEMBERS ? selections.threads : lastThread;
  return thread ? { environmentId: thread.environmentId, threadId: thread.threadId } : null;
}

export function currentWorkspaceSelections() {
  return selections;
}

/**
 * The navigation container's `onReady` and `onStateChange`: remembers the page each tab is
 * showing. The initial state, such as a cold start's reopened chat, reaches only `onReady`.
 */
export function recordWorkspaceSelections(state: NavigationState | undefined) {
  if (!state) return;
  const routes = state.routes.slice(0, state.index + 1);
  if (!REMEMBERS) {
    const updated = workspaceSelectionsIn(routes, lastThread ? { threads: lastThread } : {});
    if (updated.threads && !sameThread(updated.threads, lastThread)) {
      lastThread = {
        environmentId: updated.threads.environmentId,
        threadId: updated.threads.threadId,
      };
    }
    return;
  }
  selections = workspaceSelectionsIn(routes, selections);
  // Opening another chat, or anything from the reopened one, makes what is on screen the user's.
  if (
    reopened &&
    (!sameThread(reopened, selections.threads) || threadHasPageOpened(routes, reopened))
  ) {
    reopened = undefined;
  }
}

function sameThread(
  left: { readonly environmentId: string; readonly threadId: string },
  right: { readonly environmentId: string; readonly threadId: string } | undefined,
) {
  return left.environmentId === right?.environmentId && left.threadId === right.threadId;
}

/** Marks the chat a tab switch reopened by itself; see `threadReopenedByTab`. */
export function markWorkspaceThreadReopened(thread: WorkspaceSelections["threads"]) {
  reopened = thread;
  if (thread) reopenings += 1;
}

/**
 * The number of the reopening that put this chat on screen, or null when somebody opened it.
 * Nobody asked for a reopened chat, so its screen closes it when it turns out archived or
 * deleted, where a chat somebody opened shows what it has. iOS keeps a screen mounted across tab
 * switches, so what the screen learned counts for one reopening only.
 */
export function workspaceThreadReopening(environmentId: EnvironmentId, threadId: ThreadId) {
  return reopened !== undefined && sameThread(reopened, { environmentId, threadId })
    ? reopenings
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

// Where the remembered chat was read when its screen closed. Without columns the way to another
// tab pops the chat, so its screen cannot keep the place itself.
let leftPosition:
  | (ThreadWorkGroupScrollPosition & { readonly environmentId: string; readonly threadId: string })
  | undefined;

/** Whether a closing chat screen is the remembered chat of a window without columns. */
export function workspaceThreadKeepsPosition(environmentId: EnvironmentId, threadId: ThreadId) {
  return (
    REMEMBERS &&
    selections.threads !== undefined &&
    sameThread(selections.threads, { environmentId, threadId }) &&
    !workspaceHasColumns()
  );
}

/** Called by the remembered chat's closing screen; no position means it followed the end. */
export function leaveWorkspaceThreadPosition(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  position: ThreadWorkGroupScrollPosition | undefined,
) {
  leftPosition = position && { ...position, environmentId, threadId };
}

/** Where a chat the workspace reopened by itself was read; a chat somebody opened has none. */
export function workspaceThreadReturnPosition(environmentId: EnvironmentId, threadId: ThreadId) {
  return workspaceThreadReopening(environmentId, threadId) !== null &&
    leftPosition !== undefined &&
    sameThread(leftPosition, { environmentId, threadId })
    ? leftPosition
    : undefined;
}

/** Stops reopening a chat its own screen found archived or deleted. */
export function forgetWorkspaceThread(environmentId: EnvironmentId, threadId: ThreadId) {
  const { threads, ...rest } = selections;
  if (threads && sameThread(threads, { environmentId, threadId })) selections = rest;
  if (lastThread && sameThread(lastThread, { environmentId, threadId })) lastThread = undefined;
  if (reopened && sameThread(reopened, { environmentId, threadId })) reopened = undefined;
}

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
  return REMEMBERS && workspaceHasColumns() ? rememberedSettingsPage(selections) : undefined;
}

/**
 * Where a cold start without a link opens. A window that starts with columns reopens the last
 * chat beside the list instead of an empty detail column; a compact window opens on the list.
 * It waits for the first layout metrics as long as the workspace itself does.
 */
export async function launchWorkspaceURL(): Promise<string | null> {
  if (!REMEMBERS) return null;
  await hydrateWorkspaceSelections();
  const thread = selections.threads;
  if (!thread) return null;
  const knownWidth = currentNativeLayoutMetrics()?.width ?? Dimensions.get("window").width;
  if (!(Platform.OS === "ios" && Platform.isPad) && knownWidth < 600) return null;
  const metrics = firstNativeLayoutMetrics(NATIVE_METRICS_TIMEOUT_MS);
  // Read the chat's cached copy while the layout metrics are still on their way.
  startOpeningEnvironmentThread(thread.environmentId as EnvironmentId, thread.threadId as ThreadId);
  await metrics;
  if (!workspaceHasColumns() || !workspaceSelectionCheck.thread(thread)) return null;
  markWorkspaceThreadReopened(thread);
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
