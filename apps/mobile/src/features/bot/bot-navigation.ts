import { CommonActions, StackActions } from "@react-navigation/native";
import type { NavigationState, PartialState } from "@react-navigation/native";
import type { BotTarget } from "@t3tools/client-runtime/state/bot";
import { isBotThreadId } from "@t3tools/contracts";

import { rootNavigationRef, whenRootNavigationReady } from "../../lib/rootNavigation";

export const BOT_SHADE_ROUTE = "BotShade";

type RouteLike = { readonly name: string; readonly params?: object | undefined };

function botShadeAction(params: { readonly environmentId: string; readonly threadId: string }) {
  // `pop` returns to a shade already under a sheet instead of stacking a second one.
  return CommonActions.navigate({ name: BOT_SHADE_ROUTE, params, pop: true });
}

export function openBotShade(target: BotTarget) {
  whenRootNavigationReady(() =>
    rootNavigationRef.dispatch({
      ...botShadeAction({ environmentId: target.environmentId, threadId: target.threadId }),
      target: rootNavigationRef.getRootState()?.key,
    }),
  );
}

/** Pops the top routes of the root stack, such as the shade with the routes opened over it. */
export function popRootRoutes(count: number) {
  rootNavigationRef.dispatch({
    ...StackActions.pop(count),
    target: rootNavigationRef.getRootState()?.key,
  });
}

function botThreadParams(route: RouteLike | undefined) {
  const params = route?.params as { environmentId?: unknown; threadId?: unknown } | undefined;
  return typeof params?.environmentId === "string" &&
    typeof params.threadId === "string" &&
    isBotThreadId(params.threadId)
    ? { environmentId: params.environmentId, threadId: params.threadId }
    : null;
}

/** Whether `route` is a full thread screen showing the target bot. */
export function showsBotThread(route: RouteLike, target: BotTarget) {
  const params = route.name === "Thread" ? botThreadParams(route) : null;
  return params?.environmentId === target.environmentId && params.threadId === target.threadId;
}

/**
 * A link to a bot thread, such as a notification's, opens the shade instead of a full thread.
 * React Navigation uses this state as is for the launch URL, and passes it to
 * `botShadeLinkAction` for later links.
 */
export function botShadeLinkState(
  state: PartialState<NavigationState> | undefined,
): PartialState<NavigationState> | undefined {
  const route = state?.routes.at(-1);
  const params = route?.name === "Thread" ? botThreadParams(route) : null;
  if (!state || params === null) return state;
  return { ...state, routes: [...state.routes.slice(0, -1), { name: BOT_SHADE_ROUTE, params }] };
}

/** Drops the shade of a linked bot thread over the current screen. */
export function botShadeLinkAction(state: { readonly routes: ReadonlyArray<RouteLike> }) {
  const route = state.routes.at(-1);
  const params = route?.name === BOT_SHADE_ROUTE ? botThreadParams(route) : null;
  return params === null ? null : botShadeAction(params);
}

/** The bot thread's path while the shade is on top, so its notifications count as on screen. */
export function botShadeThreadPath(route: RouteLike | undefined): string | null {
  const params = route?.name === BOT_SHADE_ROUTE ? botThreadParams(route) : null;
  return params === null
    ? null
    : `/threads/${encodeURIComponent(params.environmentId)}/${encodeURIComponent(params.threadId)}`;
}
