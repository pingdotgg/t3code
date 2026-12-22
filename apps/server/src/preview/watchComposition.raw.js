// oxlint-disable-next-line no-unused-vars -- Chrome evaluates this function in the page.
function watchComposition() {
  const focused = () => {
    let element = document.activeElement;
    while (element) {
      const inner = (element.shadowRoot || element.contentDocument)?.activeElement;
      if (!inner) break;
      element = inner;
    }
    return element;
  };
  // The text on each side of the caret; null when the field cannot be read.
  const around = (element) => {
    if (element?.matches("input, textarea")) {
      const { value, selectionStart, selectionEnd } = element;
      // Email and number inputs hide their caret, which is almost always at the end.
      return [
        value.slice(0, selectionStart ?? value.length),
        value.slice(selectionEnd ?? value.length),
      ];
    }
    const selection = element?.isContentEditable && element.ownerDocument.getSelection();
    if (!selection || !selection.rangeCount) return null;
    const caret = selection.getRangeAt(0);
    if (!element.contains(caret.startContainer) || !element.contains(caret.endContainer))
      return null;
    const before = element.ownerDocument.createRange();
    before.setStart(element, 0);
    before.setEnd(caret.startContainer, caret.startOffset);
    const after = element.ownerDocument.createRange();
    after.selectNodeContents(element);
    after.setStart(caret.endContainer, caret.endOffset);
    return [before.toString(), after.toString()];
  };
  // Pages change case, and Chromium swaps no-break and plain spaces around typed text.
  const same = (left, right) =>
    left.replaceAll("\u00a0", " ").toLowerCase() === right.replaceAll("\u00a0", " ").toLowerCase();
  const element = focused();
  const start = around(element);
  if (!start) return null;
  return {
    // What the page kept of `typed`, or null when the text around it is no longer the same.
    // `seen` is false when the field does not show it.
    kept(typed) {
      const now = focused() === element ? around(element) : null;
      if (!now) return null;
      // Code editors type into a hidden field they empty. Nothing before the caret can be lost.
      if (now[0] === "") return { text: typed, seen: false };
      const length = start[0].length;
      return same(now[0].slice(0, length), start[0]) && same(now[1], start[1])
        ? { text: now[0].slice(length), seen: true }
        : null;
    },
  };
}
