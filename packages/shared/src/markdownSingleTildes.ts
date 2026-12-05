import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified } from "unified";

// Math nodes stay untouched: `\~` means something else in TeX.
const parser = unified()
  .use(remarkParse)
  .use(remarkGfm, { singleTilde: false })
  .use(remarkMath, { singleDollarTextMath: true })
  .freeze();

const LONE_TILDE = /(?<!~)~(?!~)/;
const LONE_TILDE_RUNS = /(?<!~)~(?!~)/g;

/**
 * Escapes each lone `~` in prose as `\~`, for renderers whose GitHub dialect strikes `~one~`
 * (mobile's native parser). Chat reads `1~3月` and `~/a` as text; `~~two~~` still strikes.
 * Code, math, HTML and bare URLs keep their source.
 */
export function markdownWithLiteralSingleTildes(markdown: string): string {
  if (!LONE_TILDE.test(markdown)) return markdown;
  const bom = markdown.startsWith("\uFEFF") ? 1 : 0;
  const source = markdown.slice(bom);
  const offsets: number[] = [];
  const visit = (node: Root | RootContent) => {
    if (node.type === "text") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) return;
      for (const match of source.slice(start, end).matchAll(LONE_TILDE_RUNS)) {
        const at = start + match.index;
        let backslashes = 0;
        while (source[at - 1 - backslashes] === "\\") backslashes++;
        if (backslashes % 2 === 0) offsets.push(at);
      }
      return;
    }
    // A bare or angle-bracket URL is one token to the renderer; a backslash would end or change it.
    if (node.type === "link" && source[node.position?.start.offset ?? -1] !== "[") return;
    if ("children" in node) node.children.forEach(visit);
  };
  visit(parser.parse(source));
  if (offsets.length === 0) return markdown;
  let result = markdown.slice(0, bom);
  let last = 0;
  for (const offset of offsets) {
    result += `${source.slice(last, offset)}\\`;
    last = offset;
  }
  return result + source.slice(last);
}
