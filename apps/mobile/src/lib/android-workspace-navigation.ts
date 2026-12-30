import type { NavigationState } from "@react-navigation/native";
import { isSettingsRoute } from "../features/settings/settings-navigation";
import { resetRootStack, rootStackState, type RootStackNavigation } from "./root-stack-reset";

// Back follows history; Git confirmations can stack copies of the current thread, so skip those too.
function androidWorkspaceBackTarget(state: NavigationState) {
  let index = state.index;
  const params = state.routes[index]?.params as ReactNavigation.RootParamList["Thread"] | undefined;
  if (state.routes[index]?.name === "Thread" && params) {
    while (parentThreadIsBelow({ ...state, index }, params)) index -= 1;
  }
  return index - 1;
}

/** The root stack with only the workspace list. */
export function androidWorkspaceNavigationState(state: NavigationState) {
  const home = state.routes.find((route) => route.name === "Home") ?? { name: "Home" };
  return { ...state, index: 0, routes: [home] };
}

export function resetAndroidWorkspace(navigation: RootStackNavigation) {
  resetRootStack(navigation, androidWorkspaceNavigationState);
}

export function parentThreadIsBelow(
  state: NavigationState,
  parent: ReactNavigation.RootParamList["Thread"],
) {
  if (!parent?.environmentId || !parent.threadId) return false;
  const previous = state.routes[state.index - 1];
  const params = previous?.params as ReactNavigation.RootParamList["Thread"] | undefined;
  return (
    previous?.name === "Thread" &&
    params?.environmentId === parent.environmentId &&
    params?.threadId === parent.threadId
  );
}

/**
 * How a thread link opened from inside a thread reaches its target. `navigate` would reuse the
 * current Thread route, so Back would skip the thread the link was in and land on the list.
 */
export function linkedThreadStep(
  state: NavigationState,
  target: ReactNavigation.RootParamList["Thread"],
): "stay" | "pop" | "push" {
  const params = state.routes[state.index]?.params as
    | ReactNavigation.RootParamList["Thread"]
    | undefined;
  if (
    state.routes[state.index]?.name === "Thread" &&
    params?.environmentId === target?.environmentId &&
    params?.threadId === target?.threadId
  ) {
    return "stay";
  }
  return parentThreadIsBelow(state, target) ? "pop" : "push";
}

function returnToRoute(
  navigation: RootStackNavigation & { readonly goBack: () => void },
  state: NavigationState | undefined,
  index: number,
) {
  if (!state || index < 0) return resetAndroidWorkspace(navigation);
  if (index === state.index - 1) return navigation.goBack();
  resetRootStack(navigation, () => ({ ...state, index, routes: state.routes.slice(0, index + 1) }));
}

export function returnToAndroidWorkspaceList(
  navigation: RootStackNavigation & { readonly goBack: () => void },
) {
  const state = navigation.getState();
  returnToRoute(navigation, state, state ? androidWorkspaceBackTarget(state) : -1);
}

/** Closes a thread being archived or deleted, with its own pages, unless another page is in front. */
export function leaveRemovedThread(
  navigation: RootStackNavigation & { readonly goBack: () => void },
  thread: NonNullable<ReactNavigation.RootParamList["Thread"]>,
) {
  const state = rootStackState(navigation);
  if (!state) return;
  const index = state.routes.slice(0, state.index + 1).findLastIndex((route) => {
    const params = route.params as ReactNavigation.RootParamList["Thread"] | undefined;
    return params?.environmentId !== thread.environmentId || params?.threadId !== thread.threadId;
  });
  if (index < state.index) returnToRoute(navigation, state, index);
}

// Split view: Thread, PullRequest, and a Settings page picked from the list swap the detail pane
// rather than stack, so they don't animate. Pages opened from a Settings page crossfade inside the
// pane's card; the default push edge-extends the incoming page, bleeding a stripe beside the list.
export function androidWorkspaceDestinationAnimation(
  route: { readonly key: string; readonly name: string },
  routes: readonly { readonly key: string; readonly name: string }[],
  usesSplitView: boolean,
) {
  if (!usesSplitView) return undefined;
  if (route.name === "Thread" || route.name === "PullRequest" || route.name === "Issue")
    return "none" as const;
  if (route.name === "Settings" || !isSettingsRoute(route.name)) return undefined;
  const below = routes[routes.findIndex((candidate) => candidate.key === route.key) - 1];
  return below?.name === "Settings" ? ("none" as const) : ("fade" as const);
}
