(() => {
  let keying = false;
  // One entry per copy or cut key, oldest first, so a later key cannot overwrite an unread copy.
  const copies = [];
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
      copies.push({ at: Date.now(), text: "" });
      setTimeout(() => {
        keying = false;
      });
    },
    true,
  );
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
  const record = (text) => {
    const copy = copies.at(-1);
    if (copy) copy.text = String(text ?? "").slice(0, 1024 * 1024);
  };
  // Bubbling back to window picks up text a page handler set instead.
  const replace = (event) => {
    if (keying && event.isTrusted && event.defaultPrevented)
      record(event.clipboardData?.getData("text/plain"));
  };
  // Capturing at window runs before page handlers can stop the event, and
  // before cut removes the selection.
  const snapshot = (event) => {
    if (keying && event.isTrusted) record(selection());
    // Listeners run in the order added; re-adding puts this one after the page's own on window.
    removeEventListener(event.type, replace);
    addEventListener(event.type, replace);
  };
  for (const type of ["copy", "cut"]) addEventListener(type, snapshot, true);
  // A key's copy was keyed between its dispatch and acknowledgement; older copies are stale.
  globalThis.takeCopy = (since, until) => {
    while (copies.length > 0 && copies[0].at < since) copies.shift();
    return copies[0] && copies[0].at <= until ? copies.shift().text : "";
  };
})();
