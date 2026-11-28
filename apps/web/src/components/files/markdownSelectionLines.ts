/**
 * Source lines a selection covers in rendered `ChunkedMarkdown`, whose pieces carry their file
 * offsets. Words gives paragraphs and headings no source positions, so each end of the selection
 * is found by its text: the selected part of one rendered text node is contiguous in the source,
 * and an earlier copy of the same text in the piece picks which source copy it is.
 */
export function markdownSelectionLines(
  range: Range,
  text: string,
): { startLine: number; endLine: number } | null {
  const first = selectedText(range, false);
  const last = selectedText(range, true);
  if (!first || !last) return null;
  let start = sourceOffset(first, "start", text);
  const end = sourceOffset(last, "end", text);
  if (start === null || end === null) return null;
  let endIndex = end - 1;
  while (start < endIndex && /\s/.test(text[start]!)) start += 1;
  while (endIndex > start && /\s/.test(text[endIndex]!)) endIndex -= 1;
  return {
    startLine: text.slice(0, start).split("\n").length,
    endLine: text.slice(0, endIndex).split("\n").length,
  };
}

interface SelectedText {
  readonly node: Text;
  readonly from: number;
  readonly to: number;
}

// Code block headers, copy buttons and icons render text the source does not have.
const CHROME = "[data-thread-find-ignore], [aria-hidden=true], button";

/** The first or last rendered file text node with selected, non-blank text. */
function selectedText(range: Range, last: boolean): SelectedText | null {
  const root = range.commonAncestorContainer;
  const walker = root.ownerDocument!.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let found: SelectedText | null = null;
  for (
    let node =
      root.nodeType === Node.TEXT_NODE ? (root as Text) : (walker.nextNode() as Text | null);
    node;
    node = walker.nextNode() as Text | null
  ) {
    if (
      !range.intersectsNode(node) ||
      node.parentElement?.closest(CHROME) ||
      // A triple click selects up to the start of whatever follows the file.
      !node.parentElement?.closest("[data-chunk-start]")
    ) {
      continue;
    }
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : node.length;
    if (!node.data.slice(from, to).trim()) continue;
    found = { node, from, to };
    if (!last) break;
  }
  return found;
}

function sourceOffset({ node, from, to }: SelectedText, edge: "start" | "end", text: string) {
  const chunk = node.parentElement?.closest<HTMLElement>("[data-chunk-start]");
  if (!chunk) return null;
  const chunkStart = Number(chunk.dataset.chunkStart);
  const chunkEnd = Number(chunk.dataset.chunkEnd);
  const quote = node.data.slice(from, to).trim();
  // Rendering collapses whitespace and drops list and quote markers between wrapped lines.
  const pattern = new RegExp(
    quote
      .split(/\s+/)
      .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(String.raw`[\s>]+`),
    "g",
  );
  let rendered = "";
  const walker = node.ownerDocument.createTreeWalker(chunk, NodeFilter.SHOW_TEXT);
  for (let current = walker.nextNode() as Text | null; current && current !== node;) {
    if (!current.parentElement?.closest(CHROME)) rendered += current.data;
    current = walker.nextNode() as Text | null;
  }
  const copiesBefore = [...`${rendered}${node.data.slice(0, from)}`.matchAll(pattern)].length;
  const matches = [...text.slice(chunkStart, chunkEnd).matchAll(pattern)];
  const match = matches[Math.min(copiesBefore, matches.length - 1)];
  if (!match) return edge === "start" ? chunkStart : chunkEnd;
  return chunkStart + match.index + (edge === "start" ? 0 : match[0].length);
}
