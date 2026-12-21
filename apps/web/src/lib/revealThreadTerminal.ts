import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { usePopoutStore } from "../popout/popoutStore";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { closeRightPanel } from "./closeRightPanel";
import { focusTerminalOnNavigation } from "./terminalFocus";

export function revealThreadTerminal(
  threadRef: ScopedThreadRef,
  terminalId: string,
  options: { readonly sheetLayout: boolean },
) {
  const panels = useRightPanelStore.getState();
  const stored = selectThreadRightPanelState(panels.byThreadKey, threadRef);
  const surface = stored.surfaces.find(
    (surface) => surface.kind === "terminal" && surface.terminalIds.includes(terminalId),
  );
  if (surface) {
    panels.activateTerminal(threadRef, surface.id, terminalId);
    panels.activateSurface(threadRef, surface.id);
    focusTerminalOnNavigation(threadRef, terminalId);
    return;
  }
  // The drawer is in the chat column: a maximized panel hides it and a sheet covers it. An
  // unpinned window follows the thread, so a panel or drawer drawn there is not in the way.
  const { rightPanel, terminalDrawer } = usePopoutStore.getState();
  const inOwnWindow = [rightPanel, terminalDrawer].some(
    ({ open, pinnedRef }) =>
      open && (pinnedRef === null || scopedThreadKey(pinnedRef) === scopedThreadKey(threadRef)),
  );
  if (stored.isOpen && !inOwnWindow) {
    if (options.sheetLayout) {
      closeRightPanel(
        threadRef,
        stored.surfaces.find((surface) => surface.id === stored.activeSurfaceId) ?? null,
      );
    } else if (stored.maximized) {
      panels.setMaximized(threadRef, false);
    }
  }
  useTerminalUiStateStore.getState().ensureTerminal(threadRef, terminalId, {
    open: true,
    active: true,
  });
  focusTerminalOnNavigation(threadRef, terminalId);
}
