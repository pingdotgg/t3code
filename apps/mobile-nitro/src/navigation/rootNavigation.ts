import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { ComponentRef } from "react";
import type { NavigationContainer } from "nitro-ui-navigation";

import { t3Platform } from "../platform/native.ts";
import { selectForgeList } from "../features/forge/forgeList.tsx";
import type { TabRoutes } from "../routes.ts";
import { beginNewChat } from "../state/newChat.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { environmentProjects, environmentThreadShells } from "../state/threads.ts";
import { type AppLink, parseAppLink } from "./appLinks.ts";
import { notificationLinkFromBody } from "./notificationLinks.ts";

type Container = ComponentRef<typeof NavigationContainer>;
type NavState = NonNullable<ReturnType<Container["getRootState"]>>;
type NavRoute = NavState["routes"][number];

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
}

function stackOf(tab: keyof TabRoutes): NavState | undefined {
  const tabs = container?.getRootState()?.routes[0]?.state;
  const stack = tabs?.routes.find((route) => route.name === tab)?.state;
  // A partial state (no key) belongs to a tab that has not mounted yet.
  return typeof stack?.key === "string" ? (stack as NavState) : undefined;
}

function topOf(stack: NavState): NavRoute | undefined {
  return stack.routes[stack.index] ?? stack.routes.at(-1);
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
        title: "Run",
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
      container.navigate("Tabs", { screen: "Chats", params: { screen: "NewChat" } });
      return;
    case "thread":
    case "thread-review":
    case "thread-device":
    case "thread-terminal": {
      const thread = threadParams(link.environmentId, link.threadId);
      const review = { environmentId: thread.environmentId, threadId: thread.threadId };
      const detail =
        link.kind === "thread-terminal"
          ? {
              name: "ThreadTerminal" as const,
              params: link.terminalId ? { ...review, terminalId: link.terminalId } : review,
            }
          : link.kind === "thread-device"
            ? {
                name: "ThreadDevicePreview" as const,
                params: link.deviceKey ? { ...review, deviceKey: link.deviceKey } : review,
              }
            : { name: "ThreadReview" as const, params: review };
      const isThread = (route: NavRoute) =>
        routeParams(route).environmentId === link.environmentId &&
        routeParams(route).threadId === link.threadId;
      pushInTab(
        "Chats",
        link.kind === "thread"
          ? [{ name: "Thread", params: thread }]
          : [{ name: "Thread", params: thread }, detail],
        (route) =>
          route.name === (link.kind === "thread" ? "Thread" : detail.name) && isThread(route),
      );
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

/** App's NavigationContainer `onStateChange`: the thread on screen gets no foreground banners. */
export function recordRootNavigationState(): void {
  const route = container?.getCurrentRoute();
  const params = route ? routeParams(route) : {};
  const onScreen =
    route?.name === "Thread" &&
    typeof params.environmentId === "string" &&
    typeof params.threadId === "string"
      ? `/threads/${encodeURIComponent(params.environmentId)}/${encodeURIComponent(params.threadId)}`
      : undefined;
  t3Platform().setForegroundSuppressedDeepLink(onScreen);
}

let installed = false;

/** Opens `t3nitro://` links and tapped notifications, including the ones that launched the app. */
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
