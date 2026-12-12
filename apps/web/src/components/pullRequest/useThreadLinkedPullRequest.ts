import { type ScopedThreadRef, type ThreadLinkedPullRequest } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useEffect, useRef } from "react";
import {
  selectActiveRightPanelSurface,
  useRightPanelStore,
  withPullRequestUrlHost,
} from "../../rightPanelStore";

export function useThreadLinkedPullRequest(
  serverThreadRef: ScopedThreadRef | null,
  persisted: ThreadLinkedPullRequest | null,
) {
  const threadKey = serverThreadRef === null ? null : scopedThreadKey(serverThreadRef);
  const previousLinkRef = useRef({ threadKey, persisted });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retargets the open right panel when the server replaces its link
  useEffect(() => {
    const previous = previousLinkRef.current;
    previousLinkRef.current = { threadKey, persisted };
    if (
      serverThreadRef === null ||
      previous.threadKey !== threadKey ||
      previous.persisted === null ||
      persisted === null ||
      (previous.persisted.projectId === persisted.projectId &&
        previous.persisted.repository.toLowerCase() === persisted.repository.toLowerCase() &&
        previous.persisted.number === persisted.number)
    ) {
      return;
    }
    const panels = useRightPanelStore.getState();
    const openSurface = selectActiveRightPanelSurface(panels.byThreadKey, serverThreadRef);
    if (
      openSurface?.kind === "pull-request" &&
      openSurface.projectId === previous.persisted.projectId &&
      openSurface.repository.toLowerCase() === previous.persisted.repository.toLowerCase() &&
      openSurface.number === previous.persisted.number
    ) {
      panels.openPullRequest(serverThreadRef, withPullRequestUrlHost(persisted));
    }
  }, [persisted, serverThreadRef, threadKey]);

  return {
    linked: persisted,
    linkedKey: persisted
      ? JSON.stringify([persisted.projectId, persisted.repository, persisted.number])
      : null,
    hasDetail: persisted !== null,
  };
}
