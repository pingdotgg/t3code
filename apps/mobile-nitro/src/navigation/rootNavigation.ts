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
import { environmentPresentations } from "../state/environments.ts";
import { beginNewChat } from "../state/newChat.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { environmentProjects, environmentThreadShells } from "../state/threads.ts";
import { type AppLink, parseAppLink } from "./appLinks.ts";
import { notificationLinkFromBody } from "./notificationLinks.ts";

type Container = ComponentRef<typeof NavigationContainer>;
type NavState = NonNullable<ReturnType<Container["getRootState"]>>;
type NavRoute = NavState["routes"][number];

export interface ActiveNavigationRoute {
  readonly name: string | null;
  readonly threadRef: ScopedThreadRef | null;
}

export const activeNavigationRouteAtom = Atom.make<ActiveNavigationRoute>({
  name: null,
  threadRef: null,
}).pipe(Atom.keepAlive, Atom.withLabel("nitro:active-navigation-route"));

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
  recordRootNavigationState();
}

function stackOf(tab: keyof TabRoutes): NavState | undefined {
  const tabs = container?.getRootState()?.routes[0]?.state;
  const stack = tabs?.routes.find((route) => route.name === tab)?.state;
  // A partial state (no key) belongs to a tab that has not mounted yet.
  return typeof stack?.key === "string" ? (stack as NavState) : undefined;
}

function activeTabStack(): NavState | undefined {
  const tabs = container?.getRootState()?.routes[0]?.state;
  const selected = tabs?.routes[tabs.index ?? 0];
  const stack = selected?.state;
  return typeof stack?.key === "string" ? (stack as NavState) : undefined;
}

function topOf(stack: NavState): NavRoute | undefined {
  return stack.routes[stack.index] ?? stack.routes.at(-1);
}

/** Whether the active tab stack has a pushed screen to pop. */
export function canGoBackInActiveStack(): boolean {
  const stack = activeTabStack();
  return stack !== undefined && stack.routes.length > 1;
}

/** Pops the active tab stack when a screen is pushed. */
export function goBackInActiveStack(): void {
  if (container === null || !container.isReady()) return;
  const stack = activeTabStack();
  if (stack === undefined || stack.routes.length <= 1) return;
  container.dispatch({ type: "POP", payload: { count: 1 }, target: stack.key });
}

/** Navigates to the Chats tab's NewChat screen using the already-prepared `newChatDraftAtom`. */
export function openNewChatWithDraft(): void {
  if (container === null || !container.isReady()) return;
  container.navigate("Tabs", { screen: "Chats", params: { screen: "NewChat" } });
}

/** Pushes a detail screen onto `tab`'s stack (used by Command Palette and global shortcuts). */
export function openTabDetail(tab: keyof TabRoutes, name: string, params?: object): void {
  if (container === null || !container.isReady()) return;
  pushInTab(tab, [{ name, ...(params === undefined ? {} : { params }) }], (route) => {
    if (route.name !== name) return false;
    return JSON.stringify(route.params ?? {}) === JSON.stringify(params ?? {});
  });
}

/**
 * Pushes `screen` onto `tab`'s stack and selects the tab. A plain navigate would reuse a
 * different thread already on top, and thread screens keep the thread they mounted with.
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

const routeParams = (route: NavRoute) => (route.params ?? {}) as Readonly<Record<string, unknown>>;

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
  const presentations = [
    ...appAtomRegistry.get(environmentPresentations.presentationsAtom).values(),
  ];
  if (preferred) {
    const match = presentations.find((entry) => entry.entry.target.environmentId === preferred);
    if (match) return match.entry.target.environmentId;
    return EnvironmentId.make(preferred);
  }
  const connected = presentations.find(
    (entry) => entry.connection.phase === "connected" && entry.serverConfig !== null,
  );
  return (
    connected?.entry.target.environmentId ?? presentations[0]?.entry.target.environmentId ?? null
  );
}

/** Opens the screen `link` names, after the navigation tree mounts if it has not yet. */
export function openAppLink(link: AppLink): void {
  if (container === null || !container.isReady()) {
    queued = link;
    return;
  }
  switch (link.kind) {
    case "chats":
      container.navigate("Tabs", { screen: "Chats" });
      return;
    case "usage":
      container.navigate("Tabs", { screen: "UsageTab" });
      return;
    case "workflows":
      selectForgeList("workflows");
      container.navigate("Tabs", { screen: "PullRequests" });
      return;
    case "workflow-run": {
      const params = {
        environmentId: EnvironmentId.make(link.environmentId),
        runId: link.runId,
        title: m(msg("Workflow")),
      };
      pushInTab(
        "PullRequests",
        [{ name: "WorkflowRun", params }],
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
      container.navigate("Tabs", { screen: "Chats", params: { screen: "NewChat" } });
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
      pushInTab(
        "Chats",
        detail === null
          ? [{ name: "Thread", params: thread }]
          : [{ name: "Thread", params: thread }, detail],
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
      pushInTab(
        "PullRequests",
        [{ name: "PullRequest", params }],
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
      pushInTab(
        "PullRequests",
        [{ name: "Issue", params }],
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
          pushInTab(
            "SettingsTab",
            [{ name: "ScheduledTasks" }],
            (route) => route.name === "ScheduledTasks",
          );
          return;
        }
        const taskParams = { environmentId, taskId: null };
        pushInTab(
          "SettingsTab",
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
      pushInTab(
        "SettingsTab",
        [
          {
            name,
            params: Object.keys(environmentParams).length > 0 ? environmentParams : undefined,
          },
        ],
        (route) =>
          route.name === name &&
          JSON.stringify(route.params ?? {}) === JSON.stringify(environmentParams),
      );
      return;
    }
  }
}

/** App's NavigationContainer `onStateChange`: suppresses foreground banners & resolves prompt links. */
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
