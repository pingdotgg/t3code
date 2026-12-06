import { useAtomValue } from "@effect/atom-react";
import {
  EnvironmentId,
  ProjectId,
  type ScopedThreadRef,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import type { ComponentRef } from "react";
import { Platform } from "nitro-ui-core";
import type { NavigationContainer } from "nitro-ui-navigation";

import { m } from "../i18n/messages.ts";

import {
  resolvePendingNewTaskPromptLink,
  takeNewTaskPromptLink,
} from "../features/prompt-links/newTaskPromptLink.ts";
import {
  resolvePendingThreadPromptLink,
  takeThreadPromptLink,
} from "../features/prompt-links/threadPromptLink.ts";
import { t3Platform } from "../platform/native.ts";
import { selectForgeList } from "../features/forge/forgeList.tsx";
import type { TabRoutes } from "../routes.ts";
import { environmentCatalog, environmentPresentations } from "../state/environments.ts";
import { beginNewChat } from "../state/newChat.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { environmentProjects, environmentThreadShells } from "../state/threads.ts";
import { setComposeTabHidden } from "../ui/uikit.ts";
import { type AppLink, parseAppLink } from "./appLinks.ts";
import { notificationLinkFromBody } from "./notificationLinks.ts";
import { isPresentedRoute } from "./routePresentations.ts";
import {
  getTabSplitController,
  getTabSplitLayout,
  shouldHideComposeTabBar,
  useIsSplitExpanded,
  useSplitRole,
} from "./splitView.ts";

type Container = ComponentRef<typeof NavigationContainer>;
type NavState = NonNullable<ReturnType<Container["getRootState"]>>;
type NavRoute = NavState["routes"][number];

export interface ActiveNavigationRoute {
  readonly name: string | null;
  readonly threadRef: ScopedThreadRef | null;
}

export interface SelectedSplitDetail {
  readonly name: string;
  readonly params: Readonly<Record<string, unknown>>;
}

export const activeNavigationRouteAtom = Atom.make<ActiveNavigationRoute>({
  name: null,
  threadRef: null,
}).pipe(Atom.keepAlive, Atom.withLabel("nitro:active-navigation-route"));

const selectedSplitDetailsAtom = Atom.make<
  Readonly<Partial<Record<keyof TabRoutes, SelectedSplitDetail>>>
>({}).pipe(Atom.keepAlive, Atom.withLabel("nitro:selected-split-details"));

const NULL_DETAIL_ATOM = Atom.make<SelectedSplitDetail | null>(null).pipe(Atom.keepAlive);
const NULL_THREAD_KEY_ATOM = Atom.make<string | null>(null).pipe(Atom.keepAlive);

const lastOpenedThreadKeyAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:last-opened-thread-key"),
);

function sameSelectedDetail(
  left: SelectedSplitDetail | null,
  right: SelectedSplitDetail | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  if (left.name !== right.name) return false;
  const leftKeys = Object.keys(left.params);
  const rightKeys = Object.keys(right.params);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => left.params[key] === right.params[key]);
}

const tabSelectedDetailAtoms = new Map<keyof TabRoutes, Atom.Atom<SelectedSplitDetail | null>>();

function selectedDetailAtomForTab(tab: keyof TabRoutes): Atom.Atom<SelectedSplitDetail | null> {
  let atom = tabSelectedDetailAtoms.get(tab);
  if (atom === undefined) {
    atom = Atom.map(selectedSplitDetailsAtom, (map) => map[tab] ?? null).pipe(
      Atom.withEquality(sameSelectedDetail),
      Atom.keepAlive,
    );
    tabSelectedDetailAtoms.set(tab, atom);
  }
  return atom;
}

/**
 * Reads the root detail route currently shown beside `tab`'s sidebar.
 * Returns `null` without subscribing to navigation changes when collapsed (zero phone overhead).
 */
export function useSelectedSplitDetail(tab: keyof TabRoutes): SelectedSplitDetail | null {
  const expanded = useIsSplitExpanded();
  return useAtomValue(expanded ? selectedDetailAtomForTab(tab) : NULL_DETAIL_ATOM);
}

/**
 * Reads the last opened thread key for single-column list highlighting.
 * Returns `null` without subscribing when rendered in an expanded split sidebar.
 */
export function useLastOpenedThreadKey(): string | null {
  const splitRole = useSplitRole();
  const expanded = useIsSplitExpanded();
  return useAtomValue(
    splitRole === "sidebar" && expanded ? NULL_THREAD_KEY_ATOM : lastOpenedThreadKeyAtom,
  );
}

let container: Container | null = null;
let queued: AppLink | null = null;

/** The `ref` for App's NavigationContainer. */
export function attachRootNavigation(ref: Container | null): void {
  container = ref;
}

/** App's NavigationContainer `onReady`: opens a link that arrived before the tree mounted. */
export function flushRootNavigation(): void {
  const link = queued;
  queued = null;
  if (link !== null) openAppLink(link);
  syncComposeTabVisibility();
  recordRootNavigationState();
}

function tabsState(): NavState | undefined {
  const tabs = container?.getRootState()?.routes[0]?.state;
  return tabs === undefined ? undefined : (tabs as NavState);
}

function hasTab(tab: keyof TabRoutes): boolean {
  return tabsState()?.routes.some((route) => route.name === tab) === true;
}

function stackOf(tab: keyof TabRoutes): NavState | undefined {
  const stack = tabsState()?.routes.find((route) => route.name === tab)?.state;
  // A partial state (no key) belongs to a tab that has not mounted yet.
  return typeof stack?.key === "string" ? (stack as NavState) : undefined;
}

function activeTabEntry():
  | { readonly name: keyof TabRoutes; readonly stack: NavState }
  | undefined {
  const tabs = tabsState();
  const selected = tabs?.routes[tabs.index ?? 0];
  if (selected === undefined) return undefined;
  const stack = selected.state;
  if (typeof stack?.key !== "string") return undefined;
  return { name: selected.name as keyof TabRoutes, stack: stack as NavState };
}

function topOf(stack: NavState): NavRoute | undefined {
  return stack.routes[stack.index] ?? stack.routes.at(-1);
}

/** Synchronizes the native floating/bottom tab bar visibility with stack depth & split layout. */
export function syncComposeTabVisibility(): void {
  const tabs = tabsState();
  const selected = tabs?.routes[tabs.index ?? 0];
  const routes = selected?.state?.routes ?? [];
  const presented = routes.findIndex((route) => isPresentedRoute(route.name));
  const visibleBaseRouteCount = presented < 0 ? routes.length : presented;
  const splitLayout =
    selected === undefined ? null : getTabSplitLayout(selected.name as keyof TabRoutes);
  const platform = Platform.OS === "android" ? "android" : "ios";
  setComposeTabHidden(shouldHideComposeTabBar({ platform, splitLayout, visibleBaseRouteCount }));
}

/** Whether the active tab stack has a poppable screen (respecting expanded split root depth). */
export function canGoBackInActiveStack(): boolean {
  const active = activeTabEntry();
  if (active === undefined) return false;
  const layout = getTabSplitLayout(active.name);
  const top = topOf(active.stack);
  if (top !== undefined && isPresentedRoute(top.name)) return active.stack.routes.length > 1;
  const minDepth = layout !== null && !layout.isCollapsed ? 2 : 1;
  return active.stack.routes.length > minDepth;
}

/** Pops the active tab stack when a poppable screen is open. */
export function goBackInActiveStack(): void {
  if (container === null || !container.isReady()) return;
  if (!canGoBackInActiveStack()) return;
  const active = activeTabEntry();
  if (active === undefined) return;
  container.dispatch({ type: "POP", payload: { count: 1 }, target: active.stack.key });
}

/** Whether the active tab is in expanded split view and can toggle its sidebar. */
export function canToggleActiveSidebar(): boolean {
  const active = activeTabEntry();
  if (active === undefined) return false;
  const controller = getTabSplitController(active.name);
  return controller !== null && !controller.isCollapsed();
}

/** Toggles the active split navigator's sidebar column. */
export function toggleActiveSidebar(): boolean {
  const active = activeTabEntry();
  if (active === undefined) return false;
  const controller = getTabSplitController(active.name);
  if (controller === null || controller.isCollapsed()) return false;
  if (controller.displayMode() === "detailOnly") {
    controller.showSidebar();
  } else {
    controller.hideSidebar();
  }
  return true;
}

/** Whether the active tab's focused detail screen has an inspector pane to toggle. */
export function canToggleActiveInspector(): boolean {
  const active = activeTabEntry();
  if (active === undefined) return false;
  const controller = getTabSplitController(active.name);
  return (
    controller !== null &&
    (!controller.isCollapsed() || controller.isInspectorVisible()) &&
    controller.hasInspector()
  );
}

/** Toggles the active split navigator's 3rd Inspector column. */
export function toggleActiveInspector(): boolean {
  const active = activeTabEntry();
  if (active === undefined) return false;
  const controller = getTabSplitController(active.name);
  if (
    controller === null ||
    (controller.isCollapsed() && !controller.isInspectorVisible()) ||
    !controller.hasInspector()
  ) {
    return false;
  }
  controller.toggleInspector();
  return true;
}

/** Navigates to NewChat using the already-prepared `newChatDraftAtom`. */
export function openNewChatWithDraft(): void {
  if (container === null || !container.isReady()) return;
  const targetTab: keyof TabRoutes = hasTab("Chats") ? "Chats" : "SettingsTab";
  showDetailInTab(targetTab, { name: "NewChat" }, [], (route) => route.name === "NewChat");
}

/** Pushes a drill-in detail screen onto `tab`'s stack (used by Command Palette and global shortcuts). */
export function openTabDetail(tab: keyof TabRoutes, name: string, params?: object): void {
  if (container === null || !container.isReady()) return;
  pushInTab(tab, [{ name, ...(params === undefined ? {} : { params }) }], (route) => {
    if (route.name !== name) return false;
    return JSON.stringify(route.params ?? {}) === JSON.stringify(params ?? {});
  });
}

/**
 * Selects `primary` in `tab`'s split detail column (closing prior details cleanly, or reusing an
 * open route with the same `getId`), then pushes any `followUps` on top of it.
 */
function showDetailInTab(
  tab: keyof TabRoutes,
  primary: { readonly name: string; readonly params?: object },
  followUps: ReadonlyArray<{ readonly name: string; readonly params?: object }>,
  isOpen: (route: NavRoute) => boolean,
): void {
  if (container === null) return;
  const stack = stackOf(tab);
  if (stack === undefined) {
    const last = followUps.at(-1) ?? primary;
    container.navigate("Tabs", {
      screen: tab,
      params: { screen: last.name, params: last.params, initial: false },
    });
    return;
  }
  container.navigate("Tabs", { screen: tab });
  const top = topOf(stack);
  if (top !== undefined && isOpen(top)) return;
  container.dispatch({
    type: "SHOW_DETAIL",
    payload: primary.params === undefined ? { name: primary.name } : primary,
    target: stack.key,
  });
  for (const screen of followUps) {
    container.dispatch({
      type: "PUSH",
      payload: { name: screen.name, params: screen.params },
      target: stack.key,
    });
  }
}

/**
 * Pushes `screens` onto `tab`'s stack and selects the tab (for drilling in above the current page).
 */
function pushInTab(
  tab: keyof TabRoutes,
  screens: ReadonlyArray<{ readonly name: string; readonly params?: object }>,
  isOpen: (route: NavRoute) => boolean,
): void {
  if (container === null) return;
  const stack = stackOf(tab);
  if (stack === undefined) {
    // Nested params open one screen above the tab's root, so an unmounted tab gets the last one.
    const last = screens.at(-1);
    if (last === undefined) return;
    container.navigate("Tabs", {
      screen: tab,
      params: { screen: last.name, params: last.params, initial: false },
    });
    return;
  }
  container.navigate("Tabs", { screen: tab });
  const top = topOf(stack);
  if (top !== undefined && isOpen(top)) return;
  for (const screen of screens) {
    container.dispatch({
      type: "PUSH",
      payload: { name: screen.name, params: screen.params },
      target: stack.key,
    });
  }
}

function threadParams(environmentId: string, threadId: string) {
  const ref = {
    environmentId: EnvironmentId.make(environmentId),
    threadId: ThreadId.make(threadId),
  };
  const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  const project = shell
    ? appAtomRegistry
        .get(environmentProjects.projectsAtom)
        .find((entry) => entry.environmentId === ref.environmentId && entry.id === shell.projectId)
    : undefined;
  return { ...ref, title: shell?.title ?? "", subtitle: project?.title ?? "" };
}

const routeParams = (route: { readonly params?: object }) =>
  (route.params ?? {}) as Readonly<Record<string, unknown>>;

function openedThreadKeyIn(stack: NavState | undefined): string | null {
  if (stack === undefined) return null;
  const thread = stack.routes
    .slice(0, stack.index + 1)
    .findLast((route) => route.name === "Thread");
  const params = thread ? routeParams(thread) : undefined;
  const environmentId =
    typeof params?.environmentId === "string" ? params.environmentId.trim() : "";
  const threadId = typeof params?.threadId === "string" ? params.threadId.trim() : "";
  if (!environmentId || !threadId) return null;
  try {
    return `${EnvironmentId.make(environmentId)}:${ThreadId.make(threadId)}`;
  } catch {
    return null;
  }
}

function isThreadOnActiveStack(ref: ScopedThreadRef): boolean {
  const chats = stackOf("Chats");
  if (!chats) return false;
  return chats.routes.some(
    (route) =>
      route.name === "Thread" &&
      routeParams(route).environmentId === ref.environmentId &&
      routeParams(route).threadId === ref.threadId,
  );
}

const promptLinkNav = {
  isNewChatFocused: () => container?.getCurrentRoute()?.name === "NewChat",
  openThread: (environmentId: EnvironmentId, threadId: ThreadId) => {
    openAppLink({ kind: "thread", environmentId, threadId });
  },
  openCloneDestination: (params: {
    readonly environmentId: EnvironmentId;
    readonly remoteUrl: string;
    readonly repositoryTitle: string;
    readonly repositoryName: string;
    readonly prompt?: string;
  }) => {
    openTabDetail("Chats", "AddProjectDestination", params);
  },
};

function resolveScheduledTaskEnvironmentId(preferred?: string): EnvironmentId | null {
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  if (preferred) {
    for (const entry of presentations.values()) {
      if (entry.entry.target.environmentId === preferred) {
        return entry.entry.target.environmentId;
      }
    }
    return EnvironmentId.make(preferred);
  }
  const ordered = [
    ...appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.keys(),
  ].flatMap((environmentId) => {
    const presentation = presentations.get(environmentId);
    return presentation !== undefined ? [presentation] : [];
  });
  const connected = ordered.find(
    (entry) => entry.connection.phase === "connected" && entry.serverConfig !== null,
  );
  return connected?.entry.target.environmentId ?? ordered[0]?.entry.target.environmentId ?? null;
}

/** Opens the screen `link` names, after the navigation tree mounts if it has not yet. */
export function openAppLink(link: AppLink): void {
  if (container === null || !container.isReady()) {
    queued = link;
    return;
  }
  switch (link.kind) {
    case "chats":
      container.navigate("Tabs", { screen: hasTab("Chats") ? "Chats" : "SettingsTab" });
      return;
    case "usage":
      container.navigate("Tabs", { screen: hasTab("UsageTab") ? "UsageTab" : "SettingsTab" });
      return;
    case "workflows":
      selectForgeList("workflows");
      container.navigate("Tabs", {
        screen: hasTab("PullRequests") ? "PullRequests" : "SettingsTab",
      });
      return;
    case "workflow-run": {
      const params = {
        environmentId: EnvironmentId.make(link.environmentId),
        runId: link.runId,
        title: m(msg("Workflow")),
      };
      showDetailInTab(
        hasTab("PullRequests") ? "PullRequests" : "SettingsTab",
        { name: "WorkflowRun", params },
        [],
        (route) =>
          route.name === "WorkflowRun" &&
          routeParams(route).environmentId === link.environmentId &&
          routeParams(route).runId === link.runId,
      );
      return;
    }
    case "new-chat":
      beginNewChat();
      if (link.promptSearch) {
        takeNewTaskPromptLink(link.promptSearch);
      }
      openNewChatWithDraft();
      if (link.promptSearch) {
        resolvePendingNewTaskPromptLink(promptLinkNav);
      }
      return;
    case "thread":
    case "thread-review":
    case "thread-device":
    case "thread-terminal":
    case "thread-files":
    case "thread-file":
    case "thread-browser":
    case "thread-git":
    case "thread-git-commit":
    case "thread-git-branches":
    case "thread-mcp-app": {
      const thread = threadParams(link.environmentId, link.threadId);
      const ref = { environmentId: thread.environmentId, threadId: thread.threadId };
      if (link.kind === "thread" && link.promptSearch) {
        takeThreadPromptLink(ref, link.promptSearch);
      }
      const detail = (() => {
        switch (link.kind) {
          case "thread":
            return null;
          case "thread-review":
            return { name: "ThreadReview" as const, params: ref };
          case "thread-device":
            return {
              name: "ThreadDevicePreview" as const,
              params: link.deviceKey ? { ...ref, deviceKey: link.deviceKey } : ref,
            };
          case "thread-terminal":
            return {
              name: "ThreadTerminal" as const,
              params: link.terminalId ? { ...ref, terminalId: link.terminalId } : ref,
            };
          case "thread-files":
            return { name: "ThreadFiles" as const, params: ref };
          case "thread-file":
            return { name: "ThreadFile" as const, params: { ...ref, path: link.path } };
          case "thread-browser":
            return {
              name: "ThreadBrowserPreview" as const,
              params: link.tabId ? { ...ref, tabId: link.tabId } : ref,
            };
          case "thread-git":
            return { name: "GitOverview" as const, params: ref };
          case "thread-git-commit":
            return { name: "GitCommit" as const, params: ref };
          case "thread-git-branches":
            return { name: "GitBranches" as const, params: ref };
          case "thread-mcp-app":
            return {
              name: "McpApp" as const,
              params: {
                ...ref,
                itemId: TurnItemId.make(link.itemId),
                ...(link.conversationThreadId
                  ? { conversationThreadId: ThreadId.make(link.conversationThreadId) }
                  : {}),
                ...(link.revision ? { revision: link.revision } : {}),
                title: link.title ?? "",
              },
            };
        }
      })();
      const isThread = (route: NavRoute) =>
        routeParams(route).environmentId === link.environmentId &&
        routeParams(route).threadId === link.threadId;
      showDetailInTab(
        hasTab("Chats") ? "Chats" : "SettingsTab",
        { name: "Thread", params: thread },
        detail === null ? [] : [detail],
        (route) =>
          route.name === (detail === null ? "Thread" : detail.name) &&
          isThread(route) &&
          (link.kind !== "thread-file" || routeParams(route).path === link.path) &&
          (link.kind !== "thread-mcp-app" || routeParams(route).itemId === link.itemId),
      );
      if (link.kind === "thread" && link.promptSearch) {
        resolvePendingThreadPromptLink(isThreadOnActiveStack);
      }
      return;
    }
    case "pull-request": {
      const params = {
        environmentId: EnvironmentId.make(link.environmentId),
        projectId: ProjectId.make(link.projectId),
        ...(link.host ? { host: link.host } : {}),
        repository: link.repository,
        number: link.number,
        title: `#${link.number}`,
      };
      showDetailInTab(
        hasTab("PullRequests") ? "PullRequests" : "SettingsTab",
        { name: "PullRequest", params },
        [],
        (route) =>
          route.name === "PullRequest" &&
          routeParams(route).environmentId === link.environmentId &&
          routeParams(route).repository === link.repository &&
          routeParams(route).number === link.number,
      );
      return;
    }
    case "issue": {
      const params = {
        environmentId: EnvironmentId.make(link.environmentId),
        projectId: ProjectId.make(link.projectId),
        tracker: link.tracker,
        ...(link.host ? { host: link.host } : {}),
        scope: link.scope,
        issueKey: link.issueKey,
        title: `#${link.issueKey}`,
      };
      const targetTab: keyof TabRoutes = hasTab("IssuesTab")
        ? "IssuesTab"
        : hasTab("PullRequests")
          ? "PullRequests"
          : "SettingsTab";
      showDetailInTab(
        targetTab,
        { name: "Issue", params },
        [],
        (route) =>
          route.name === "Issue" &&
          routeParams(route).environmentId === link.environmentId &&
          routeParams(route).scope === link.scope &&
          routeParams(route).issueKey === link.issueKey,
      );
      return;
    }
    case "settings": {
      if (link.screen.name === "ScheduledTaskNew") {
        const environmentId = resolveScheduledTaskEnvironmentId(link.screen.environmentId);
        if (environmentId === null) {
          showDetailInTab(
            "SettingsTab",
            { name: "ScheduledTasks" },
            [],
            (route) => route.name === "ScheduledTasks",
          );
          return;
        }
        const taskParams = { environmentId, taskId: null };
        showDetailInTab(
          "SettingsTab",
          { name: "ScheduledTasks" },
          [{ name: "ScheduledTask", params: taskParams }],
          (route) =>
            route.name === "ScheduledTask" &&
            routeParams(route).environmentId === environmentId &&
            routeParams(route).taskId === null,
        );
        return;
      }
      const { name, ...params } = link.screen;
      if (name === "Settings") {
        container.navigate("Tabs", { screen: "SettingsTab" });
        return;
      }
      const stack = stackOf("SettingsTab");
      const top = stack === undefined ? undefined : topOf(stack);
      // A pairing link over an open Add Environment form fills that form instead of stacking another.
      if (name === "AddEnvironment" && stack !== undefined && top?.name === "AddEnvironment") {
        container.navigate("Tabs", { screen: "SettingsTab" });
        container.dispatch({
          type: "SET_PARAMS",
          payload: { params },
          source: top.key,
          target: stack.key,
        });
        return;
      }
      const environmentParams =
        "environmentId" in params
          ? { environmentId: EnvironmentId.make(params.environmentId) }
          : params;
      showDetailInTab(
        "SettingsTab",
        {
          name,
          ...(Object.keys(environmentParams).length > 0 ? { params: environmentParams } : {}),
        },
        [],
        (route) =>
          route.name === name &&
          JSON.stringify(route.params ?? {}) === JSON.stringify(environmentParams),
      );
      return;
    }
  }
}

/** App's NavigationContainer `onStateChange`: suppresses foreground banners, tracks split selection & resolves prompt links. */
export function recordRootNavigationState(): void {
  const route = container?.getCurrentRoute();
  const params = route ? routeParams(route) : {};
  const threadRef: ScopedThreadRef | null =
    typeof params.environmentId === "string" && typeof params.threadId === "string"
      ? {
          environmentId: EnvironmentId.make(params.environmentId),
          threadId: ThreadId.make(params.threadId),
        }
      : null;

  const current = appAtomRegistry.get(activeNavigationRouteAtom);
  const nextName = route?.name ?? null;
  if (
    current.name !== nextName ||
    current.threadRef?.environmentId !== threadRef?.environmentId ||
    current.threadRef?.threadId !== threadRef?.threadId
  ) {
    appAtomRegistry.set(activeNavigationRouteAtom, { name: nextName, threadRef });
  }

  const openedThreadKey =
    openedThreadKeyIn(activeTabEntry()?.stack) ??
    (route?.name === "Thread" && threadRef !== null
      ? `${threadRef.environmentId}:${threadRef.threadId}`
      : null);
  if (
    openedThreadKey !== null &&
    appAtomRegistry.get(lastOpenedThreadKeyAtom) !== openedThreadKey
  ) {
    appAtomRegistry.set(lastOpenedThreadKeyAtom, openedThreadKey);
  }

  // Record each tab's root detail route (route index 1) for expanded split sidebar highlighting.
  const tabs = tabsState();
  if (tabs !== undefined) {
    const prevMap = appAtomRegistry.get(selectedSplitDetailsAtom);
    let changed = false;
    const nextMap: Partial<Record<keyof TabRoutes, SelectedSplitDetail>> = {};
    for (const tabRoute of tabs.routes) {
      const tabName = tabRoute.name as keyof TabRoutes;
      const tabStackRoutes = tabRoute.state?.routes ?? [];
      const firstDetail = tabStackRoutes[1];
      const nextDetail =
        firstDetail !== undefined && !isPresentedRoute(firstDetail.name)
          ? { name: firstDetail.name, params: routeParams(firstDetail) }
          : null;
      if (nextDetail !== null) nextMap[tabName] = nextDetail;
      if (!sameSelectedDetail(prevMap[tabName] ?? null, nextDetail)) changed = true;
    }
    if (!changed && Object.keys(prevMap).length !== Object.keys(nextMap).length) changed = true;
    if (changed) appAtomRegistry.set(selectedSplitDetailsAtom, nextMap);
  }

  const onScreen =
    route?.name === "Thread" && threadRef !== null
      ? `/threads/${encodeURIComponent(threadRef.environmentId)}/${encodeURIComponent(threadRef.threadId)}`
      : undefined;
  t3Platform().setForegroundSuppressedDeepLink(onScreen);

  resolvePendingNewTaskPromptLink(promptLinkNav);
  resolvePendingThreadPromptLink(isThreadOnActiveStack);
}

let installed = false;

/** Opens deep links, universal links, and tapped notifications, including cold-start ones. */
export function installAppLinks(): void {
  if (installed) return;
  installed = true;
  const platform = t3Platform();
  platform.setOpenURLListener((url) => {
    const link = parseAppLink(url);
    if (link !== null) openAppLink(link);
  });
  platform.setNotificationResponseListener((body) => {
    const link = notificationLinkFromBody(body);
    if (link !== null) openAppLink(link);
  });
}
