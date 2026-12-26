import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useMatches } from "@tanstack/react-router";
import { useState } from "react";

import { isSettingsPage } from "../components/sidebar/mainAppLocation";
import type { ThreadRouteTarget } from "../threadRoutes";
import { useThreadRouteTarget } from "./useThreadRouteTarget";

function threadRouteTargetKey(target: ThreadRouteTarget | null) {
  if (!target) return null;
  return target.kind === "server" ? scopedThreadKey(target.threadRef) : target.draftId;
}

/**
 * The thread Settings was opened from stays the shown one, so leaving Settings finds its scroll,
 * panels and half-written comments as they were.
 */
export function useShownThreadRouteTarget() {
  const routeTarget = useThreadRouteTarget();
  // Read matches, not location, so this agrees with the params useThreadRouteTarget reads.
  const settingsOpen = useMatches({
    select: (matches) => matches.some((match) => isSettingsPage(match.pathname)),
  });
  const [lastTarget, setLastTarget] = useState(routeTarget);
  if (!settingsOpen && threadRouteTargetKey(lastTarget) !== threadRouteTargetKey(routeTarget)) {
    setLastTarget(routeTarget);
  }
  return { shownTarget: settingsOpen ? lastTarget : routeTarget, settingsOpen };
}
