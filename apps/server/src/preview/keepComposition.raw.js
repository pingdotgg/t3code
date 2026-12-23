(() => {
  // A page that rewrites its field while a viewer composes (an uppercase or masked input) drops
  // the composition and fires no compositionend. Chromium then inserts the next update, and the
  // committed word, after what is already there. Select what the dropped composition left so
  // the next insert replaces it, like the keyboard on the page's own device would.
  let open = null;
  // Chromium reports the caret of an insert over a selection made during its own events as if
  // nothing had been selected. A page that restores the caret after rewriting would keep that.
  let replaced = null;
  // The word is found by the text around it: a rewrite changes the word's own length (ß becomes
  // SS) and replaces the text nodes a DOM position would point into.
  const start = (target) => {
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      const value = target.value;
      // Email and number inputs expose no selection, so only their whole value can be put back.
      if (target.selectionStart === null) return { target, value };
      const after = value.length - target.selectionEnd;
      return { target, value, offset: target.selectionStart, after };
    }
    // Measured once the first letters are in: typing can also remove a collapsed space.
    return target instanceof HTMLElement && target.isContentEditable
      ? { target, around: null }
      : null;
  };
  const selectInEditable = (target, around) => {
    const selection = getSelection();
    const left = around === null ? 0 : target.textContent.length - around;
    if (!selection.isCollapsed || !target.contains(selection.focusNode) || left <= 0) return false;
    const before = document.createRange();
    before.setStart(target, 0);
    before.setEnd(selection.focusNode, selection.focusOffset);
    let skip = String(before).length - left;
    if (skip < 0) return false;
    const texts = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
    for (let text = texts.nextNode(); text; text = texts.nextNode()) {
      if (skip <= text.length) {
        selection.setBaseAndExtent(text, skip, selection.focusNode, selection.focusOffset);
        replaced = { target, text, at: skip };
        return true;
      }
      skip -= text.length;
    }
    return false;
  };
  /** True when what the dropped composition left is selected, for the next insert to replace. */
  const selectDropped = () => {
    const { target, value, offset, after, around } = open;
    if (!target.isConnected) return false;
    if (around !== undefined) return selectInEditable(target, around);
    const now = target.value;
    if (offset === undefined) {
      if (now === value) return false;
    } else {
      const end = now.length - after;
      // A page that changes case rewrites the text around the word too, at the same length.
      const same = (a, b) => a.toLowerCase() === b.toLowerCase();
      const kept =
        same(now.slice(0, offset), value.slice(0, offset)) &&
        same(now.slice(end), value.slice(value.length - after));
      if (kept) {
        // Nothing between them: the page kept none of the word.
        if (end <= offset) return false;
        target.setSelectionRange(offset, end);
        replaced = { target, at: offset };
        return true;
      }
    }
    // The page also changed text outside the word (a phone mask), or the field has no selection:
    // the word cannot be told apart, so the field goes back to what the page last made of it.
    target.select();
    document.execCommand(value ? "insertText" : "delete", false, value);
    if (offset !== undefined) target.setSelectionRange(offset, value.length - after);
    return false;
  };
  const forget = () => {
    open = null;
  };
  addEventListener(
    "compositionstart",
    (event) => {
      if (!event.isTrusted) return;
      const target = event.composedPath()[0];
      // A second start with no end between them: the page dropped the first.
      if (open?.target === target) selectDropped();
      else open = start(target);
    },
    true,
  );
  addEventListener(
    "beforeinput",
    (event) => {
      if (!event.isTrusted || event.inputType !== "insertText") return;
      // A live composition commits as insertCompositionText, so this commits a dropped one.
      if (open?.target === event.composedPath()[0]) selectDropped();
      open = null;
    },
    true,
  );
  addEventListener(
    "input",
    (event) => {
      if (!event.isTrusted) return;
      const target = event.composedPath()[0];
      const data = event.data ?? "";
      const over = replaced;
      replaced = null;
      if (over?.target === target) {
        const end = over.at + data.length;
        if (!over.text) target.setSelectionRange(end, end);
        else if (over.text.isConnected && end <= over.text.length)
          getSelection().collapse(over.text, end);
      }
      if (event.inputType !== "insertCompositionText") return;
      if (open?.around !== null || open.target !== target) return;
      open.around = target.textContent.length - data.length;
    },
    true,
  );
  addEventListener("compositionend", forget, true);
  // Anything else the viewer does ends the word; a later insert must not reach back to it.
  for (const type of ["keydown", "pointerdown", "focusout"]) addEventListener(type, forget, true);
  // Cancelling a dropped composition fires no event here, so the server asks.
  globalThis.cancelDroppedComposition = () => {
    if (open && selectDropped()) document.execCommand("delete");
    open = null;
    replaced = null;
  };
})();
