import type { DesktopBridge } from "@t3tools/contracts/ipc";

import { focusedThreadPopout } from "../threadPopoutStore";

export const DESKTOP_PASTE_AS_TEXT_EVENT = "t3:paste-as-text";

/**
 * Arm composer paste handling before Electron delivers the native clipboard event. The event
 * bubbles from the focused element, so a composer can listen on its own form or on `target`.
 *
 * The menu belongs to the whole app, and this page also draws the thread pop-outs. The window
 * that has the keyboard is armed, and the desktop app pastes in that window only.
 */
export function installDesktopPasteAsText(
  bridge: Pick<DesktopBridge, "onMenuAction" | "pasteAsText"> | undefined,
  target: EventTarget,
): (() => void) | undefined {
  return bridge?.onMenuAction((action) => {
    if (action !== "paste-as-text") return;
    const popout = focusedThreadPopout();
    const focused = popout
      ? (popout.window.document.activeElement ?? popout.window)
      : (document.activeElement ?? target);
    focused.dispatchEvent(new Event(DESKTOP_PASTE_AS_TEXT_EVENT, { bubbles: true }));
    void bridge.pasteAsText(popout?.name);
  });
}
