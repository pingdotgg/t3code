import { readPreferences } from "../state/preferences.ts";
import { useAtomValue } from "@effect/atom-react";
import { sameChangeRequestRoute } from "@t3tools/client-runtime/change-request-routes";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TurnItemId,
  ScheduledTaskId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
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
import { notificationLinkFromBody, threadDeepLinkOnScreen } from "./notificationLinks.ts";
import { isPresentedRoute } from "./routePresentations.ts";
import {
  getTabSplitController,
  getTabSplitLayout,
  shouldHideComposeTabBar,
  useIsSplitExpanded,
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
  syncComposeTabVisibility();
  // Before the link: its thread is not on a stack yet, so recording would drop its pending prompt.
  recordRootNavigationState();
  if (link !== null) openAppLink(link);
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

/** Opens Arrange threads in Chats, or in Settings when Chats is in the overflow. */
export function openThreadArrangement(): void {
  openTabDetail(hasTab("Chats") ? "Chats" : "SettingsTab", "ThreadArrangement");
}

/** Opens a scheduled task in Settings, with the ScheduledTasks list underneath it. */
export function openScheduledTask(environmentId: EnvironmentId, taskId: ScheduledTaskId): void {
  if (container === null || !container.isReady()) return;
  showDetailInTab(
    "SettingsTab",
    { name: "ScheduledTasks" },
    [{ name: "ScheduledTask", params: { environmentId, taskId } }],
    (route) =>
      route.name === "ScheduledTask" &&
      routeParams(route).environmentId === environmentId &&
      routeParams(route).taskId === taskId,
  );
}

/** Pushes a drill-in detail screen onto `tab`'s stack (used by Command Palette and global shortcuts). */
export function openTabDetail(tab: keyof TabRoutes, name: string, params?: object): void {
  if (container === null || !container.isReady()) return;
  const targetTab: keyof TabRoutes = hasTab(tab) ? tab : "SettingsTab";
  pushInTab(targetTab, [{ name, ...(params === undefined ? {} : { params }) }], (route) => {
    if (route.name !== name) return false;
    return JSON.stringify(route.params ?? {}) === JSON.stringify(params ?? {});
  });
}

/** Pushes a detail screen onto the active tab, so Back returns to the screen it was opened from. */
export function openActiveTabDetail(name: string, params?: object): void {
  const tab = activeTabEntry()?.name ?? "Chats";
  // Usage is the one tab whose stack does not mount `detailScreens`.
  openTabDetail(tab === "UsageTab" ? "Chats" : tab, name, params);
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

function isThreadOnActiveStack(ref: ScopedThreadRef): boolean {
  const chats = stackOf(hasTab("Chats") ? "Chats" : "SettingsTab");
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
      if (hasTab("Chats")) {
        container.navigate("Tabs", { screen: "Chats" });
      } else {
        showDetailInTab(
          "SettingsTab",
          { name: "OverflowChats" },
          [],
          (route) => route.name === "OverflowChats",
        );
      }
      return;
    case "wrapped":
      if (hasTab("UsageTab")) {
        openTabDetail("UsageTab", "Wrapped");
      } else {
        // Usage hidden or in overflow has no tab route. It opens under Settings, as `usage` does.
        showDetailInTab(
          "SettingsTab",
          { name: "OverflowUsage" },
          [{ name: "Wrapped" }],
          (route) => route.name === "Wrapped",
        );
      }
      return;
    case "usage":
      if (hasTab("UsageTab")) {
        container.navigate("Tabs", { screen: "UsageTab" });
      } else {
        showDetailInTab(
          "SettingsTab",
          { name: "OverflowUsage" },
          [],
          (route) => route.name === "OverflowUsage",
        );
      }
      return;
    case "workflows":
      if (hasTab("PullRequests")) {
        selectForgeList("workflows");
        container.navigate("Tabs", { screen: "PullRequests" });
      } else {
        showDetailInTab(
          "SettingsTab",
          { name: "Workflows" },
          [],
          (route) => route.name === "Workflows",
        );
      }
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
      // An unmounted tab gets its stack on a later state change, which resolves the prompt then.
      const tab = hasTab("Chats") ? "Chats" : "SettingsTab";
      const tabMounted = stackOf(tab) !== undefined;
      showDetailInTab(
        tab,
        { name: "Thread", params: thread },
        detail === null ? [] : [detail],
        (route) =>
          route.name === (detail === null ? "Thread" : detail.name) &&
          isThread(route) &&
          (!("deviceKey" in link) || routeParams(route).deviceKey === link.deviceKey) &&
          (!("terminalId" in link) || routeParams(route).terminalId === link.terminalId) &&
          (!("tabId" in link) || routeParams(route).tabId === link.tabId) &&
          (link.kind !== "thread-file" || routeParams(route).path === link.path) &&
          (link.kind !== "thread-mcp-app" || routeParams(route).itemId === link.itemId),
      );
      if (link.kind === "thread" && link.promptSearch && tabMounted) {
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
          sameChangeRequestRoute("PullRequest", routeParams(route), params),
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
          route.name === "Issue" && sameChangeRequestRoute("Issue", routeParams(route), params),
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
      if (link.screen.name === "ScheduledTask") {
        openScheduledTask(
          EnvironmentId.make(link.screen.environmentId),
          ScheduledTaskId.make(link.screen.taskId),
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
          // A link names its own machine, so it is no longer about the one a route was added to.
          payload: { params: { ...params, routeFor: undefined } },
          source: top.key,
          target: stack.key,
        });
        return;
      }
      const environmentParams =
        "environmentId" in params
          ? { ...params, environmentId: EnvironmentId.make(params.environmentId) }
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

  const activeRoutes = tabs?.routes[tabs.index ?? 0]?.state?.routes ?? [];
  threadPathOnScreen = threadDeepLinkOnScreen(activeRoutes);
  applyForegroundSuppression();

  resolvePendingNewTaskPromptLink(promptLinkNav);
  resolvePendingThreadPromptLink(isThreadOnActiveStack);
}

let threadPathOnScreen: string | undefined;

/** Keeps the thread on screen from alerting, or every thread while In-app notifications is off. */
export function applyForegroundSuppression(): void {
  t3Platform().setForegroundSuppressedDeepLink(
    readPreferences().inAppNotificationsEnabled ? threadPathOnScreen : "*",
  );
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
