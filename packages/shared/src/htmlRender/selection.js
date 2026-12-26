import { SELECTION_METHOD } from "./protocol.ts";
import { listenForUnhandledEscape } from "./unhandledEscape.js";

if (window.parent !== window || window.ReactNativeWebView) {
  let pending = null;
  let shown = false;
  function report() {
    pending = null;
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
  function send(text, rect) {
    shown = !!text;
    const message = {
      jsonrpc: "2.0",
      method: SELECTION_METHOD,
      params: { text, left: rect?.left ?? 0, top: rect?.top ?? 0, bottom: rect?.bottom ?? 0 },
    };
    if (window.parent !== window) window.parent.postMessage(message, "*");
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- React Native accepts a single serialized message.
    else window.ReactNativeWebView.postMessage(JSON.stringify(message));
  }
  function dismiss() {
    if (shown) send("", null);
  }
  listenForUnhandledEscape(() => {
    if (pending !== null) cancelAnimationFrame(pending);
    pending = null;
    dismiss();
  });
  // Neither leaving the frame nor scrolling a nested panel changes the selected range.
  window.addEventListener("blur", dismiss);
  document.addEventListener("scroll", dismiss, true);
  document.addEventListener("selectionchange", () => {
    pending ??= requestAnimationFrame(report);
  });
}
