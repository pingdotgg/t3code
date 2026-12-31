import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import {
  absoluteFilePathMatches,
  inlineCodeFileLinkRegexFor,
  isInlineCodeFileLink,
  mayHaveProseFilePath,
} from "./markdownLinks.ts";
import { markdownMathRanges } from "./markdownMath.ts";
import { remarkKeepWindowsProsePaths } from "./markdownWindowsPaths.ts";
import { isNetworkPath, isWindowsDrivePath } from "./path.ts";

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkKeepWindowsProsePaths);

const escaped = (text: string) => text.replace(/[\\[\]&]/g, "\\$&");

const SPACED_CODE_PATH = /`\s*((?:~[\\/]|\/|[A-Za-z]:[\\/])[^\s`]*\s[^`]*)(?=`)/g;

/**
 * Writes each bare absolute file path and `file:///` URL in prose as a Markdown link, for a
 * renderer that links only what the source marks as one. Inline code is linked only when it is a
 * path with spaces, which the pattern native renderers match code against cannot hold. Other
 * code, existing links and HTML keep their text. `windowsDrivePaths: false` leaves `C:\x` as text.
 */
export function markdownWithProseFileLinks(markdown: string, windowsDrivePaths?: boolean): string {
  const fileLink = inlineCodeFileLinkRegexFor(windowsDrivePaths);
  const isSpacedPath = (code: string) =>
    /\s/.test(code) && !isNetworkPath(code) && isInlineCodeFileLink(code, fileLink);
  // Emphasis marks around a path (`**/tmp/a.md**`) are not path boundaries in the source; the
  // text nodes below no longer hold them.
  if (
    !mayHaveProseFilePath(markdown, windowsDrivePaths) &&
    absoluteFilePathMatches(markdown.replace(/[*_~]+/g, " "), windowsDrivePaths).length === 0 &&
    ![...markdown.matchAll(SPACED_CODE_PATH)].some((match) => isSpacedPath(match[1]!.trim()))
  )
    return markdown;
  // remark-parse leaves one leading BOM out of its offsets.
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  // This parser reads a formula as text; a link written into it would become part of the TeX.
  const math = markdownMathRanges(source);
  const parts: string[] = [];
  let cursor = 0;
  const visit = (node: Root | RootContent) => {
    if (node.type === "text") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) return;
      const raw = source.slice(start, end);
      for (const { index, path, href } of absoluteFilePathMatches(raw, windowsDrivePaths)) {
        // Source offsets stay valid for paths whose own text needs no Markdown decoding. A drive
        // path's `\` is a separator, never an escape.
        if (raw !== node.value && (isWindowsDrivePath(path) ? /&/ : /[\\&]/).test(path)) continue;
        // A link destination or HTML attribute still streaming in is not prose yet.
        const at = start + index;
        if (math.some((range) => at >= range.start && at < range.end)) continue;
        const before = raw[index - 1];
        const opener = raw[index - 2];
        if (before === "(" ? opener === "]" : (before === '"' || before === "'") && opener === "=")
          continue;
        parts.push(source.slice(cursor, start + index), `[${escaped(path)}](<${escaped(href)}>)`);
        cursor = start + index + path.length;
      }
    } else if (node.type === "inlineCode") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      const code = node.value.trim();
      if (start === undefined || end === undefined || !isSpacedPath(code)) return;
      if (math.some((range) => start >= range.start && start < range.end)) return;
      if (source.startsWith("](", end)) return;
      // Android's renderer does not unescape a destination, so it is written without `\`.
      const href = code.replaceAll("\\", "/");
      parts.push(source.slice(cursor, start), `[${escaped(code)}](<${href}>)`);
      cursor = end;
    } else if (node.type !== "link" && node.type !== "linkReference" && "children" in node) {
      node.children.forEach(visit);
    }
  };
  visit(parser.parse(source));
  return cursor === 0 ? markdown : bom + parts.join("") + source.slice(cursor);
}
