import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import {
  isBareLink,
  remarkEndAutolinksAtScriptPunctuation,
} from "./markdownScriptPunctuationAutolinks.ts";
import { remarkKeepWindowsProsePaths } from "./markdownWindowsPaths.ts";

const autolinkParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkKeepWindowsProsePaths)
  .use(remarkEndAutolinksAtScriptPunctuation);

// md4c links a bare URL only between whitespace and ASCII punctuation; ASCII neighbors it already handles.
const blocksNativeAutolink = (text: string | undefined) =>
  text !== undefined && /[^\0-\x7f\s]/u.test(text);

// md4c ends a host at the second of two `-`, `_` or `.` in a row, so `https://demo--app.example.xyz`
// is left as text.
const NATIVE_HOST_BREAK = /^https?:\/\/[^/?#]*?[-_.]{2}/i;

// `<img src="https://…` is an HTML attribute still streaming in, which brackets would break.
function inUnfinishedHtmlTag(source: string, start: number): boolean {
  const tag = source.lastIndexOf("<", start - 1);
  return tag >= 0 && /^<[a-z][^<>]*=["']?$/i.test(source.slice(tag, start));
}

/**
 * Whether a URL in `later` may be such an attribute of a tag that `earlier`, a block before it,
 * leaves open. Text prepared in blocks then has to be rewritten whole.
 */
export const mayShareUnfinishedHtmlTag = {
  earlier: (block: string): boolean => /<[a-z][^<>]*$/i.test(block),
  later: (block: string): boolean => /^[^<>]*=["']?https?:\/\//i.test(block),
};

function mayNeedNativeAutolinks(markdown: string): boolean {
  const nonAscii = /[^\0-\x7f]/u.test(markdown);
  // A bare URL matches its source and contains no whitespace. Let the parser decide
  // where it ends if any non-ASCII text follows the scheme before the next space.
  for (const match of markdown.matchAll(/https?:\/\/\S*/gi)) {
    if (NATIVE_HOST_BREAK.test(match[0])) return true;
    if (
      nonAscii &&
      (blocksNativeAutolink(markdown[match.index - 1]) || blocksNativeAutolink(match[0]))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Wraps bare URLs md4c would not link as `<url>`, ending each where web does: those that touch
 * CJK text or full-width punctuation, and those whose host repeats punctuation.
 */
export function markdownWithNativeAutolinks(markdown: string): string {
  if (!mayNeedNativeAutolinks(markdown)) return markdown;
  // remark-parse omits one initial BOM from its source offsets, so they index the text after it.
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  const parts: string[] = [bom];
  let offset = 0;
  const visit = (node: Root | RootContent) => {
    if (node.type === "link") {
      const label = node.children.length === 1 ? node.children[0] : undefined;
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (
        label?.type === "text" &&
        label.value === node.url &&
        /^https?:\/\/[^\s<>\\]+$/i.test(node.url) &&
        start !== undefined &&
        end !== undefined &&
        isBareLink(node, source) &&
        !inUnfinishedHtmlTag(source, start) &&
        (blocksNativeAutolink(source[start - 1]) ||
          blocksNativeAutolink(source[end]) ||
          NATIVE_HOST_BREAK.test(node.url))
      ) {
        parts.push(source.slice(offset, start), `<${node.url}>`);
        offset = end;
      }
      return;
    }
    // md4c may read `$`, `\(` or `\[` as math when math rendering is on, and a URL inside math is not a link.
    const inlineBlock =
      node.type === "paragraph" || node.type === "heading" || node.type === "tableCell";
    if (
      inlineBlock &&
      /\$|\\[([]/.test(source.slice(node.position?.start.offset, node.position?.end.offset))
    )
      return;
    if (node.type !== "linkReference" && "children" in node) node.children.forEach(visit);
  };
  visit(autolinkParser.runSync(autolinkParser.parse(source), source));
  return offset === 0 ? markdown : parts.join("") + source.slice(offset);
}
