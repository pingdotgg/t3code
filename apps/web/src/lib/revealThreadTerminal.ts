import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import {
  selectThreadRightPanelState,
  useRightPanelStore,
  withoutConversationSurfaces,
} from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { isThreadPoppedOut } from "../threadPopoutStore";
import { closeRightPanel } from "./closeRightPanel";
import { focusTerminalOnNavigation } from "./terminalFocus";

/** `sheetLayout`: whether the window that shows the thread draws its panel as a sheet. */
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
  // The drawer is in the chat column: a maximized panel hides it and a sheet covers it. A pop-out
  // draws no conversation tabs, so a stored panel that holds only those is not in the way.
  const shown = isThreadPoppedOut(threadRef) ? withoutConversationSurfaces(stored) : stored;
  if (shown.isOpen) {
    if (options.sheetLayout) {
      closeRightPanel(
        threadRef,
        shown.surfaces.find((surface) => surface.id === shown.activeSurfaceId) ?? null,
      );
    } else if (shown.maximized) {
      panels.setMaximized(threadRef, false);
    }
  }
  useTerminalUiStateStore.getState().ensureTerminal(threadRef, terminalId, {
    open: true,
    active: true,
  });
  focusTerminalOnNavigation(threadRef, terminalId);
}
