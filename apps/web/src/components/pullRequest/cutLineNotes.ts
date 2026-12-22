import { cutLineNoteStart } from "@t3tools/shared/diffCutLines";

const HIGHLIGHT_NAME = "t3-cut-line-note";

export function pruneCutLineNotes(doc: Document) {
  const registry = doc.defaultView?.CSS.highlights;
  const highlight = registry?.get(HIGHLIGHT_NAME);
  if (!highlight) return;
  // A range over a removed row collapses onto the row's parent rather than disconnecting.
  for (const range of highlight) {
    if (range.collapsed || !range.startContainer.isConnected) highlight.delete(range);
  }
  if (highlight.size === 0) registry?.delete(HIGHLIGHT_NAME);
}

/**
 * Styles cut-line notes so they do not read as code. Lines this long render untokenized, one
 * text node each, so a range highlight is the only way to reach the note without the code.
 */
export function markCutLineNotes(fileContainer: HTMLElement): void {
  const doc = fileContainer.ownerDocument;
  pruneCutLineNotes(doc);
  const root = fileContainer.shadowRoot;
  const view = doc.defaultView;
  const registry = view?.CSS.highlights;
  if (!root || !view?.Highlight || !registry || !fileContainer.hasAttribute("data-cut-lines"))
    return;
  let highlight = registry.get(HIGHLIGHT_NAME);
  const marked = new Set(Array.from(highlight ?? [], (range) => range.startContainer));
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text !== null; text = walker.nextNode()) {
    if (marked.has(text)) continue;
    const value = text.nodeValue ?? "";
    const noteStart = cutLineNoteStart(value);
    if (noteStart === null) continue;
    if (!highlight) {
      highlight = new view.Highlight();
      registry.set(HIGHLIGHT_NAME, highlight);
    }
    const range = doc.createRange();
    range.setStart(text, noteStart);
    range.setEnd(text, value.length);
    highlight.add(range);
    marked.add(text);
  }
}
