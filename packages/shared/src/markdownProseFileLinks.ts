import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { absoluteFilePathMatches } from "./markdownLinks.ts";
import { markdownMathRanges } from "./markdownMath.ts";
import { remarkKeepWindowsProsePaths } from "./markdownWindowsPaths.ts";
import { isWindowsDrivePath } from "./path.ts";

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkKeepWindowsProsePaths);

const escaped = (text: string) => text.replace(/[\\[\]&]/g, "\\$&");

/**
 * A path as the label of a link for md4c. With `preserveWindowsPaths` it keeps the backslash of
 * every escape inside a drive path, so `\\` would show twice; character references always decode.
 */
export const md4cFileLinkLabel = (path: string) =>
  path.replace(/[\\[\]&|]/g, (char) => `&#${char.charCodeAt(0)};`);

/**
 * Writes each bare absolute file path and `file:///` URL in prose as a Markdown link, for a
 * renderer that links only what the source marks as one. Code, existing links and HTML keep
 * their text. `windowsDrivePaths: false` leaves `C:\x` as text; `md4c` is whether md4c renders it.
 */
export function markdownWithProseFileLinks(
  markdown: string,
  windowsDrivePaths?: boolean,
  md4c = false,
): string {
  // Emphasis marks around a path (`**/tmp/a.md**`) are not path boundaries in the source; the
  // text nodes below no longer hold them.
  if (
    absoluteFilePathMatches(markdown, windowsDrivePaths, true).length === 0 &&
    absoluteFilePathMatches(markdown.replace(/[*_~]+/g, " "), windowsDrivePaths).length === 0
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
        const label = md4c ? md4cFileLinkLabel(path) : escaped(path);
        parts.push(source.slice(cursor, start + index), `[${label}](<${escaped(href)}>)`);
        cursor = start + index + path.length;
      }
    } else if (node.type !== "link" && node.type !== "linkReference" && "children" in node) {
      node.children.forEach(visit);
    }
  };
  visit(parser.parse(source));
  return cursor === 0 ? markdown : bom + parts.join("") + source.slice(cursor);
}
