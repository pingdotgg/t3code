import { KEY_DOWN_METHOD, NEEDS_KEYBOARD_METHOD } from "./protocol.ts";

if (window.parent !== window) {
  // Only the page can tell that a field in it already has the focus.
  if (!document.hasFocus() && (document.activeElement ?? document.body) === document.body) {
    window.parent.postMessage({ jsonrpc: "2.0", method: NEEDS_KEYBOARD_METHOD }, "*");
  }
  window.addEventListener(
    "keydown",
    (event) => {
      if (
        !event.isTrusted ||
        event.key !== "Escape" ||
        event.isComposing ||
        event.repeat ||
        document.fullscreenElement ||
        document.querySelector(":modal")
      )
        return;
      // Register during capture to run after the page's existing bubble listeners.
      const forward = (bubbled) => {
        if (bubbled !== event || event.defaultPrevented || event.cancelBubble) return;
        window.parent.postMessage(
          {
            jsonrpc: "2.0",
            method: KEY_DOWN_METHOD,
            params: { key: event.key, code: event.code },
          },
          "*",
        );
      };
      window.addEventListener("keydown", forward);
      setTimeout(() => window.removeEventListener("keydown", forward));
    },
    true,
  );
}
