import { KEY_DOWN_METHOD, SCROLL_INTO_VIEW_METHOD } from "./protocol.ts";

if (window.parent !== window) {
  // Contained scrolling stops at the frame's viewport, and full screen scrolls in the host around
  // the frame. The host gets where the target ended up and scrolls the rest of the way.
  const scrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function (value) {
    scrollIntoView.call(this, value);
    const { top, left, width, height } = this.getBoundingClientRect();
    const options =
      value !== null && typeof value === "object"
        ? value
        : { block: value == null || value ? "start" : "end" };
    window.parent.postMessage(
      {
        jsonrpc: "2.0",
        method: SCROLL_INTO_VIEW_METHOD,
        params: {
          top,
          left,
          width,
          height,
          block: options.block,
          inline: options.inline,
          behavior: options.behavior,
        },
      },
      "*",
    );
  };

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
