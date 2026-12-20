import type { Link, Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { isCustomAppLink, SCRIPT_PUNCTUATION } from "./markdownLinks.ts";
import {
  isBareLink,
  remarkEndAutolinksAtScriptPunctuation,
} from "./markdownScriptPunctuationAutolinks.ts";
import { remarkKeepWindowsProsePaths } from "./markdownWindowsPaths.ts";

// md4c, which the mobile apps render with, autolinks a narrower set of bare URLs than GFM (ASCII
// only, a fixed character set per part) and ends some elsewhere, but links `<url>` as written. So
// mobile writes every bare URL GFM links as `<url>`, and each links and ends where it does on web.

const autolinkParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkKeepWindowsProsePaths)
  .use(remarkEndAutolinksAtScriptPunctuation);

const APP_LINK_PREFIX = /(?<![\w+.-])(?!https?:)[a-z][a-z\d+.-]{1,31}:\/\//i;

/** CJK punctuation and bare app links need a separate pass over the source text. */
export const needsOwnAutolinkParse = (markdown: string): boolean =>
  SCRIPT_PUNCTUATION.test(markdown) || APP_LINK_PREFIX.test(markdown);

// md4c's `$` math rule: a run of one or two `$` opens after a line start, whitespace or punctuation
// and closes, with the same run length, before a line end, whitespace or punctuation.
// Pairing runs in one pass keeps text with many unclosed `$` linear, unlike a lazy regex.
const MATH_TOKEN = /\\[([]|(?<![\\$])\${1,2}(?!\$)/gu;
const AFTER_BOUNDARY = /(?<![^\s\p{P}\p{S}])/uy;
const BEFORE_BOUNDARY = /(?![^\s\p{P}\p{S}])/uy;

const atBoundary = (boundary: RegExp, text: string, index: number): boolean => {
  boundary.lastIndex = index;
  return boundary.test(text);
};

function holdsNativeMath(text: string): boolean {
  const opened = [false, false, false];
  MATH_TOKEN.lastIndex = 0;
  for (let token = MATH_TOKEN.exec(text); token; token = MATH_TOKEN.exec(text)) {
    if (token[0][0] === "\\") return true;
    const length = token[0].length;
    if (opened[length] && atBoundary(BEFORE_BOUNDARY, text, MATH_TOKEN.lastIndex)) return true;
    if (atBoundary(AFTER_BOUNDARY, text, token.index)) opened[length] = true;
  }
  return false;
}

/** md4c may read math in this block when math rendering is on, and a URL inside math is not a link. */
export function mayHoldNativeMath(node: Root | RootContent, source: string): boolean {
  return (
    (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") &&
    holdsNativeMath(source.slice(node.position?.start.offset, node.position?.end.offset))
  );
}

// `<img src="https://…` is an HTML attribute still streaming in, which brackets would break.
function inUnfinishedHtmlTag(source: string, start: number): boolean {
  const tag = source.lastIndexOf("<", start - 1);
  return tag >= 0 && /^<[a-z][^<>]*=["']?$/i.test(source.slice(tag, start));
}

/** The `<url>` edit for a bare `http(s)` URL GFM linked, given the node after it, or null. */
export function nativeAutolinkEdit(
  link: Link,
  next: RootContent | undefined,
  source: string,
): { start: number; end: number; content: string } | null {
  const label = link.children.length === 1 ? link.children[0] : undefined;
  const start = link.position?.start.offset;
  const end = link.position?.end.offset;
  if (
    label?.type !== "text" ||
    label.value !== link.url ||
    !/^https?:\/\/[^\s<>\\]+$/i.test(link.url) ||
    start === undefined ||
    end === undefined ||
    !isBareLink(link, source) ||
    inUnfinishedHtmlTag(source, start)
  )
    return null;
  // Web keeps the `_` and `~` GFM drops from a URL's end (remarkKeepAutolinkSuffixes).
  const suffix = next?.type === "text" ? (/^[_~]+/.exec(next.value)?.[0] ?? "") : "";
  const to = source.startsWith(suffix, end) ? end + suffix.length : end;
  return { start, end: to, content: `<${source.slice(start, to)}>` };
}

// Parentheses can belong to a path or query. Stop at the closing parenthesis of surrounding prose.
function bareAppUrl(candidate: string): string {
  let depth = 0;
  let end = 0;
  for (; end < candidate.length; end++) {
    if (candidate[end] === "(") depth++;
    if (candidate[end] === ")" && --depth < 0) break;
  }
  while (end > 0 && ".,;:!?".includes(candidate[end - 1]!)) end--;
  return candidate.slice(0, end);
}

/** Writes bare URLs as native Markdown autolinks. Android already handles bare web links. */
export function markdownWithNativeAutolinks(
  markdown: string,
  mode: "all" | "apps" = "all",
): string {
  const hasAppLink = APP_LINK_PREFIX.test(markdown);
  if (!hasAppLink && (mode === "apps" || !/https?:\/\//i.test(markdown))) return markdown;
  // remark-parse leaves one leading BOM out of its offsets.
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  const parts = [bom];
  let cursor = 0;
  const visit = (node: Root | RootContent) => {
    if (mayHoldNativeMath(node, source)) return;
    // GFM leaves custom schemes as text. Use source offsets to preserve encoded paths.
    if (hasAppLink && node.type === "text" && node.position) {
      const start = node.position.start.offset!;
      const text = source.slice(start, node.position.end.offset);
      for (const match of text.matchAll(
        /(?<![\w+./-])[a-z][a-z\d+.-]{1,31}:\/\/[^\s<>[\]"'`|，。；：！？、]+/gi,
      )) {
        const url = bareAppUrl(match[0]);
        const from = start + match.index;
        if (!isCustomAppLink(url) || inUnfinishedHtmlTag(source, from)) continue;
        parts.push(source.slice(cursor, from), `<${url}>`);
        cursor = from + url.length;
      }
    }
    if (node.type === "link" || node.type === "linkReference" || !("children" in node)) return;
    node.children.forEach((child, index) => {
      const edit =
        mode === "all" && child.type === "link"
          ? nativeAutolinkEdit(child, node.children[index + 1], source)
          : null;
      if (edit) {
        parts.push(source.slice(cursor, edit.start), edit.content);
        cursor = edit.end;
      } else visit(child);
    });
  };
  visit(autolinkParser.runSync(autolinkParser.parse(source), source));
  return cursor === 0 ? markdown : parts.join("") + source.slice(cursor);
}
