import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { absoluteFilePathMatches } from "./markdownLinks.ts";
import { markdownMathRanges } from "./markdownMath.ts";
import { remarkKeepWindowsProsePaths } from "./markdownWindowsPaths.ts";
import { isWindowsDrivePath } from "./path.ts";

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkKeepWindowsProsePaths);

const EMPHASIS_MARKS = /[*~]+|(?<![\p{L}\p{N}_])_+|(?<!_)_+(?![\p{L}\p{N}_])/gu;

const escaped = (text: string) => text.replace(/[\\[\]&]/g, "\\$&");

/**
 * Writes each bare absolute file path and `file:///` URL in prose as a Markdown link, for a
 * renderer that links only what the source marks as one. Code, existing links and HTML keep
 * their text. `windowsDrivePaths: false` leaves `C:\x` as text.
 */
export function markdownWithProseFileLinks(markdown: string, windowsDrivePaths?: boolean): string {
  // Emphasis marks around a path (`**/tmp/a.md**`) are not path boundaries in the source; the
  // text nodes below no longer hold them. A `_` inside a name is no mark.
  if (
    absoluteFilePathMatches(markdown, windowsDrivePaths, true).length === 0 &&
    absoluteFilePathMatches(markdown.replace(EMPHASIS_MARKS, " * "), windowsDrivePaths, true)
      .length === 0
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
    } else if (node.type !== "link" && node.type !== "linkReference" && "children" in node) {
      node.children.forEach(visit);
    }
  };
  visit(parser.parse(source));
  return cursor === 0 ? markdown : bom + parts.join("") + source.slice(cursor);
}
