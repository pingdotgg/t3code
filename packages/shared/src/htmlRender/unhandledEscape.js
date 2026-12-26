export function listenForUnhandledEscape(handle) {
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
        handle(event);
      };
      window.addEventListener("keydown", forward);
      setTimeout(() => window.removeEventListener("keydown", forward));
    },
    true,
  );
}
