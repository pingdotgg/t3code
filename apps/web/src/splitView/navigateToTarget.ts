import type { useNavigate } from "@tanstack/react-router";

import {
  buildDraftThreadRouteParams,
  buildThreadRouteParams,
  type ThreadRouteTarget,
} from "../threadRoutes";

export function navigateToTarget(
  navigate: ReturnType<typeof useNavigate>,
  target: ThreadRouteTarget,
  options?: { replace?: boolean },
) {
  const replace = options?.replace === true;
  return target.kind === "server"
    ? navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(target.threadRef),
        replace,
      })
    : navigate({
        to: "/draft/$draftId",
        params: buildDraftThreadRouteParams(target.draftId),
        replace,
      });
}
