import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useRef } from "react";

import { restoreFocusOnThreadEnter } from "../../lib/terminalFocus";

/** Restores thread focus as soon as the composer mounts. */
export function useFocusComposerOnThreadOpen(
  threadRef: ScopedThreadRef | null,
  root: HTMLElement | null,
  enabled: boolean | "split",
  terminalOpen: boolean,
  focusComposer: () => void,
) {
  const wasOpen = useRef(terminalOpen);
  const lastSplitThread = useRef<ScopedThreadRef | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores DOM focus on thread entry and after the drawer opens or closes
  useEffect(() => {
    const drawerClosed = wasOpen.current && !terminalOpen;
    wasOpen.current = terminalOpen;
    if (!threadRef || !enabled || !root) return;
    const restoreComposer = () => {
      // Keep focus on a sidebar rename input or the draft project picker trigger.
      const active = root.ownerDocument.activeElement;
      if (active?.matches("[data-sidebar-row] input, [data-draft-project-trigger]")) return;
      focusComposer();
    };
    if (enabled === "split") {
      const enteredThread = lastSplitThread.current !== threadRef;
      lastSplitThread.current = threadRef;
      // Reactivating a pane on the same thread keeps focus on the clicked control.
      if (enteredThread || drawerClosed) restoreComposer();
      return;
    }
    return restoreFocusOnThreadEnter(threadRef, { root, focusComposer: restoreComposer });
  }, [threadRef, root, enabled, terminalOpen, focusComposer]);
}
