import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

// md4c and nitro's Android renderer start tables only at a paragraph start; GFM also starts one
// right under a line of text. The mobile apps write the blank line those renderers need.

const parser = unified().use(remarkParse).use(remarkGfm).freeze();

// A delimiter row such as `|---|:--:|`, possibly inside a blockquote or list item.
function isTableDelimiterRow(line: string): boolean {
  if (!line.includes("-")) return false;
  const row = line.replace(/^[ \t>]+/, "").trim();
  return row
    .replace(/^\||\|$/g, "")
    .split("|")
    .every((cell) => /^:?-+:?$/.test(cell.trim()));
}

/** Where the last possible table right under a line of text has its delimiter row end, else 0. */
export function lastTableUnderTextEnd(markdown: string): number {
  if (!markdown.includes("|")) return 0;
  let last = 0;
  let aboveHeader = "";
  let header = "";
  for (const match of markdown.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/g)) {
    const line = match[1]!;
    if (/[^\s>]/.test(aboveHeader) && isTableDelimiterRow(line)) last = match.index + line.length;
    aboveHeader = header;
    header = line;
  }
  return last;
}

/** The edit that puts a blank line before `node` when it is a table right under `previous`. */
export function tableBreakEdit(
  previous: RootContent | undefined,
  node: RootContent,
  source: string,
): { readonly start: number; readonly end: number; readonly content: string } | null {
  const start = node.position?.start;
  if (
    node.type !== "table" ||
    previous?.type !== "paragraph" ||
    start?.offset === undefined ||
    previous.position?.end.line !== start.line - 1
  )
    return null;
  let lineStart = start.offset;
  while (lineStart > 0 && !/[\r\n]/.test(source[lineStart - 1]!)) lineStart -= 1;
  // Replace only the container prefix, leaving cell edits disjoint from the table break.
  const [, header = "", , ending = "\n", markers = ""] =
    /^([ \t>]*)([^\r\n]*)(\r\n|\r|\n)([ \t>]*)/.exec(source.slice(lineStart)) ?? [];
  return {
    start: lineStart,
    end: lineStart + header.length,
    content: `${markers.trimEnd()}${ending}${markers}`,
  };
}

// The rows after a delimiter row change nothing above it, so a growing table is not parsed again
// until a row that looks like one (`| - | - |`).
let lastBreaks: { readonly head: string; readonly separated: string } | null = null;

/** Separates each table from the line of text right above it. */
export function markdownWithTableBreaks(markdown: string): string {
  const end = lastTableUnderTextEnd(markdown);
  if (end === 0) return markdown;
  const head = markdown.slice(0, end);
  if (lastBreaks?.head !== head) lastBreaks = { head, separated: separateTables(head) };
  return lastBreaks.separated + markdown.slice(end);
}

function separateTables(markdown: string): string {
  // The parser leaves a byte order mark out of its offsets.
  const source = markdown.replace(/^\uFEFF/, "");
  let out = markdown.slice(0, markdown.length - source.length);
  let cursor = 0;
  const visit = (node: Root | RootContent) => {
    if (!("children" in node)) return;
    node.children.forEach((child, index) => {
      const edit = tableBreakEdit(node.children[index - 1], child, source);
      if (edit) {
        out += source.slice(cursor, edit.start) + edit.content;
        cursor = edit.end;
      }
      visit(child);
    });
  };
  visit(parser.parse(markdown));
  return out + source.slice(cursor);
}
