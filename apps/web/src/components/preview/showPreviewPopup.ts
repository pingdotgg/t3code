import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { browserMiniPlayerSource, usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import { setActivePreviewTab, whenPreviewTabKnown } from "~/previewStateStore";
import { startPanelOpen, useRightPanelStore } from "~/rightPanelStore";

export function showPreviewPopup(
  threadRef: ScopedThreadRef,
  popupTabId: string,
  from: "panel" | "floating",
): void {
  const openPanel = startPanelOpen();
  whenPreviewTabKnown(threadRef, popupTabId, () => {
    setActivePreviewTab(threadRef, popupTabId);
    if (from === "floating") {
      usePreviewMiniPlayerStore.getState().open(threadRef, browserMiniPlayerSource(popupTabId));
    } else {
      openPanel(() => useRightPanelStore.getState().openBrowser(threadRef, popupTabId));
    }
  });
}
