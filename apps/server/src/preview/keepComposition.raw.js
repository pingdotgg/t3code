(() => {
  // A page that rewrites its field while a viewer composes (an uppercase or masked input) drops
  // the composition and fires no compositionend. Chromium then inserts the next update, and the
  // committed word, after what is already there. Select what the dropped composition left so
  // the next insert replaces it, like the keyboard on the page's own device would.
  let open = null;
  // Chromium reports the caret of an insert over a selection made during its own events as if
  // nothing had been selected. A page that restores the caret after rewriting would keep that.
  let replaced = null;
  // The field the page moved focus to mid-word. The viewer's keyboard still sends the whole
  // word, which is already in the field it left, so this one must not receive it again.
  let stray = null;
  const isField = (target) =>
    target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
  const focused = () => {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active;
  };
  // A rich-text word starts on the element holding the caret, inside the focused editor.
  const holdsFocus = (target) => focused()?.contains(target) ?? false;
  // The word is found by the text around it: a rewrite changes the word's own length (ß becomes
  // SS) and replaces the text nodes a DOM position would point into.
  const start = (target) => {
    if (isField(target)) {
      const value = target.value;
      // Email and number inputs expose no selection: the first letters show where it was.
      if (target.selectionStart === null)
        return { target, value, blind: true, over: String(getSelection()) };
      const after = value.length - target.selectionEnd;
      return { target, value, offset: target.selectionStart, after };
    }
    // Measured once the first letters are in: typing can also remove a collapsed space.
    return target instanceof HTMLElement && target.isContentEditable
      ? { target, around: null, over: String(getSelection()) }
      : null;
  };
  const locate = (now, data) => {
    const { value, over } = open;
    if (value.length > 1_000) return;
    for (let at = Math.min(value.length - over.length, now.length - data.length); at >= 0; at--) {
      if (
        value.startsWith(over, at) &&
        value.slice(0, at) === now.slice(0, at) &&
        value.slice(at + over.length) === now.slice(at + data.length)
      ) {
        open.offset = at;
        open.after = value.length - at - over.length;
        return;
      }
    }
  };
  /** True when `target` still has the text that was around the word, whatever its case. */
  const keeps = (target) => {
    const { value, offset, after } = open;
    if (offset === undefined) return false;
    const now = target.value;
    const end = now.length - after;
    // A page that changes case rewrites the text around the word too, at the same length.
    const same = (a, b) => a.toLowerCase() === b.toLowerCase();
    return (
      end >= offset &&
      same(now.slice(0, offset), value.slice(0, offset)) &&
      same(now.slice(end), value.slice(value.length - after))
    );
  };
  const write = (target, text) => {
    target.select();
    document.execCommand(text ? "insertText" : "delete", false, text);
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
    const { target, value, offset, after, around, blind } = open;
    if (!target.isConnected) return false;
    if (around !== undefined) return selectInEditable(target, around);
    const now = target.value;
    if (keeps(target)) {
      const end = now.length - after;
      if (end === offset) return false;
      if (!blind) {
        target.setSelectionRange(offset, end);
        replaced = { target, at: offset };
        return true;
      }
      // Only the whole value can be selected here, so the word goes and the next one lands at
      // the end; the commit puts it in its place.
      const rest = value.slice(0, offset) + value.slice(value.length - after);
      if (rest) write(target, rest);
      else target.select();
      return !rest;
    }
    if (now === value) return false;
    // The page also changed text outside the word (a phone mask): the word cannot be told
    // apart, so the field goes back to what the page last made of it.
    write(target, value);
    if (!blind) target.setSelectionRange(offset, value.length - after);
    return false;
  };
  /** Puts back the text an emptied word was typed over, selected as it was. */
  const restoreReplaced = ({ target, value, offset, after, around, blind, over, ended }) => {
    if (!holdsFocus(target)) return;
    if (around !== undefined) {
      // Only Chromium's own removal of the word leaves an undo step that brings it back.
      if (over && ended) document.execCommand("undo");
    } else if (blind) {
      if (target.value !== value) write(target, value);
      if (over && over === value) target.select();
    } else {
      const text = value.slice(offset, value.length - after);
      if (!text || target.value.length !== value.length - text.length) return;
      target.setSelectionRange(offset, offset);
      document.execCommand("insertText", false, text);
      target.setSelectionRange(offset, offset + text.length);
    }
  };
  /** True when the page replaced the word's field with this one, holding the same text. */
  const adopts = (target) => {
    if (open.target.isConnected || open.blind || !isField(target) || !keeps(target)) return false;
    open.target = target;
    return true;
  };
  const forget = () => {
    open = null;
    stray = null;
  };
  const hide = (event) => {
    const hidden = stray?.target === event.composedPath()[0];
    if (hidden) event.stopImmediatePropagation();
    return hidden;
  };
  addEventListener(
    "compositionstart",
    (event) => {
      if (!event.isTrusted) return;
      const target = event.composedPath()[0];
      if (!open || open.ended) open = start(target);
      // A second start with no end between them: the page dropped the first.
      else if (open.target === target || adopts(target)) selectDropped();
      else if (!open.left) open = start(target);
      else if (isField(target)) {
        stray = {
          target,
          value: target.value,
          start: target.selectionStart,
          end: target.selectionEnd,
        };
        event.stopImmediatePropagation();
      }
    },
    true,
  );
  addEventListener("compositionupdate", hide, true);
  addEventListener(
    "beforeinput",
    (event) => {
      if (!event.isTrusted) return;
      if (event.inputType !== "insertText") return void hide(event);
      const target = event.composedPath()[0];
      // A live composition commits as insertCompositionText, so this commits a dropped one.
      if (open && open.target !== target && !adopts(target)) {
        // The word stayed in the field the page moved focus from.
        if (open.left) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      } else if (open?.blind && open.after > 0) {
        event.preventDefault();
        const { value, offset, after } = open;
        open = null;
        write(target, value.slice(0, offset) + event.data + value.slice(value.length - after));
      } else if (open) selectDropped();
      forget();
    },
    true,
  );
  addEventListener(
    "input",
    (event) => {
      if (!event.isTrusted) return;
      const target = event.composedPath()[0];
      if (hide(event)) {
        // Setting the value ends the composition, so the page never sees the word here.
        target.value = stray.value;
        if (stray.start !== null) target.setSelectionRange(stray.start, stray.end);
        return;
      }
      const data = event.data ?? "";
      const over = replaced;
      replaced = null;
      if (over?.target === target) {
        const end = over.at + data.length;
        if (!over.text) target.setSelectionRange(end, end);
        else if (over.text.isConnected && end <= over.text.length)
          getSelection().collapse(over.text, end);
      }
      if (event.inputType !== "insertCompositionText" || open?.target !== target) return;
      if (open.around === null) open.around = target.textContent.length - data.length;
      else if (open.blind && open.offset === undefined) locate(target.value, data);
    },
    true,
  );
  addEventListener(
    "compositionend",
    (event) => {
      if (hide(event) || !open) return;
      // Not checked for isTrusted: the ends Chromium fires for these commands are not. The
      // server's call below puts back what an emptied word was typed over.
      if (event.data === "") return void (open.ended = true);
      const word = open;
      // An end because focus left is followed by its focusout before any microtask runs, and
      // the viewer is still typing that word.
      queueMicrotask(() => {
        if (open === word && !word.left) open = null;
      });
    },
    true,
  );
  addEventListener(
    "focusout",
    (event) => {
      if (open && open.target === event.composedPath()[0]) open.left = true;
    },
    true,
  );
  // Anything else the viewer does ends the word; a later insert must not reach back to it.
  for (const type of ["keydown", "pointerdown"]) addEventListener(type, forget, true);
  // Emptying a word fires nothing here when the page dropped its composition, so the server asks.
  globalThis.cancelDroppedComposition = () => {
    const word = open;
    if (word && !word.ended && selectDropped()) document.execCommand("delete");
    forget();
    replaced = null;
    if (word) restoreReplaced(word);
  };
})();
