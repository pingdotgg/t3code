import { CommonActions } from "@react-navigation/native";
import type { NavigationState, PartialState } from "@react-navigation/native";
import type { BotTarget } from "@t3tools/client-runtime/state/bot";
import { isBotThreadId } from "@t3tools/contracts";

import { rootNavigationRef, whenRootNavigationReady } from "../../lib/rootNavigation";

export const BOT_SHEET_ROUTE = "BotSheet";

type RouteLike = { readonly name: string; readonly params?: object | undefined };

function botSheetAction(params: { readonly environmentId: string; readonly threadId: string }) {
  // `pop` returns to a sheet already under another sheet instead of stacking a second one.
  return CommonActions.navigate({ name: BOT_SHEET_ROUTE, params, pop: true });
}

export function openBotSheet(target: BotTarget) {
  whenRootNavigationReady(() =>
    rootNavigationRef.dispatch({
      ...botSheetAction({ environmentId: target.environmentId, threadId: target.threadId }),
      target: rootNavigationRef.getRootState()?.key,
    }),
  );
}

function botThreadParams(route: RouteLike | undefined) {
  const params = route?.params as { environmentId?: unknown; threadId?: unknown } | undefined;
  return typeof params?.environmentId === "string" &&
    typeof params.threadId === "string" &&
    isBotThreadId(params.threadId)
    ? { environmentId: params.environmentId, threadId: params.threadId }
    : null;
}

/**
 * A link to a bot thread, such as a notification's, opens the sheet instead of a full thread.
 * React Navigation uses this state as is for the launch URL, and passes it to
 * `botSheetLinkAction` for later links.
 */
export function botSheetLinkState(
  state: PartialState<NavigationState> | undefined,
): PartialState<NavigationState> | undefined {
  const route = state?.routes.at(-1);
  const params = route?.name === "Thread" ? botThreadParams(route) : null;
  if (!state || params === null) return state;
  return { ...state, routes: [...state.routes.slice(0, -1), { name: BOT_SHEET_ROUTE, params }] };
}

/** Slides the sheet of a linked bot thread up over the current screen. */
export function botSheetLinkAction(state: { readonly routes: ReadonlyArray<RouteLike> }) {
  const route = state.routes.at(-1);
  const params = route?.name === BOT_SHEET_ROUTE ? botThreadParams(route) : null;
  return params === null ? null : botSheetAction(params);
}

/** The bot thread's path while the sheet is on top, so its notifications count as on screen. */
export function botSheetThreadPath(route: RouteLike | undefined): string | null {
  const params = route?.name === BOT_SHEET_ROUTE ? botThreadParams(route) : null;
  return params === null
    ? null
    : `/threads/${encodeURIComponent(params.environmentId)}/${encodeURIComponent(params.threadId)}`;
}
