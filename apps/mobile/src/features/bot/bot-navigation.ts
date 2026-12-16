import { CommonActions, StackActions } from "@react-navigation/native";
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

/** Closes the shade together with the routes opened over it. */
export function closeBotShade(routesFromShade: number) {
  rootNavigationRef.dispatch({
    ...StackActions.pop(routesFromShade),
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

/** A link to a bot thread, such as a notification's, drops the shade over the current screen. */
export function botShadeLinkAction(state: { readonly routes: ReadonlyArray<RouteLike> }) {
  const route = state.routes.at(-1);
  const params = route?.name === "Thread" ? botThreadParams(route) : null;
  return params === null ? null : botShadeAction(params);
}

/** The bot thread's path while the shade is on top, so its notifications count as on screen. */
export function botShadeThreadPath(route: RouteLike | undefined): string | null {
  const params = route?.name === BOT_SHADE_ROUTE ? botThreadParams(route) : null;
  return params === null
    ? null
    : `/threads/${encodeURIComponent(params.environmentId)}/${encodeURIComponent(params.threadId)}`;
}
