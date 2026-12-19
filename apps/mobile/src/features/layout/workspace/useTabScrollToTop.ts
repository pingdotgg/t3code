import { useEffect, useEffectEvent } from "react";

import { useWorkspaceTabControls } from "./WorkspaceTabsContext";
import type { WorkspaceTab } from "./workspace-tabs-state";

/** Runs `scrollToTop` when the tab bar asks this tab's list for its top. */
export function useTabScrollToTop(tab: WorkspaceTab, scrollToTop: () => void, enabled = true) {
  const subscribe = useWorkspaceTabControls()?.onScrollToTopRequest;
  const onRequest = useEffectEvent(scrollToTop);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to tab bar re-taps, which arrive outside React
  useEffect(
    () => (enabled ? subscribe?.(tab, () => onRequest()) : undefined),
    [enabled, subscribe, tab],
  );
}
