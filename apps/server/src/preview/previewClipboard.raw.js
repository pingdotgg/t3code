(() => {
  let keying = false;
  // One entry per copy or cut key, oldest first, so a later key cannot overwrite an unread copy.
  const copies = [];
  // The same Ctrl or Cmd + C or X that editingCommand sends as copy or cut.
  const shortcutKey = (event) => {
    const key = event.key.toLowerCase();
    if (/^[a-z]$/.test(key)) return key;
    const latinLetterSymbols = { KeyQ: "'", KeyW: ",", KeyE: ".", KeyZ: ";", KeyM: "," };
    const typesCharacter =
      (event.key.length === 1 && latinLetterSymbols[event.code] !== key) || event.key === "Dead";
    if (!typesCharacter || !/^Key[A-Z]$/.test(event.code)) return key;
    return event.code.slice(3).toLowerCase();
  };
  addEventListener(
    "keydown",
    (event) => {
      if (!event.isTrusted || event.altKey || event.ctrlKey === event.metaKey) return;
      const key = shortcutKey(event);
      if (key !== "c" && key !== "x") return;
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
  // Capturing at window runs before page handlers can stop the event, and
  // before cut removes the selection.
  const snapshot = (event) => {
    if (keying && event.isTrusted) record(selection());
  };
  // Bubbling back to window picks up text a page handler set instead.
  const replace = (event) => {
    if (keying && event.isTrusted && event.defaultPrevented)
      record(event.clipboardData?.getData("text/plain"));
  };
  for (const type of ["copy", "cut"]) {
    addEventListener(type, snapshot, true);
    addEventListener(type, replace);
  }
  // A key's copy was keyed between its dispatch and acknowledgement; older copies are stale.
  globalThis.takeCopy = (since, until) => {
    while (copies.length > 0 && copies[0].at < since) copies.shift();
    return copies[0] && copies[0].at <= until ? copies.shift().text : "";
  };
})();
