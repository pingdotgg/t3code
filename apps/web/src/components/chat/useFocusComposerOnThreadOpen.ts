import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect } from "react";

import { restoreFocusOnThreadEnter } from "../../lib/terminalFocus";

let pendingComposerFocusThreadKey: string | null = null;

/** Requests composer focus once when `threadRef` mounts, even on a coarse pointer. */
export function requestComposerFocusOnThreadOpen(threadRef: ScopedThreadRef): void {
  pendingComposerFocusThreadKey = scopedThreadKey(threadRef);
}

/** Restores thread focus as soon as the composer mounts. */
export function useFocusComposerOnThreadOpen(
  threadRef: ScopedThreadRef | null,
  root: HTMLElement | null,
  enabled: boolean,
  terminalOpen: boolean,
  focusComposer: () => void,
  autoFocusEnabled = true,
) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores DOM focus on thread entry and after the drawer opens or closes
  useEffect(() => {
    if (!threadRef || !enabled || !root) return;
    const requested = pendingComposerFocusThreadKey === scopedThreadKey(threadRef);
    if (requested) pendingComposerFocusThreadKey = null;
    return restoreFocusOnThreadEnter(threadRef, {
      root,
      preferComposer: requested,
      focusComposer: () => {
        if (!autoFocusEnabled && !requested) return;
        // Keep focus on a sidebar rename input or the draft project picker trigger.
        const active = root.ownerDocument.activeElement;
        if (!requested && active?.matches("[data-sidebar-row] input, [data-draft-project-trigger]"))
          return;
        focusComposer();
      },
    });
  }, [
    threadRef,
    root,
    enabled,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Drawer visibility changes also restore focus after explicit open/close actions.
    terminalOpen,
    focusComposer,
    autoFocusEnabled,
  ]);
}
