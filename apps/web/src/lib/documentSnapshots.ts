import type { FileDiffMetadata } from "@pierre/diffs";
import type { CitationRun, CitationSnapshot } from "./citationSnapshots";

// Pierre puts the unified index first, even when displaying split columns.
function unifiedIndex(row: HTMLElement) {
  return Number(row.dataset.lineIndex?.split(",")[0]);
}

function hunkRows(selected: HTMLElement[], diff: FileDiffMetadata) {
  const first = selected[0]!;
  const index = unifiedIndex(first);
  const hunk = diff.hunks.find(
    (h) => index >= h.unifiedLineStart && index < h.unifiedLineStart + h.unifiedLineCount,
  );
  if (!hunk) return selected;
  const root = first.getRootNode() as ShadowRoot;
  const rows = new Map<number, HTMLElement>();
  for (const row of root.querySelectorAll<HTMLElement>("[data-code] [data-line]")) {
    const i = unifiedIndex(row);
    if (i >= hunk.unifiedLineStart && i < hunk.unifiedLineStart + hunk.unifiedLineCount)
      rows.set(i, row);
  }
  // Context is duplicated in split mode. Retain the actual selected nodes.
  for (const row of selected) rows.set(unifiedIndex(row), row);
  return Array.from(rows.values()).sort((a, b) => unifiedIndex(a) - unifiedIndex(b));
}

export function codeSnapshot(
  rows: HTMLElement[],
  selected: HTMLElement[],
  start: number,
  end: number,
  diff?: FileDiffMetadata,
): CitationSnapshot | undefined {
  const first = selected[0]!;
  const last = selected.at(-1)!;
  const context = diff ? hunkRows(selected, diff) : rows;
  const padding = diff ? 40 : 5;
  const visible = context.slice(
    Math.max(0, context.indexOf(first) - padding),
    context.indexOf(last) + padding + 1,
  );
  const marked = new Set(selected);
  const runs: CitationRun[] = [];
  // Reserve space for the selection before copying neighboring lines.
  const cost = (row: HTMLElement) => (row.textContent?.length ?? 0) + (diff ? 3 : 1);
  let remaining = 32_000 - selected.reduce((sum, row) => sum + cost(row), 0);
  if (remaining < 0) return undefined;
  for (const row of visible) {
    if (!marked.has(row)) {
      if (cost(row) > remaining) continue;
      remaining -= cost(row);
    }
    const text = (row.textContent ?? "").replace(/\r?\n$/, "");
    if (diff) {
      const type = row.dataset.lineType;
      if (type === "change-addition") runs.push({ text: "+ ", change: "ins", code: true });
      else if (type === "change-deletion") runs.push({ text: "- ", change: "del", code: true });
      else runs.push({ text: "  ", code: true });
    }
    const from = row === first ? start : 0;
    const to = !marked.has(row) ? 0 : row === last ? end : text.length;
    const walker = row.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    let offset = 0;
    for (let node = walker.nextNode(); node && offset < text.length; node = walker.nextNode()) {
      const style = row.ownerDocument.defaultView!.getComputedStyle(node.parentElement!);
      const limit = Math.min(text.length, offset + (node.textContent?.length ?? 0));
      for (const boundary of [from, to, limit]) {
        const next = Math.min(limit, boundary);
        if (next <= offset) continue;
        runs.push({
          text: text.slice(offset, next),
          code: true,
          color: style.color,
          bold: Number(style.fontWeight) >= 600,
          italic: style.fontStyle === "italic",
          mark: offset >= from && offset < to,
        });
        offset = next;
      }
    }
    if (row !== visible.at(-1))
      runs.push({ text: "\n", code: true, mark: marked.has(row) && row !== last });
  }
  return { runs, viewport: true };
}

export function pdfSnapshot(layer: HTMLElement, range: Range): CitationSnapshot | undefined {
  // PDF.js rotates the text layer separately. Client coordinates already include
  // both transforms, so map them against the painted canvas, not the layer.
  const page = layer.parentElement?.querySelector("canvas");
  if (!page?.width || !page.height) return undefined;
  const bounds = page.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return undefined;
  const rects = Array.from(range.getClientRects()).filter((rect) => rect.width && rect.height);
  if (!rects.length) return undefined;
  const focus = range.getBoundingClientRect();
  const focusY = Math.max(
    0,
    Math.min(1, (focus.top + focus.height / 2 - bounds.top) / bounds.height),
  );
  const copy = layer.ownerDocument.createElement("canvas");
  const ctx = copy.getContext("2d");
  if (!ctx) return undefined;
  // Scanned pages can exceed the local budget even at normal viewing size.
  for (let scale = Math.min(1, 1600 / Math.max(page.width, page.height)); ; scale *= 0.6) {
    copy.width = Math.max(1, Math.round(page.width * scale));
    copy.height = Math.max(1, Math.round(page.height * scale));
    ctx.drawImage(page, 0, 0, copy.width, copy.height);
    ctx.scale(copy.width / bounds.width, copy.height / bounds.height);
    ctx.fillStyle = "rgba(255, 212, 0, 0.46)";
    ctx.globalCompositeOperation = "multiply";
    ctx.beginPath();
    for (const rect of rects)
      ctx.rect(rect.left - bounds.left, rect.top - bounds.top, rect.width, rect.height);
    ctx.fill();
    const image = copy.toDataURL("image/png");
    if (!image.startsWith("data:image/png;base64,")) return undefined;
    if (image.length <= 2_000_000) return { image, focusY };
    if (Math.max(copy.width, copy.height) <= 512) return undefined;
  }
}
