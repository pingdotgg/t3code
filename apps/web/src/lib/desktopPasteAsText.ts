import type { DesktopBridge } from "@t3tools/contracts";

export const DESKTOP_PASTE_AS_TEXT_EVENT = "t3:paste-as-text";
const pasteAsTextUntil = new WeakMap<EventTarget, number>();

export function consumeDesktopPasteAsText(target: EventTarget | null): boolean {
  if (!target) return false;
  const until = pasteAsTextUntil.get(target);
  pasteAsTextUntil.delete(target);
  return until !== undefined && Date.now() <= until;
}

/**
 * Arm composer paste handling before Electron delivers the native clipboard event. The event
 * bubbles from the focused element, so a composer can listen on its own form or on `target`.
 */
export function installDesktopPasteAsText(
  bridge: Pick<DesktopBridge, "onMenuAction" | "pasteAsText"> | undefined,
  target: EventTarget,
): (() => void) | undefined {
  return bridge?.onMenuAction((action) => {
    if (action !== "paste-as-text") return;
    const focused = document.activeElement ?? target;
    // Portaled pickers may forward the paste to a different editor.
    pasteAsTextUntil.set(focused, Date.now() + 1_000);
    focused.dispatchEvent(new Event(DESKTOP_PASTE_AS_TEXT_EVENT, { bubbles: true }));
    void bridge.pasteAsText();
  });
}
