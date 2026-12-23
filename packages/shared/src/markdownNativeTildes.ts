import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { nativeMathRanges } from "./markdownNativeAutolinks.ts";

const parser = unified().use(remarkParse).use(remarkGfm);

// A `~` on its own. One after a backslash is an escape, which already renders as text.
const SINGLE_TILDE = /(?<![~\\])~(?!~)/g;
const TWO_SINGLE_TILDES = /(?<![~\\])~(?!~)[\s\S]*?[^~\\]~(?!~)/;

/**
 * Writes the single tildes of prose as `&#126;`: md4c, which the mobile apps render with, strikes
 * the text between two of them (`10~20ms, 80~90%`) as GitHub does, and chat strikes only `~~`.
 * A backslash escape would show after a Windows path, whose backslashes md4c keeps. Code, link
 * destinations and, with `math`, formulas would show the entity, so their tildes stay.
 */
export function markdownWithLiteralTildes(
  markdown: string,
  math: boolean,
  parse: (markdown: string) => Root = parser.parse.bind(parser),
): string {
  if (!TWO_SINGLE_TILDES.test(markdown)) return markdown;
  // remark-parse leaves one leading BOM out of its offsets.
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  const parts: string[] = [bom];
  let cursor = 0;

  const escapeBlock = (block: RootContent) => {
    const start = block.position?.start.offset;
    const end = block.position?.end.offset;
    if (start === undefined || end === undefined) return;
    const text = source.slice(start, end);
    if (!TWO_SINGLE_TILDES.test(text)) return;
    const verbatim = math ? nativeMathRanges(text) : [];
    const keep = (from: number | undefined, to: number | undefined) => {
      if (from !== undefined && to !== undefined) verbatim.push([from - start, to - start]);
    };
    const visit = (node: RootContent) => {
      const from = node.position?.start.offset;
      const to = node.position?.end.offset;
      if (
        node.type === "link" ||
        (node.type === "linkReference" && node.referenceType === "full")
      ) {
        const labelStart = node.children[0]?.position?.start.offset;
        const labelEnd = node.children.at(-1)?.position?.end.offset;
        // `<url>` and bare URLs are their own label.
        if (from !== undefined && labelEnd !== undefined && source[from] === "[") {
          keep(from, labelStart);
          keep(labelEnd, to);
          node.children.forEach(visit);
        } else keep(from, to);
      } else if ("children" in node && node.type !== "linkReference") node.children.forEach(visit);
      // md4c draws what is left of inline HTML as text.
      else if (node.type !== "text" && node.type !== "html") keep(from, to);
    };
    if ("children" in block) block.children.forEach(visit);
    for (const { index } of text.matchAll(SINGLE_TILDE)) {
      if (verbatim.some(([from, to]) => index >= from && index < to)) continue;
      parts.push(source.slice(cursor, start + index), "&#126;");
      cursor = start + index + 1;
    }
  };
  const visitBlocks = (node: Root | RootContent) => {
    if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell")
      escapeBlock(node);
    // md4c reads a code span across a cell's `|`, where remark ends the cell and sees prose.
    else if (node.type === "tableRow" && splitsCodeSpan(node)) return;
    else if ("children" in node) node.children.forEach(visitBlocks);
  };
  const splitsCodeSpan = (node: RootContent): boolean =>
    node.type === "text"
      ? node.value.includes("`")
      : "children" in node && node.children.some(splitsCodeSpan);
  visitBlocks(parse(markdown));
  return parts.join("") + source.slice(cursor);
}
