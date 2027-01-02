import { HELP_MENU_PARAM, type HelpTopic, helpMenuTopic } from "@t3tools/client-runtime/help";
import { useRouter } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import { useEffect, useEffectEvent } from "react";

import { useStartHelp } from "../../hooks/useStartHelp";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironments, readPrimaryEnvironmentId } from "../../state/environments";
import {
  helpEnvironmentIdsAtom,
  readRouteEnvironmentId,
  resolveHelpTarget,
  helpLaunchReadyAtom,
} from "../../state/triageTarget";
import { waitForAtomValue } from "../../state/waitForAtomValue";
import { resolveThreadRouteTarget } from "../../threadRoutes";
import { toastManager } from "../ui/toast";

const LAUNCH_CONNECT_TIMEOUT_MS = 15_000;

/** Starts help threads from the desktop menu bar. */
export function DesktopHelpMenuCoordinator() {
  const m = useMessages();
  const router = useRouter();
  const startHelp = useStartHelp();
  const start = (topic: HelpTopic) => {
    const { environmentId } = resolveHelpTarget({
      environments: readEnvironments(),
      eligible: appAtomRegistry.get(helpEnvironmentIdsAtom(topic)),
      primary: readPrimaryEnvironmentId(),
      onScreen: readRouteEnvironmentId(
        resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {}),
      ),
    });
    void startHelp(environmentId, topic);
  };
  const onMenuAction = useEffectEvent((action: string) => {
    const topic = helpMenuTopic(action);
    if (topic) start(topic);
  });
  const startOnceConnected = useEffectEvent(async (topic: HelpTopic) => {
    const toastId = toastManager.add({
      type: "loading",
      title: topic === "triage" ? m(msg("Starting triage…")) : m(msg("Starting a new thread…")),
      timeout: 0,
    });
    await waitForAtomValue({
      registry: appAtomRegistry,
      atom: helpLaunchReadyAtom(topic),
      predicate: (ready) => ready,
      timeoutMs: LAUNCH_CONNECT_TIMEOUT_MS,
    });
    toastManager.close(toastId);
    // Pages that open by themselves replace the window's first entry. One the user picked adds to it.
    if (!router.history.canGoBack()) start(topic);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- takes the request a window was opened for from its address, then subscribes to the desktop menu bar for the life of the app
  useEffect(() => {
    const url = new URL(window.location.href);
    const topic = helpMenuTopic(url.searchParams.get(HELP_MENU_PARAM));
    if (topic) {
      url.searchParams.delete(HELP_MENU_PARAM);
      window.history.replaceState(window.history.state, "", url);
      void startOnceConnected(topic);
    }
    return window.desktopBridge?.onMenuAction(onMenuAction);
  }, []);
  return null;
}
