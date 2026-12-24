import type {
  NavigationAction,
  NavigationState,
  ParamListBase,
  StackNavigationState,
} from "@react-navigation/native";

type Route = StackNavigationState<ParamListBase>["routes"][number];

/** Keep the presenting history mounted while modal routes cover the whole workspace. */
export function projectStackPresentation(
  state: StackNavigationState<ParamListBase>,
  isOverlay: (route: Route) => boolean,
) {
  const firstOverlay = state.routes.findIndex(isOverlay);
  return {
    workspace: state.routes.slice(0, firstOverlay < 0 ? undefined : firstOverlay),
    overlays: firstOverlay < 0 ? [] : state.routes.slice(firstOverlay),
  };
}

/** Project one router history into native columns and a modal presentation stack. */
export function projectWorkspaceStack(
  state: StackNavigationState<ParamListBase>,
  isOverlay: (route: Route) => boolean,
) {
  const { workspace: workspaceRoutes, overlays } = projectStackPresentation(state, isOverlay);
  const primary = workspaceRoutes.find((route) => route.name === "Home");
  // The Settings tab's route only selects what Home shows; its pages are the detail.
  const detail = workspaceRoutes.filter(
    (route) => route.name !== "Home" && route.name !== "Settings",
  );
  return { primary, detail, overlays };
}

/** Native callbacks can arrive after a JS pop or replace; those must not pop the next screen. */
export function nativeWorkspacePopCount(
  state: Pick<NavigationState, "index" | "routes">,
  dismissedKey: string,
): number {
  const index = state.routes.findIndex((route) => route.key === dismissedKey);
  return index <= 0 || index > state.index ? 0 : state.index - index + 1;
}

/** POP counts backwards from its source, so dismiss a group from the active descendant. */
export function nativeWorkspacePopAction(
  state: Pick<NavigationState, "key" | "index" | "routes">,
  dismissedKey: string,
) {
  const count = nativeWorkspacePopCount(state, dismissedKey);
  return count
    ? {
        type: "POP" as const,
        payload: { count },
        source: state.routes[state.index]!.key,
        target: state.key,
      }
    : null;
}

/** A native card pop must preserve pushes made before its completion event reaches JS. */
export function nativeStackPopAction(
  state: Pick<NavigationState, "key" | "index" | "routes">,
  dismissedKey: string,
  destinationKey?: string,
) {
  const sourceIndex = state.routes.findIndex((route) => route.key === dismissedKey);
  let destinationIndex =
    destinationKey === undefined
      ? sourceIndex - 1
      : state.routes.findIndex((route) => route.key === destinationKey);
  // Home's screen draws the Settings list, so going back to it from a Settings page stops there.
  if (destinationIndex >= 0 && state.routes[destinationIndex + 1]?.name === "Settings")
    destinationIndex += 1;
  if (
    sourceIndex <= 0 ||
    sourceIndex > state.index ||
    destinationIndex < 0 ||
    destinationIndex >= sourceIndex
  ) {
    return null;
  }
  return {
    type: "POP" as const,
    payload: { count: sourceIndex - destinationIndex },
    source: dismissedKey,
    target: state.key,
  };
}

/** The column UIKit shows while a split is collapsed, and the active detail it began removing. */
export interface CollapsedSplitColumn {
  readonly visible: "primary" | "secondary";
  readonly leaving: string | null;
  /** Back reveals another screen; a full-screen presentation covers the detail without one. */
  readonly revealed?: boolean;
}

/**
 * A collapsed split nests the detail column's navigation controller in the list column's. Back
 * from the detail root pops that controller whole, so no screen leaves its own stack or reports a
 * dismissal: the list appearing after the active detail began leaving is the only sign of it.
 */
export function collapsedSplitTransition(
  column: CollapsedSplitColumn,
  event: {
    readonly type: "willAppear" | "didAppear" | "willDisappear" | "didDisappear";
    readonly key: string;
  },
  state: Pick<NavigationState, "key" | "index" | "routes">,
  primaryKey: string,
): {
  readonly column: CollapsedSplitColumn;
  readonly pop: ReturnType<typeof nativeStackPopAction>;
} {
  switch (event.type) {
    case "willDisappear":
      // JS pushes, pops, and presentations have already moved the router past this screen.
      return {
        column:
          state.index > 0 && state.routes[state.index]?.key === event.key
            ? { ...column, leaving: event.key, revealed: false }
            : column,
        pop: null,
      };
    case "willAppear":
      // A cancelled swipe, or an expansion that keeps the detail on screen.
      if (column.leaving === event.key) return { column: { ...column, leaving: null }, pop: null };
      return { column: column.leaving ? { ...column, revealed: true } : column, pop: null };
    case "didDisappear":
      return {
        column:
          column.leaving === event.key && !column.revealed ? { ...column, leaving: null } : column,
        pop: null,
      };
    case "didAppear":
      return {
        column: { visible: event.key === primaryKey ? "primary" : "secondary", leaving: null },
        pop:
          event.key === primaryKey && column.leaving
            ? nativeStackPopAction(state, column.leaving, primaryKey)
            : null,
      };
  }
}

export function partitionStackPresentations<T>(
  routes: readonly T[],
  isModal: (route: T) => boolean,
): T[][] {
  const groups: T[][] = [];
  for (const route of routes) {
    if (groups.length === 0 || isModal(route)) groups.push([]);
    groups.at(-1)!.push(route);
  }
  return groups;
}

/**
 * A native dismissal closes a whole sheet, but the envelope pops only the page it shows. Pop every
 * page of that sheet, or the ones under it stay in history unseen and keep the screen below blurred.
 */
export function popWholePresentation<Action extends NavigationAction>(
  action: Action,
  groups: readonly (readonly { readonly key: string }[])[],
): Action {
  const group = groups.find((routes) => routes.at(-1)?.key === action.source);
  if (action.type !== "POP" || !group) return action;
  const { count = 1 } = (action.payload ?? {}) as { readonly count?: number };
  return { ...action, payload: { count: count + group.length - 1 } };
}

/** Keep outgoing screens in place until dismissal; Fabric moves enqueue native pop/push operations. */
export function reconcileStackScreens<T extends { readonly key: string }>(
  previous: readonly T[],
  current: readonly T[],
  completedNativeDismissals: ReadonlySet<string> = new Set(),
): T[] {
  const active = new Set(current.map((route) => route.key));
  const screens = [...current];
  previous.forEach((route, index) => {
    if (!active.has(route.key) && !completedNativeDismissals.has(route.key)) {
      screens.splice(Math.min(index, screens.length), 0, route);
    }
  });
  return screens;
}

export interface DetailScreenKeys {
  /** The Settings page shown beside the list, on a screen that swaps its content. */
  readonly slot: string | undefined;
  /** The native screen of each mounted route that isn't on one named after itself. */
  readonly byRoute: Readonly<Record<string, string>>;
}

export const detailScreenKey = (keys: DetailScreenKeys, routeKey: string): string =>
  keys.byRoute[routeKey] ?? routeKey;

/**
 * Which native screen each detail route is on. A page keeps its screen for as long as it is open:
 * moving it to another would remount it, and unfolding would lose what was typed there. Beside the
 * list, the next Settings page takes over the screen of the one it replaces.
 */
export function nextDetailScreenKeys(
  previous: DetailScreenKeys,
  mounted: ReadonlySet<string>,
  routes: readonly { readonly key: string }[],
  slot: string | undefined,
): DetailScreenKeys {
  const byRoute: Record<string, string> = {};
  const taken = new Set<string>();
  const place = (routeKey: string, screenKey: string) => {
    taken.add(screenKey);
    if (screenKey !== routeKey) byRoute[routeKey] = screenKey;
  };
  for (const { key } of routes) if (mounted.has(key)) place(key, detailScreenKey(previous, key));
  for (const { key } of routes) {
    if (mounted.has(key)) continue;
    let screenKey =
      key === slot && previous.slot !== undefined ? detailScreenKey(previous, previous.slot) : key;
    // A page can come back while another is on the screen it had.
    while (taken.has(screenKey)) screenKey = `${screenKey}+`;
    place(key, screenKey);
  }
  return { slot, byRoute };
}

/** Whether a route is presented over the stack (a sheet or modal) rather than pushed. */
export function isPresentedRoute(options: { readonly presentation?: string } | undefined) {
  const presentation = options?.presentation;
  return presentation !== undefined && presentation !== "card";
}
