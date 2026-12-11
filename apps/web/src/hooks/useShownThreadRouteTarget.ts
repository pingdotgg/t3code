import { useMatches } from "@tanstack/react-router";
import { useLayoutEffect, useState } from "react";

import {
  getAppModalReturnThreadTarget,
  isAppModalPage,
} from "../components/sidebar/mainAppLocation";
import type { ThreadRouteTarget } from "../threadRoutes";
import { useThreadRouteTarget } from "./useThreadRouteTarget";

const backgroundTargetByInstance = new WeakMap<object, ThreadRouteTarget | null>();

function resolveBackgroundTarget(
  slot: object,
  modalOpen: boolean,
  routeTarget: ThreadRouteTarget | null,
): ThreadRouteTarget | null {
  if (!modalOpen) {
    return routeTarget;
  }
  return backgroundTargetByInstance.has(slot)
    ? (backgroundTargetByInstance.get(slot) ?? null)
    : getAppModalReturnThreadTarget();
}

/** Settings and Usage render over the thread that opened them; that thread stays the shown one. */
export function useShownThreadRouteTarget() {
  const routeTarget = useThreadRouteTarget();
  // Read matches, not location, so this agrees with the params useThreadRouteTarget reads.
  const modalOpen = useMatches({
    select: (matches) => matches.some((match) => isAppModalPage(match.pathname)),
  });
  const [slot] = useState(() => ({}));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records the last non-modal thread target after commit so Settings/Usage overlays keep showing it without mutating module state during render
  useLayoutEffect(() => {
    if (!modalOpen) {
      backgroundTargetByInstance.set(slot, routeTarget);
    }
  }, [modalOpen, routeTarget, slot]);
  const shownTarget = resolveBackgroundTarget(slot, modalOpen, routeTarget);
  return { shownTarget, modalOpen };
}
