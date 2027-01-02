(() => {
  let keying = false;
  let clickedAt = -Infinity;
  // One entry per copy or cut key, oldest first, so a later key cannot overwrite an unread copy.
  const keyCopies = [];
  let clickCopy = null;
  let pending = null;
  // Match the copy and cut keys tracked by ServerBrowser, including native Shift+Delete.
  addEventListener(
    "keydown",
    (event) => {
      if (!event.isTrusted || event.altKey) return;
      const key = event.key.toLowerCase();
      const shortcut = event.ctrlKey !== event.metaKey && (key === "c" || key === "x");
      const shiftDelete =
        event.key === "Delete" && event.shiftKey && !event.ctrlKey && !event.metaKey;
      if (!shortcut && !shiftDelete) return;
      keying = true;
      keyCopies.push({ at: Date.now(), text: "" });
      setTimeout(() => {
        keying = false;
      });
    },
    true,
  );
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
    addEventListener(
      type,
      (event) => {
        if (event.isTrusted && event.button === 0) clickedAt = performance.now();
      },
      true,
    );
  }
  const canClickCopy = () =>
    performance.now() - clickedAt < __clickCopyMs__ || navigator.userActivation?.isActive === true;
  const selection = () => {
    let field = document.activeElement;
    while (field?.shadowRoot?.activeElement) field = field.shadowRoot.activeElement;
    if (
      (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) &&
      field.selectionStart !== null
    )
      return field.value.slice(field.selectionStart, field.selectionEnd ?? field.selectionStart);
    return String(document.getSelection() ?? "");
  };
  const record = (copy, text) => {
    if (copy) copy.text = String(text ?? "").slice(0, 1024 * 1024);
  };
  const settle = () => {
    if (!pending) return;
    if (pending.event.defaultPrevented) record(pending.copy, pending.data ?? "");
    pending = null;
  };
  // Capturing at window runs before page handlers can stop the event, and
  // before cut removes the selection.
  const snapshot = (event) => {
    if (!event.isTrusted) return;
    settle();
    if (!keying && !canClickCopy()) return;
    const copy = keying ? keyCopies.at(-1) : (clickCopy = { at: Date.now(), text: "" });
    pending = { event, copy, data: undefined };
    record(copy, selection());
    setTimeout(settle);
  };
  for (const type of ["copy", "cut"]) {
    addEventListener(type, snapshot, true);
  }
  addEventListener(
    "__dataEvent__",
    (event) => {
      if (pending && pending.event.eventPhase !== 0 && typeof event.detail === "string")
        pending.data = event.detail;
    },
    true,
  );
  addEventListener(
    "__writeEvent__",
    (event) => {
      if (!keying && canClickCopy() && typeof event.detail === "string") {
        clickCopy = { at: Date.now(), text: "" };
        record(clickCopy, event.detail);
      }
    },
    true,
  );
  // Copies made before since are stale. A key's copy was made between its dispatch and
  // acknowledgement (until). A click's read takes only what was copied before it started.
  globalThis.takeCopy = (click, since, until) => {
    settle();
    let copy = null;
    if (click) {
      if (clickCopy && clickCopy.at < until) [copy, clickCopy] = [clickCopy, null];
    } else {
      while (keyCopies.length > 0 && keyCopies[0].at < since) keyCopies.shift();
      if (keyCopies[0] && keyCopies[0].at <= until) copy = keyCopies.shift();
    }
    const text = copy && copy.at >= since ? copy.text : "";
    return { text, host: URL.canParse(globalThis.origin) ? new URL(globalThis.origin).host : "" };
  };
})();
