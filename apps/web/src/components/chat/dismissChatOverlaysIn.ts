import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";

import { useRightPanelStore } from "../../rightPanelStore";
import { threadPopoutWindow } from "../../threadPopoutStore";
import { retainChatOverlays } from "./threadOverlayRetention";

/**
 * For an action that moves the cursor to the message box in `view`, behind any open overlay.
 * Apart from `threadOverlayRetention`, which many modules load and must not pull in the panel store.
 */
export function dismissChatOverlaysIn(view: Window) {
  retainChatOverlays((key) => {
    const threadRef = parseScopedThreadKey(key);
    if (threadRef === null) return false;
    if ((threadPopoutWindow(threadRef) ?? window) !== view) return true;
    // A link clicked in the overlay may still be looking up its file; it must not reopen this.
    useRightPanelStore.getState().markUserAction(threadRef);
    return false;
  });
}
