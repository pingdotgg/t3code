import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useMatches } from "@tanstack/react-router";
import { useState } from "react";

import {
  getAppModalReturnCoordinatorProjectKey,
  getAppModalReturnThreadTarget,
  isAppModalPage,
  resolveCoordinatorRouteProjectKey,
} from "../components/sidebar/mainAppLocation";
import type { ThreadRouteTarget } from "../threadRoutes";
import { useThreadRouteTarget } from "./useThreadRouteTarget";

function threadRouteTargetKey(target: ThreadRouteTarget | null) {
  if (!target) return null;
  return target.kind === "server" ? scopedThreadKey(target.threadRef) : target.draftId;
}

/** Settings and Usage render over the thread or coordinator hub that opened them. */
export function useShownThreadRouteTarget() {
  const routeTarget = useThreadRouteTarget();
  // Read matches, not location, so this agrees with the params useThreadRouteTarget reads.
  const modalOpen = useMatches({
    select: (matches) => matches.some((match) => isAppModalPage(match.pathname)),
  });
  const routeCoordinatorProjectKey = useMatches({
    select: (matches) => resolveCoordinatorRouteProjectKey(matches),
  });
  const [backgroundTarget, setBackgroundTarget] = useState(() =>
    modalOpen ? getAppModalReturnThreadTarget() : routeTarget,
  );
  if (!modalOpen && threadRouteTargetKey(backgroundTarget) !== threadRouteTargetKey(routeTarget)) {
    setBackgroundTarget(routeTarget);
  }
  const [backgroundCoordinatorProjectKey, setBackgroundCoordinatorProjectKey] = useState(() =>
    modalOpen ? getAppModalReturnCoordinatorProjectKey() : routeCoordinatorProjectKey,
  );
  if (!modalOpen && backgroundCoordinatorProjectKey !== routeCoordinatorProjectKey) {
    setBackgroundCoordinatorProjectKey(routeCoordinatorProjectKey);
  }
  return {
    shownTarget: modalOpen ? backgroundTarget : routeTarget,
    shownCoordinatorProjectKey: modalOpen
      ? backgroundCoordinatorProjectKey
      : routeCoordinatorProjectKey,
    modalOpen,
  };
}
