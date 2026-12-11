import type { ScopedThreadRef } from "@t3tools/contracts";
import { type RefObject, useLayoutEffect } from "react";

import { restoreFocusOnThreadEnter } from "../../lib/terminalFocus";

const KEEP_FOCUS_SELECTOR = "[data-sidebar-row] input, [data-draft-project-trigger]";

/** Restores thread focus in the first layout pass after the composer mounts. */
export function useFocusComposerOnThreadOpen(
  threadRef: ScopedThreadRef | null,
  rootRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  terminalOpen: boolean,
  focusComposer: () => void,
) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores DOM focus on thread entry and after the drawer opens or closes
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!threadRef || !enabled || !root) return;
    const ownerWindow = root.ownerDocument.defaultView ?? window;
    let frame: number | undefined;
    const leave = restoreFocusOnThreadEnter(threadRef, {
      root,
      focusComposer: () => {
        // Keep focus on a sidebar rename input or the draft project picker trigger.
        const active = root.ownerDocument.activeElement;
        if (active?.matches(KEEP_FOCUS_SELECTOR)) return;
        // Double-clicking a sidebar row starts rename after focus; defer one frame so it can mount.
        if (active?.closest("[data-sidebar-row]")) {
          frame = ownerWindow.requestAnimationFrame(() => {
            if (root.ownerDocument.activeElement?.matches(KEEP_FOCUS_SELECTOR)) return;
            focusComposer();
          });
          return;
        }
        focusComposer();
      },
    });
    return () => {
      leave();
      if (frame !== undefined) ownerWindow.cancelAnimationFrame(frame);
    };
  }, [
    threadRef,
    rootRef,
    enabled,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Drawer visibility changes also restore focus after explicit open/close actions.
    terminalOpen,
    focusComposer,
  ]);
}
