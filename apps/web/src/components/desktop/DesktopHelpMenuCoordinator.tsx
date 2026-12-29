import { START_TRIAGE_MENU_ACTION } from "@t3tools/client-runtime/help";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useEffectEvent } from "react";

import { useStartTriage } from "../../hooks/useStartTriage";
import { readEnvironments, readPrimaryEnvironmentId } from "../../state/environments";
import {
  readRouteEnvironmentId,
  resolveTriageTarget,
  supportsTriage,
} from "../../state/triageTarget";
import { resolveThreadRouteTarget } from "../../threadRoutes";

/** Runs "Debug with your agent" from the desktop menu bar. */
export function DesktopHelpMenuCoordinator() {
  const router = useRouter();
  const startTriage = useStartTriage();
  const onMenuAction = useEffectEvent((action: string) => {
    if (action !== START_TRIAGE_MENU_ACTION) return;
    const target = resolveTriageTarget({
      environments: readEnvironments(),
      primary: readPrimaryEnvironmentId(),
      onScreen: readRouteEnvironmentId(
        resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {}),
      ),
    });
    void startTriage(target !== null && supportsTriage(target) ? target.environmentId : null);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the desktop menu bar for the life of the app
  useEffect(() => window.desktopBridge?.onMenuAction(onMenuAction), []);
  return null;
}
