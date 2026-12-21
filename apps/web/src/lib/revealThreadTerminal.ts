import type { ScopedThreadRef } from "@t3tools/contracts";

import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { focusTerminalOnNavigation } from "./terminalFocus";

export function revealThreadTerminal(
  threadRef: ScopedThreadRef,
  terminalId: string,
  options: { sheetLayout: boolean },
) {
  const panels = useRightPanelStore.getState();
  const panelState = selectThreadRightPanelState(panels.byThreadKey, threadRef);
  const surface = panelState.surfaces.find(
    (surface) => surface.kind === "terminal" && surface.terminalIds.includes(terminalId),
  );
  if (surface) {
    panels.activateTerminal(threadRef, surface.id, terminalId);
    panels.activateSurface(threadRef, surface.id);
    focusTerminalOnNavigation(threadRef, terminalId);
    return;
  }
  // The drawer sits under the panel: a maximized panel covers it, and a sheet's backdrop blocks it.
  if (panelState.maximized) panels.setMaximized(threadRef, false);
  if (options.sheetLayout && panelState.isOpen) panels.close(threadRef);
  useTerminalUiStateStore.getState().ensureTerminal(threadRef, terminalId, {
    open: true,
    active: true,
  });
  focusTerminalOnNavigation(threadRef, terminalId);
}
