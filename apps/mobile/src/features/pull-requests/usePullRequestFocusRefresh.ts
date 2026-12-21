import { RegistryContext } from "@effect/atom-react";
import { useFocusEffect } from "@react-navigation/native";
import { use, useCallback } from "react";

import { composerPullRequests } from "../../state/pull-requests";

/**
 * Re-reads the pull request when its screen gains focus. A screen that mounts it unread or stale
 * is reading it already; a refresh on top would cancel that read and pay the host twice.
 */
export function usePullRequestFocusRefresh(
  target: Parameters<typeof composerPullRequests.detail>[0],
) {
  const registry = use(RegistryContext);
  const detail = composerPullRequests.detail(target);
  useFocusEffect(
    useCallback(() => {
      if (!registry.get(detail).waiting) registry.refresh(detail);
    }, [detail, registry]),
  );
}
