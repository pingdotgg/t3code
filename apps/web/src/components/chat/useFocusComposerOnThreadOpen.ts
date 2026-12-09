import type { ScopedThreadRef } from "@t3tools/contracts";
import { useLayoutEffect } from "react";

import { restoreFocusOnThreadEnter } from "../../lib/terminalFocus";

/** Restores thread focus before paint, deferring a frame only from sidebar rows. */
export function useFocusComposerOnThreadOpen(
  threadRef: ScopedThreadRef | null,
  root: HTMLElement | null,
  enabled: boolean,
  terminalOpen: boolean,
  focusComposer: () => void,
) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores DOM focus on thread entry and after the drawer opens or closes
  useLayoutEffect(() => {
    if (!threadRef || !enabled || !root) return;
    const ownerWindow = root.ownerDocument.defaultView ?? window;
    let frame: number | undefined;
    const leave = restoreFocusOnThreadEnter(threadRef, {
      root,
      focusComposer: () => {
        // Keep focus on a sidebar rename input or the draft project picker trigger.
        const active = root.ownerDocument.activeElement;
        if (active?.matches("[data-sidebar-row] input, [data-draft-project-trigger]")) return;
        // Double-clicking a sidebar row starts rename after focus; defer one frame so it can mount.
        if (active?.closest("[data-sidebar-row]")) {
          frame = ownerWindow.requestAnimationFrame(() => {
            const nextActive = root.ownerDocument.activeElement;
            if (nextActive?.matches("[data-sidebar-row] input, [data-draft-project-trigger]")) {
              return;
            }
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
    root,
    enabled,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Drawer visibility changes also restore focus after explicit open/close actions.
    terminalOpen,
    focusComposer,
  ]);
}
