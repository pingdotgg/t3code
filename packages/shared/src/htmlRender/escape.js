import { KEY_DOWN_METHOD, SCROLL_INTO_VIEW_METHOD } from "./protocol.ts";

if (window.parent !== window) {
  // A frame as tall as its page cannot scroll itself, and an inline page is kept from scrolling
  // its host. The host is told where the page wanted to be, so its full-screen view can follow.
  const scrollIntoView = Element.prototype.scrollIntoView;
  const pixels = (value) => Number.parseFloat(value) || 0;
  Element.prototype.scrollIntoView = function (...args) {
    scrollIntoView.apply(this, args);
    const [value] = args;
    const options =
      value !== null && (typeof value === "object" || typeof value === "function")
        ? value
        : { block: value == null || value ? "start" : "end" };
    const style = getComputedStyle(this);
    const bounds = this.getBoundingClientRect();
    window.parent.postMessage(
      {
        jsonrpc: "2.0",
        method: SCROLL_INTO_VIEW_METHOD,
        params: {
          top: bounds.top - pixels(style.scrollMarginTop),
          bottom: bounds.bottom + pixels(style.scrollMarginBottom),
          left: bounds.left - pixels(style.scrollMarginLeft),
          right: bounds.right + pixels(style.scrollMarginRight),
          block: options.block,
          inline: options.inline,
          behavior: options.behavior,
        },
      },
      "*",
    );
  };
  window.parent.postMessage({ jsonrpc: "2.0", method: SCROLL_INTO_VIEW_METHOD }, "*");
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
