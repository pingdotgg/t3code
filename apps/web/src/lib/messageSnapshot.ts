import { ASSISTANT_CITATION_MAX_TEXT_LENGTH, type AssistantCitation } from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { EXCLUDED_SELECTOR } from "./assistantTextSelection";
import { cardSnapshot } from "./cardSnapshot";
import {
  stageSnapshot,
  type CitationRun,
  type CitationTable,
  type CitationSnapshot,
} from "./citationSnapshots";

export function stageMessage(citation: AssistantCitation, root: HTMLElement, range: Range) {
  if (citation.source?.kind === "tool" || citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH)
    return citation;
  try {
    const region =
      range.startContainer.parentElement?.closest<HTMLElement>("[data-citation-region]");
    const scope =
      citation.source?.region && region && region.contains(range.endContainer) ? region : root;
    const context = scope.matches("ins,del")
      ? (scope.closest<HTMLElement>("[role=group]") ?? scope)
      : scope;
    const snapshot =
      (citation.source?.kind === "card" ? cardSnapshot(root, range) : null) ??
      excerpt(context, range);
    if (snapshot) stageSnapshot(citation, snapshot);
  } catch {
    /* A detached source must not prevent quoting. */
  }
  return citation;
}

// Build passive text runs, never clone DOM, URLs, styles, or event handlers from the source.
export function excerpt(root: HTMLElement, range: Range): CitationSnapshot | null {
  if (!(range.startContainer instanceof Text) || !(range.endContainer instanceof Text)) return null;
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  walker.currentNode = range.startContainer;
  let before = range.startOffset;
  const radius = 320;
  while (before < radius && walker.previousNode()) before += (walker.currentNode as Text).length;
  let after = radius;
  let phase: "before" | "quote" | "after" = "before";
  let previousBlock: Element | null = null;
  const runs: CitationRun[] = [];
  const tables: CitationTable[] = [];
  let previousTable: HTMLTableElement | null = null;
  let previousRow: Element | null = null;
  do {
    const node = walker.currentNode as Text;
    const parent = node.parentElement!;
    const first = node === range.startContainer;
    const last = node === range.endContainer;
    if (first) phase = "quote";
    const start = first ? range.startOffset : 0;
    const end = last ? range.endOffset : node.length;
    let from = Math.max(0, before - radius);
    let to = Math.min(node.length, (last ? end : 0) + after);
    if (splitsSurrogatePair(node.data, from)) from++;
    if (splitsSurrogatePair(node.data, to)) to--;
    const visible =
      !parent.closest(`${EXCLUDED_SELECTOR}, [data-markdown-math], .sr-only`) &&
      parent.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    if (!visible && phase === "quote") return null;
    if (visible) {
      const block = parent.closest("p, li, div, pre, tr, h1, h2, h3, h4, h5, h6, blockquote");
      const heading = parent.closest("strong, b, h1, h2, h3, h4, h5, h6");
      const code = parent.closest("code, pre, kbd");
      const change = parent.closest("ins,del")?.localName;
      const push = (text: string, mark = false) => {
        if (!text) return;
        runs.push({
          text,
          mark,
          bold: !!heading,
          code: !!code,
          italic: !!parent.closest("em,i"),
          ...(change === "ins" || change === "del" ? { change } : {}),
        });
      };
      if (previousBlock && previousBlock !== block) push("\n");
      const runStart = runs.length;
      if (phase === "before" || first) push(node.data.slice(from, first ? start : node.length));
      if (phase === "quote") push(node.data.slice(start, end), true);
      if (last || phase === "after") push(node.data.slice(last ? end : 0, to));
      const cell = parent.closest<HTMLTableCellElement>("td,th");
      const table = cell?.closest("table");
      if (cell && table && root.contains(table) && runs.length > runStart) {
        if (previousTable !== table) {
          tables.push({ start: runStart, end: runs.length, rows: [] });
          previousTable = table;
        }
        const grid = tables.at(-1)!;
        grid.end = runs.length;
        if (previousRow !== cell.parentElement) {
          grid.rows.push([]);
          previousRow = cell.parentElement;
        }
        const row = grid.rows.at(-1)!;
        const align = cell.style.textAlign || cell.align;
        const header = cell.localName === "th";
        const column = cell.cellIndex;
        while (row.length <= column) {
          row.push({
            start: runStart,
            end: runStart,
            header,
            align: align === "right" || align === "center" || align === "left" ? align : "start",
          });
        }
        row[column]!.end = runs.length;
      }
      previousBlock = block;
    }
    before -= node.length;
    if (last) phase = "after";
    if (phase === "after") after -= node.length - (last ? end : 0);
  } while (after > 0 && walker.nextNode());
  return tables.length ? { runs, tables } : { runs };
}
