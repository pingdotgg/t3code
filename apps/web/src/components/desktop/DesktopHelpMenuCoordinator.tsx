import { START_TRIAGE_MENU_ACTION, START_TRIAGE_PARAM } from "@t3tools/client-runtime/help";
import { useRouter } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import { useEffect, useEffectEvent } from "react";

import { useStartTriage } from "../../hooks/useStartTriage";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironments, readPrimaryEnvironmentId } from "../../state/environments";
import {
  readRouteEnvironmentId,
  resolveTriageTarget,
  triageEnvironmentIdsAtom,
  triageLaunchReadyAtom,
} from "../../state/triageTarget";
import { waitForAtomValue } from "../../state/waitForAtomValue";
import { resolveThreadRouteTarget } from "../../threadRoutes";
import { toastManager } from "../ui/toast";

const LAUNCH_CONNECT_TIMEOUT_MS = 15_000;

/** Runs "Debug with your agent" from the desktop menu bar. */
export function DesktopHelpMenuCoordinator() {
  const m = useMessages();
  const router = useRouter();
  const startTriage = useStartTriage();
  const start = () => {
    const canTriage = appAtomRegistry.get(triageEnvironmentIdsAtom);
    const target = resolveTriageTarget({
      environments: readEnvironments(),
      canTriage,
      primary: readPrimaryEnvironmentId(),
      onScreen: readRouteEnvironmentId(
        resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {}),
      ),
    });
    void startTriage(
      target !== null && canTriage.includes(target.environmentId) ? target.environmentId : null,
    );
  };
  const onMenuAction = useEffectEvent((action: string) => {
    if (action === START_TRIAGE_MENU_ACTION) start();
  });
  const startOnceConnected = useEffectEvent(async () => {
    const toastId = toastManager.add({
      type: "loading",
      title: m(msg("Starting triage…")),
      timeout: 0,
    });
    await waitForAtomValue({
      registry: appAtomRegistry,
      atom: triageLaunchReadyAtom,
      predicate: (ready) => ready,
      timeoutMs: LAUNCH_CONNECT_TIMEOUT_MS,
    });
    toastManager.close(toastId);
    // Pages that open by themselves replace the window's first entry. One the user picked adds to it.
    if (!router.history.canGoBack()) start();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- takes the request a window was opened for from its address, then subscribes to the desktop menu bar for the life of the app
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.has(START_TRIAGE_PARAM)) {
      url.searchParams.delete(START_TRIAGE_PARAM);
      window.history.replaceState(window.history.state, "", url);
      void startOnceConnected();
    }
    return window.desktopBridge?.onMenuAction(onMenuAction);
  }, []);
  return null;
}
