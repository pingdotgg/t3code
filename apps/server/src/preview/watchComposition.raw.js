// oxlint-disable-next-line no-unused-vars -- Chrome evaluates this function in the page.
function watchComposition() {
  // Enough to recognize the place, so a word costs the same in a long document.
  const CONTEXT = 1_000;
  const focused = () => {
    let element = document.activeElement;
    while (element) {
      const inner = (element.shadowRoot || element.contentDocument)?.activeElement;
      if (!inner) break;
      element = inner;
    }
    return element;
  };
  // Editors keep invisible fillers in empty lines, and Chromium swaps no-break and plain spaces.
  const clean = (text) => text.replace(/[\u200b\ufeff]/g, "").replaceAll("\u00a0", " ");
  // The last `room` characters before the caret; null when the field cannot say where that is.
  const beforeCaret = (element, room) => {
    if (element?.matches("input, textarea")) {
      const { value, selectionStart, selectionEnd } = element;
      if (selectionStart === null) return null;
      const text = clean(value.slice(Math.max(0, selectionStart - room), selectionStart));
      return { text, whole: selectionStart <= room, selected: selectionStart !== selectionEnd };
    }
    const selection = element?.isContentEditable && element.ownerDocument.getSelection();
    if (!selection || !selection.rangeCount) return null;
    const { startContainer, startOffset, collapsed } = selection.getRangeAt(0);
    if (!element.contains(startContainer)) return null;
    const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const next = startContainer.childNodes[startOffset];
    let text = "";
    let node = next || startContainer;
    if (startContainer.nodeType === Node.TEXT_NODE)
      text = startContainer.data.slice(0, startOffset);
    else if (!next) {
      while (node.lastChild) node = node.lastChild;
      if (node.nodeType === Node.TEXT_NODE) text = node.data;
    }
    walker.currentNode = node;
    let locked = false;
    while (text.length < room && (node = walker.previousNode())) {
      // Placeholders and mentions are not text the caret can edit.
      if (node.parentElement.closest("[contenteditable]")?.contentEditable === "false")
        locked = true;
      else text = node.data + text;
    }
    return {
      text: clean(text.slice(-room)),
      whole: text.length <= room && !node,
      selected: !collapsed,
      locked,
    };
  };
  const element = focused();
  const start = beforeCaret(element, CONTEXT);
  // Typing replaces a selection, which cancelling the word could not bring back.
  if (!start || start.selected) return null;
  return {
    // What the page kept of `typed`, or null when it cannot be told from the text around it.
    // `seen` is false when the field does not show it; `selected` when a suggestion follows it.
    kept(typed) {
      const now = focused() === element ? beforeCaret(element, CONTEXT + typed.length) : null;
      if (!now) return null;
      const { selected } = now;
      // Code editors type into a hidden field they empty. Nothing before the caret can be lost.
      if (now.text === "") return { text: now.locked ? "" : typed, seen: false, selected };
      const [before, after, word] = [start.text, now.text, clean(typed)].map((text) =>
        text.toLowerCase(),
      );
      let length = after.length - before.length;
      if (start.whole) {
        if (!after.startsWith(before)) length = -1;
      } else {
        length = word.length;
        while (length >= 0 && !after.slice(0, after.length - length).endsWith(before)) length -= 1;
      }
      let kept = length < 0 ? null : after.slice(after.length - length);
      // A page may refuse some of the word, but anything else there is not the word.
      let index = 0;
      for (const unit of word.split("")) if (kept?.[index] === unit) index += 1;
      if (kept === null || index < kept.length) kept = after.endsWith(word) ? word : null;
      if (kept === null) return null;
      // Lowercase can be longer than the text it came from.
      let from = now.text.length;
      while (now.text.slice(from).toLowerCase().length < kept.length) from -= 1;
      return { text: now.text.slice(from), seen: true, selected };
    },
  };
}
