import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const parser = unified().use(remarkParse).use(remarkGfm, { singleTilde: false });
// One after a `/` can only open a strikethrough, never close one, and a path such as `/~me/a.ts`
// links only as written.
const SINGLE_TILDE = /(?<![~/])~(?!~)/g;

/**
 * Escapes single tildes in prose, which GFM can read as a strikethrough (`~/a and (~/b`), for the
 * phones' native Markdown parser, which has no `singleTilde: false`. `~~old~~` still strikes.
 */
export function markdownWithLiteralSingleTildes(markdown: string): string {
  if (markdown.indexOf("~") === markdown.lastIndexOf("~")) return markdown;
  // remark-parse leaves one leading BOM out of its offsets.
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  let result = bom;
  let cursor = 0;
  const visit = (node: Root | RootContent) => {
    if (node.type === "text") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) return;
      const text = source.slice(start, end);
      const escaped = text.replace(SINGLE_TILDE, (tilde, index: number) =>
        /(?<!\\)(?:\\\\)*\\$/.test(text.slice(0, index)) ? tilde : `\\${tilde}`,
      );
      result += source.slice(cursor, start) + escaped;
      cursor = end;
    } else if (
      "children" in node &&
      // A bare URL's label is its address, where a backslash would stay.
      !(node.type === "link" && source[node.position?.start.offset ?? 0] !== "[")
    ) {
      node.children.forEach(visit);
    }
  };
  visit(parser.parse(source));
  return result + source.slice(cursor);
}
