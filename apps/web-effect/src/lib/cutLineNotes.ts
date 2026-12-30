import { cutLineNoteStart } from "@t3tools/shared/diffCutLines";

// apps/web's cutLineNotes: a withheld file's diff line the server cut short ends in a note,
// "…[N more characters]", which is styled so it does not read as code.

const HIGHLIGHT_NAME = "t3-cut-line-note";

/** Goes in the diff's shadow root, where the highlighted text lives. */
export const CUT_LINES_CSS = `
::highlight(${HIGHLIGHT_NAME}) {
  color: var(--color-warning-foreground);
  background-color: color-mix(in srgb, var(--color-warning) 18%, transparent);
}`;

/**
 * Lines this long render untokenized, one text node each, so a range highlight is the only way
 * to reach the note without the code.
 */
export function markCutLineNotes(fileContainer: HTMLElement): void {
  const root = fileContainer.shadowRoot;
  // A thread pop-out shows the diff in another window, whose highlights are its own.
  const doc = fileContainer.ownerDocument;
  const view = doc.defaultView;
  const registry = view?.CSS.highlights;
  if (root === null || !registry || !view?.Highlight) return;
  let highlight = registry.get(HIGHLIGHT_NAME);
  if (highlight === undefined) {
    highlight = new view.Highlight();
    registry.set(HIGHLIGHT_NAME, highlight);
  }
  const marked = new Set<Node>();
  // A range over a removed row collapses onto the row's parent rather than disconnecting.
  for (const range of highlight) {
    if (range.collapsed || !range.startContainer.isConnected) highlight.delete(range);
    else marked.add(range.startContainer);
  }
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text !== null; text = walker.nextNode()) {
    if (marked.has(text)) continue;
    const value = text.nodeValue ?? "";
    const noteStart = cutLineNoteStart(value);
    if (noteStart === null) continue;
    const range = doc.createRange();
    range.setStart(text, noteStart);
    range.setEnd(text, value.length);
    highlight.add(range);
    marked.add(text);
  }
}
