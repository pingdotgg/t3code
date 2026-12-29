import { cutLineNoteStart } from "@t3tools/shared/diffCutLines";

const HIGHLIGHT_NAME = "t3-cut-line-note";

const highlightsByWindow = new WeakMap<Window, Highlight>();

/**
 * Styles cut-line notes so they do not read as code. Lines this long render untokenized, one
 * text node each, so a range highlight is the only way to reach the note without the code.
 */
export function markCutLineNotes(fileContainer: HTMLElement): void {
  const root = fileContainer.shadowRoot;
  if (root === null) return;
  const doc = fileContainer.ownerDocument;
  const view = doc.defaultView;
  if (!view || !("CSS" in view) || !view.CSS?.highlights || typeof view.Highlight !== "function") {
    return;
  }
  let highlight = highlightsByWindow.get(view);
  if (highlight === undefined) {
    highlight = new view.Highlight();
    highlightsByWindow.set(view, highlight);
  }
  if (view.CSS.highlights.get(HIGHLIGHT_NAME) !== highlight) {
    view.CSS.highlights.set(HIGHLIGHT_NAME, highlight);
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
