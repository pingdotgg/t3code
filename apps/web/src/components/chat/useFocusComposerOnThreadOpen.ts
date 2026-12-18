import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect } from "react";

import { focusAfterThreadSwitch } from "../../threadSwitch";
import { restoreFocusOnThreadEnter } from "../../lib/terminalFocus";

/** Restores thread focus as soon as the composer mounts. */
export function useFocusComposerOnThreadOpen(
  threadRef: ScopedThreadRef | null,
  root: HTMLElement | null,
  enabled: boolean,
  terminalOpen: boolean,
  focusComposer: () => void,
) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores DOM focus on thread entry and after the drawer opens or closes
  useEffect(() => {
    if (!threadRef || !enabled || !root) return;
    return restoreFocusOnThreadEnter(threadRef, {
      root,
      focusComposer: () =>
        focusAfterThreadSwitch(() => {
          if (!root.isConnected || root.closest("[inert]")) return;
          // A widget can take focus between the first frame and the route commit.
          const active = root.ownerDocument.activeElement;
          if (active?.matches("[data-sidebar-row] input, [data-draft-project-trigger]")) return;
          if (
            active?.closest("[data-keybinding-capture], [data-terminal-owner]") &&
            !active.closest("[inert]") &&
            !root.contains(active)
          )
            return;
          focusComposer();
        }),
    });
  }, [
    threadRef,
    root,
    enabled,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Drawer visibility changes also restore focus after explicit open/close actions.
    terminalOpen,
    focusComposer,
  ]);
}
