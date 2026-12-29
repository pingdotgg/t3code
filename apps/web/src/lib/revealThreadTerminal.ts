import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import {
  selectThreadRightPanelState,
  useRightPanelStore,
  withoutConversationSurfaces,
} from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { isThreadPoppedOut, threadPopoutWindow } from "../threadPopoutStore";
import { closeRightPanel } from "./closeRightPanel";
import { focusTerminalOnNavigation } from "./terminalFocus";

/**
 * Moves the panel off the terminal drawer, and says whether it was in the way. The drawer is in the
 * chat column: a maximized panel hides it and a sheet covers it.
 * `sheetLayout`: whether the window that shows the thread draws its panel as a sheet.
 */
export function uncoverTerminalDrawer(
  threadRef: ScopedThreadRef,
  options: { readonly sheetLayout: boolean },
): boolean {
  const panels = useRightPanelStore.getState();
  const stored = selectThreadRightPanelState(panels.byThreadKey, threadRef);
  // A pop-out draws no conversation tabs, so a stored panel that holds only those is not in the way.
  const shown = isThreadPoppedOut(threadRef) ? withoutConversationSurfaces(stored) : stored;
  if (!shown.isOpen) return false;
  if (options.sheetLayout) {
    closeRightPanel(
      threadRef,
      shown.surfaces.find((surface) => surface.id === shown.activeSurfaceId) ?? null,
    );
    return true;
  }
  if (!shown.maximized) return false;
  panels.setMaximized(threadRef, false);
  return true;
}

export function revealThreadTerminal(
  threadRef: ScopedThreadRef,
  terminalId: string,
  options: { readonly sheetLayout: boolean },
) {
  const panels = useRightPanelStore.getState();
  const surface = selectThreadRightPanelState(panels.byThreadKey, threadRef).surfaces.find(
    (surface) => surface.kind === "terminal" && surface.terminalIds.includes(terminalId),
  );
  const doc =
    threadPopoutWindow(threadRef)?.document ??
    (typeof document !== "undefined" ? document : undefined);
  if (surface) {
    panels.activateTerminal(threadRef, surface.id, terminalId);
    panels.activateSurface(threadRef, surface.id);
    focusTerminalOnNavigation(threadRef, terminalId, doc);
    return;
  }
  uncoverTerminalDrawer(threadRef, options);
  useTerminalUiStateStore.getState().ensureTerminal(threadRef, terminalId, {
    open: true,
    active: true,
  });
  focusTerminalOnNavigation(threadRef, terminalId, doc);
}
