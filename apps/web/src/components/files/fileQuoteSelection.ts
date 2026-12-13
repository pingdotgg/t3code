import type { EditorSelection } from "@pierre/diffs/edit";

type FileSelection = {
  start: number;
  end: number;
  line: number;
  lineStart: number;
  lineComment?: () => void;
};
const readers = new WeakMap<
  HTMLElement,
  (root: ShadowRoot, text: string) => FileSelection | undefined
>();
export function registerFileSelection(
  element: HTMLElement,
  read: (root: ShadowRoot, text: string) => FileSelection | undefined,
) {
  readers.set(element, read);
  return () => {
    readers.delete(element);
  };
}
export function readFileSelection(element: HTMLElement, text: string) {
  const surface = element.querySelector<HTMLElement>("[data-file-selection]");
  const root = surface?.querySelector("diffs-container")?.shadowRoot;
  if (!surface || !root) return;
  const span = readers.get(surface)?.(root, text);
  if (!span) return;
  const rows = Array.from(root.querySelectorAll<HTMLElement>("[data-code] [data-line]"));
  const lineCount = text.slice(span.start, span.end).match(/\r\n|\r|\n/g)?.length ?? 0;
  const selected = rows.filter(
    (row) =>
      Number(row.dataset.line) >= span.line && Number(row.dataset.line) <= span.line + lineCount,
  );
  const bounds = surface.querySelector(".file-preview-virtualizer")?.getBoundingClientRect();
  if (!bounds) return;
  const native = element.ownerDocument
    .getSelection()
    ?.getComposedRanges?.({ shadowRoots: [root] })[0];
  const range = element.ownerDocument.createRange();
  if (
    native &&
    native.startContainer.getRootNode() === root &&
    native.endContainer.getRootNode() === root
  ) {
    range.setStart(native.startContainer, native.startOffset);
    range.setEnd(native.endContainer, native.endOffset);
  }
  const overlays = Array.from(root.querySelectorAll("[data-selection-range]"), (node) =>
    node.getBoundingClientRect(),
  );
  const candidates = overlays.length ? overlays : Array.from(range.getClientRects());
  const visible = (
    candidates.length ? candidates : selected.map((row) => row.getBoundingClientRect())
  ).filter(
    (r) =>
      r.width > 0 &&
      r.height > 0 &&
      r.bottom > bounds.top &&
      r.top < bounds.bottom &&
      r.right > bounds.left &&
      r.left < bounds.right,
  );
  if (!visible.length) return;
  const left = Math.min(...visible.map((r) => r.left));
  const top = Math.min(...visible.map((r) => r.top));
  const rect = new DOMRect(
    left,
    top,
    Math.max(...visible.map((r) => r.right)) - left,
    Math.max(...visible.map((r) => r.bottom)) - top,
  );
  return { ...span, rows, selected, rect, bounds, lineCount };
}

export function editorSpan(
  selections: readonly Pick<EditorSelection, "start" | "end">[],
  text: string,
  comment: (start: number, end: number) => void,
): FileSelection | undefined {
  const spans = selections.filter(
    ({ start, end }) => start.line !== end.line || start.character !== end.character,
  );
  const span = spans[0];
  // Never include the unselected gap between two cursors.
  if (!span || spans.length !== 1) return;
  const { start: a, end: b } = span;
  const [first, last] =
    a.line > b.line || (a.line === b.line && a.character > b.character) ? [b, a] : [a, b];
  let lineStart = 0,
    lastStart = 0,
    index = 0;
  if (last.line > 0)
    for (const match of text.matchAll(/\r\n|\r|\n/g)) {
      lastStart = match.index + match[0].length;
      if (++index === first.line) lineStart = lastStart;
      if (index === last.line) break;
    }
  const start = lineStart + first.character,
    end = lastStart + last.character;
  if (index !== last.line || end > text.length || start >= end) return;
  return {
    start,
    end,
    lineStart,
    line: first.line + 1,
    lineComment: () => comment(first.line + 1, last.character === 0 ? last.line : last.line + 1),
  };
}
