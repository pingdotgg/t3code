type NavigationRouteState = {
  readonly index: number;
  readonly routes: ReadonlyArray<{ readonly key: string }>;
};

/** True when a delayed callback still belongs to the route currently on top. */
export function isCurrentNavigationRoute(
  state: NavigationRouteState | undefined,
  routeKey: string,
): boolean {
  return state?.routes[state.index]?.key === routeKey;
}
