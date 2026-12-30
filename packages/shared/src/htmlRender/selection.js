import { SELECTION_METHOD } from "./protocol.ts";

if (window.parent !== window || window.ReactNativeWebView) {
  let pending = false;
  let shown = false;
  let selected = false;
  let release = null;
  let awaitingRelease = false;
  function report() {
    pending = false;
    const selection = document.getSelection();
    const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
    const text =
      range &&
      !document.activeElement?.matches("input,textarea") &&
      !document.activeElement?.isContentEditable
        ? selection.toString().trim().slice(0, 8001)
        : "";
    const rect = text ? range.getBoundingClientRect() : null;
    send(text, rect);
  }
  function send(text, rect, scrolled = false) {
    // The host keeps its menu open on other empty reports while the menu has the focus.
    shown = !!text || (shown && !scrolled);
    selected = !!text;
    const message = {
      jsonrpc: "2.0",
      method: SELECTION_METHOD,
      params: {
        text,
        left: rect?.left ?? 0,
        right: rect?.right ?? 0,
        top: rect?.top ?? 0,
        bottom: rect?.bottom ?? 0,
        scrolled,
        releaseX: release?.x,
        releaseY: release?.y,
      },
    };
    if (window.parent !== window) window.parent.postMessage(message, "*");
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- React Native accepts a single serialized message.
    else window.ReactNativeWebView.postMessage(JSON.stringify(message));
  }
  function dismiss(scrolled) {
    if (shown) send("", null, scrolled);
  }
  // Neither leaving the frame nor scrolling a nested panel changes the selected range.
  window.addEventListener("blur", () => dismiss(false));
  document.addEventListener("scroll", () => dismiss(true), true);
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && !event.isComposing) dismiss(false);
    },
    true,
  );
  function schedule() {
    if (!pending) requestAnimationFrame(report);
    pending = true;
  }
  function onRelease(event) {
    awaitingRelease = false;
    if (event.button !== 0) return;
    release = event.pointerType === "touch" ? null : { x: event.clientX, y: event.clientY };
    // The host's menu followed the text during the drag and can now be under the cursor.
    if (release && selected) schedule();
  }
  document.addEventListener("selectionchange", () => {
    // Most pages are never selected in, so the release is listened for only once one is.
    if (!awaitingRelease) {
      window.addEventListener("pointerup", onRelease, { capture: true, once: true });
    }
    awaitingRelease = true;
    schedule();
  });
}
