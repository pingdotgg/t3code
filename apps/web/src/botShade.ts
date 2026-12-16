import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { BotTarget } from "@t3tools/client-runtime/state/bot";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { AnyRouter } from "@tanstack/react-router";
import { create } from "zustand";

import { isAppModalPage } from "./components/sidebar/mainAppLocation";
import { botThreadLaunchDefaults } from "./lib/botThread";
import { requestWorkspaceFocus } from "./lib/workspaceFocus";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { botTargetAtom } from "./state/bot";
import { projectEnvironment } from "./state/projects";
import { buildThreadRouteParams, resolveThreadRouteRef } from "./threadRoutes";

export type BotThreadCreationFailure =
  | { readonly kind: "no-model" }
  | { readonly kind: "error"; readonly error: unknown };

interface BotShadeState {
  /** Whether the bot conversation is pulled down over the main pane. It never changes the route. */
  readonly open: boolean;
  /** The bot thread being created on its machine; a failure stays until the next attempt. */
  readonly creation: {
    readonly threadKey: string;
    readonly failure: BotThreadCreationFailure | null;
  } | null;
}

export const useBotShadeStore = create<BotShadeState>(() => ({ open: false, creation: null }));

export const isBotShadeOpen = () => useBotShadeStore.getState().open;

export function closeBotShade(): void {
  useBotShadeStore.setState({ open: false });
}

function routeShowsBot(router: AnyRouter, target: BotTarget): boolean {
  const routeThreadRef = resolveThreadRouteRef(router.state.matches.at(-1)?.params ?? {});
  return (
    routeThreadRef?.environmentId === target.environmentId &&
    routeThreadRef.threadId === target.threadId
  );
}

/**
 * Pulls the shade down. A page that already shows the bot keeps it, and its composer takes focus
 * instead, so the bot never has two chats at once. Settings and Usage cover the main pane, so
 * from there the bot opens as its page. False when no machine offers a bot.
 */
export function openBotShade(router: AnyRouter): boolean {
  const target = appAtomRegistry.get(botTargetAtom);
  if (target === null) return false;
  if (isAppModalPage(router.state.location.pathname)) {
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(target),
    });
  } else if (routeShowsBot(router, target)) {
    requestWorkspaceFocus({ area: "composer" });
  } else {
    useBotShadeStore.setState({ open: true });
  }
  return true;
}

export function toggleBotShade(router: AnyRouter): boolean {
  if (!isBotShadeOpen()) return openBotShade(router);
  closeBotShade();
  return true;
}

/**
 * Going to another page closes the shade, so it never covers the page the user went to. Losing
 * the last bot closes it too, so an open shade always has a bot and the page behind never stays
 * inert under a shade that is not there.
 */
export function startBotShadeTracking(router: AnyRouter): () => void {
  const stopRoute = router.subscribe("onBeforeLoad", ({ pathChanged }) => {
    if (pathChanged) closeBotShade();
  });
  const stopTarget = appAtomRegistry.subscribe(botTargetAtom, (target) => {
    if (target === null) closeBotShade();
  });
  return () => {
    stopRoute();
    stopTarget();
  };
}

/** Creates the bot thread, empty, the first time its shade opens; an attempt under way is kept. */
export function createBotThread(target: BotTarget): void {
  const threadKey = scopedThreadKey({
    environmentId: target.environmentId,
    threadId: target.threadId,
  });
  const current = useBotShadeStore.getState().creation;
  if (current?.threadKey === threadKey && current.failure === null) return;
  const input = botThreadLaunchDefaults(target.environmentId);
  if (input === null) {
    useBotShadeStore.setState({ creation: { threadKey, failure: { kind: "no-model" } } });
    return;
  }
  useBotShadeStore.setState({ creation: { threadKey, failure: null } });
  void runAtomCommand(
    appAtomRegistry,
    projectEnvironment.ensureBotThread,
    { environmentId: target.environmentId, input },
    { reportFailure: false },
  ).then((result) => {
    if (useBotShadeStore.getState().creation?.threadKey !== threadKey) return;
    useBotShadeStore.setState({
      creation:
        result._tag === "Failure" && !isAtomCommandInterrupted(result)
          ? { threadKey, failure: { kind: "error", error: squashAtomCommandFailure(result) } }
          : null,
    });
  });
}
