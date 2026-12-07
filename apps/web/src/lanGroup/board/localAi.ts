import type { LanGroupAiRequest, LanGroupPersonalAiState } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

import { splitRequests } from "../ai/personalAi.logic";
import { isLanGroupBrowserPage } from "../browserPage";
import { getLanGroupClient } from "../client/hooks";

/**
 * This machine's AI, for the group page: the jobs it waits for my yes on and my AI settings.
 * Progress cards, the board and the "waiting for you" bar share one subscription; a browser
 * page runs no AI and has none.
 */
let state: LanGroupPersonalAiState | null = null;
const listeners = new Set<() => void>();
let unsubscribe: (() => void) | null = null;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (unsubscribe === null && !isLanGroupBrowserPage()) {
    unsubscribe = getLanGroupClient().subscribePersonalAi((next) => {
      state = next;
      for (const notify of listeners) notify();
    });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && unsubscribe !== null) {
      unsubscribe();
      unsubscribe = null;
      state = null;
    }
  };
}

const read = () => state;

export function useLocalAiState(): LanGroupPersonalAiState | null {
  return useSyncExternalStore(subscribe, read, () => null);
}

const NO_REQUESTS: ReadonlyArray<LanGroupAiRequest> = [];

/** Jobs on this machine that wait for my yes or no. */
export function usePendingAiRequests(): ReadonlyArray<LanGroupAiRequest> {
  const local = useLocalAiState();
  return local === null ? NO_REQUESTS : splitRequests(local.requests).pending;
}
