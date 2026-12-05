import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified, type Processor } from "unified";

const parser = unified()
  .use(remarkParse)
  .use(remarkGfm, { singleTilde: false })
  .use(remarkMath, { singleDollarTextMath: true })
  // GFM's text pass re-links bare URLs and emails as nodes without positions; without it they
  // stay in positioned text, where `LINKED_WORD` leaves them alone.
  .use(function (this: Processor) {
    for (const extension of (this.data().fromMarkdownExtensions ?? []).flat()) {
      delete extension.transforms;
    }
  })
  .freeze();

// A backslash inside a bare URL or email would end the link the native parser makes of it.
const LINKED_WORD = /@|:\/\/|^www\./i;

function hasLoneTilde(text: string): boolean {
  for (let index = text.indexOf("~"); index !== -1; index = text.indexOf("~", index + 1)) {
    if (text[index - 1] !== "~" && text[index + 1] !== "~") return true;
  }
  return false;
}

/**
 * Chat Markdown for a parser that always reads GFM's `~one~` as strikethrough (md4c, in the
 * mobile clients): every single `~` in prose is escaped, so ranges and paths like `1~3` and `~/a`
 * show as written and only `~~two~~` strikes, as chat renders on web. Code, math, link
 * destinations and bare URLs are left as they are.
 */
export function markdownWithLiteralSingleTildes(markdown: string): string {
  if (!hasLoneTilde(markdown)) return markdown;
  // remark-parse omits one initial BOM from its source offsets.
  const bom = markdown.startsWith("\uFEFF") ? 1 : 0;
  const source = markdown.slice(bom);
  const offsets: number[] = [];
  const visit = (node: Root | RootContent) => {
    if (node.type === "text") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) return;
      for (const word of source.slice(start, end).matchAll(/\S+/g)) {
        if (LINKED_WORD.test(word[0])) continue;
        let escaped = false;
        for (let index = 0; index < word[0].length; index += 1) {
          const character = word[0][index];
          const offset = start + word.index + index;
          if (
            character === "~" &&
            !escaped &&
            source[offset - 1] !== "~" &&
            source[offset + 1] !== "~"
          ) {
            offsets.push(offset);
          }
          escaped = character === "\\" && !escaped;
        }
      }
      return;
    }
    // A reference's label is its identifier, and an autolink's text is its destination.
    if (node.type === "linkReference") return;
    if (node.type === "link" && source[node.position?.start.offset ?? -1] !== "[") return;
    if ("children" in node) node.children.forEach(visit);
  };
  visit(parser.parse(source));
  if (offsets.length === 0) return markdown;
  let result = markdown.slice(0, bom);
  let cursor = 0;
  for (const offset of offsets) {
    result += `${source.slice(cursor, offset)}\\`;
    cursor = offset;
  }
  return result + source.slice(cursor);
}
