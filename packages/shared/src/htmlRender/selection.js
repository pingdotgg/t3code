import { SELECTION_METHOD } from "./protocol.ts";

if (window.parent !== window || window.ReactNativeWebView) {
  let pending = false;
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
    const message = {
      jsonrpc: "2.0",
      method: SELECTION_METHOD,
      params: { text, left: rect?.left ?? 0, top: rect?.top ?? 0, bottom: rect?.bottom ?? 0 },
    };
    if (window.parent !== window) window.parent.postMessage(message, "*");
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- React Native accepts a single serialized message.
    else window.ReactNativeWebView.postMessage(JSON.stringify(message));
  }
  document.addEventListener("selectionchange", () => {
    if (!pending) requestAnimationFrame(report);
    pending = true;
  });
}
