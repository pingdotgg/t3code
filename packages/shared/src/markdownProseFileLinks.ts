import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { absoluteFilePathMatches } from "./markdownLinks.ts";
import { remarkKeepWindowsProsePaths } from "./markdownWindowsPaths.ts";
import { isWindowsDrivePath } from "./path.ts";

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkKeepWindowsProsePaths);

const escaped = (text: string) => text.replace(/[\\[\]&]/g, "\\$&");

/**
 * Writes each bare absolute file path and `file:///` URL in prose as a Markdown link, for a
 * renderer that links only what the source marks as one. Code, existing links and HTML keep
 * their text. `windowsDrivePaths: false` leaves `C:\x` as text.
 */
export function markdownWithProseFileLinks(markdown: string, windowsDrivePaths?: boolean): string {
  // In a whole document a path's `*` may be emphasis around it, which the text nodes drop.
  if (absoluteFilePathMatches(markdown, windowsDrivePaths, true).length === 0) return markdown;
  // remark-parse leaves one leading BOM out of its offsets.
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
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
