import type { Nodes, Parents } from "mdast";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { escapeBlockStarts } from "./markdownClipboard.ts";
import { parseMarkdownWithMath } from "./markdownMath.ts";

// The syntax the chat renderer reads, so a marker counts as styling only where it rendered as one.
const parser = unified()
  .use(remarkParse)
  .use(remarkGfm, { singleTilde: false })
  .use(remarkCjkFriendly)
  .use(remarkCjkFriendlyGfmStrikethrough, { singleTilde: false })
  .use(remarkMath, { singleDollarTextMath: true })
  .freeze();

const STYLES = new Set(["strong", "emphasis", "delete"]);

/**
 * Markdown source without its heading, bullet, bold, italic and strikethrough markers. Only the
 * markers are cut: numbers, task boxes, links, code, images and every other character stay.
 */
export function unstyledMarkdown(markdown: string): string {
  // Remark positions start after a byte order mark; clipboard readers strip it before this.
  if (markdown.startsWith("\uFEFF") || !/[#*_~=-]/.test(markdown)) return markdown;
  const cuts: Array<{ start: number; end: number; insert?: string }> = [];
  const blockStarts = new Set<number>();
  const cutAround = (node: Parents, insertAfter = "") => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    const first = node.children[0]?.position?.start.offset;
    const last = node.children.at(-1)?.position?.end.offset;
    if (start === undefined || end === undefined || first === undefined || last === undefined) {
      return;
    }
    cuts.push({ start, end: first }, { start: last, end, insert: insertAfter });
  };
  const visit = (node: Nodes, previous?: Nodes, next?: Nodes) => {
    if (node.type === "paragraph" && node.position?.start.offset !== undefined) {
      blockStarts.add(node.position.start.offset);
    }
    if (node.type === "heading" && node.position) {
      const start = node.position.start.offset!;
      // Without a blank line the bare text would join the block beside it, so one is added.
      if (previous?.position?.end.line === node.position.start.line - 1) {
        const lineStart = markdown.lastIndexOf("\n", start - 1) + 1;
        cuts.push({ start: lineStart, end: lineStart, insert: "\n" });
      }
      blockStarts.add(start);
      cutAround(node, next?.position?.start.line === node.position.end.line + 1 ? "\n" : "");
    } else if (node.type === "list" && !node.ordered) {
      for (const item of node.children) {
        const start = item.position?.start.offset;
        const first = item.children[0]?.position?.start.offset;
        if (item.checked != null || start === undefined || first === undefined) continue;
        if (!/^[-+*][ \t]+$/.test(markdown.slice(start, first))) continue;
        // Other blocks hang on the bullet's indentation, which only a list item gives meaning.
        if (!item.children.every((child) => child.type === "paragraph" || child.type === "list")) {
          continue;
        }
        // A nested bullet's indentation would turn the bare line into code.
        let indent = start;
        while (markdown[indent - 1] === " " || markdown[indent - 1] === "\t") indent -= 1;
        const lineStart = indent === 0 || markdown[indent - 1] === "\n";
        cuts.push({ start: lineStart ? indent : start, end: first });
      }
    } else if (STYLES.has(node.type)) {
      cutAround(node as Parents);
    }
    if ("children" in node) {
      node.children.forEach((child, index, children) =>
        visit(child, children[index - 1], children[index + 1]),
      );
    }
  };
  visit(parseMarkdownWithMath(markdown, parser));
  if (cuts.length === 0) return markdown;
  cuts.sort((a, b) => a.start - b.start || a.end - b.end);

  const pieces: string[] = [];
  let length = 0;
  let at = 0;
  // Where a cut left text at the start of a line, which may now read as a list, quote or heading.
  const exposed: number[] = [];
  for (const cut of cuts) {
    if (cut.start < at || (cut.end <= cut.start && !cut.insert)) continue;
    pieces.push(markdown.slice(at, cut.start));
    length += cut.start - at;
    let before = cut.start;
    while (before > at && /[ \t>]/.test(markdown[before - 1]!)) before -= 1;
    if (
      blockStarts.has(cut.start) ||
      before === 0 ||
      (before > at && markdown[before - 1] === "\n")
    ) {
      exposed.push(length);
    }
    if (cut.insert) {
      pieces.push(cut.insert);
      length += cut.insert.length;
    }
    at = cut.end;
  }
  pieces.push(markdown.slice(at));
  const cut = pieces.join("");
  const out: string[] = [];
  let done = 0;
  for (const offset of exposed) {
    if (offset < done) continue;
    const lineEnd = cut.indexOf("\n", offset);
    const end = lineEnd < 0 ? cut.length : lineEnd;
    out.push(cut.slice(done, offset), escapeBlockStarts(cut.slice(offset, end)));
    done = end;
  }
  out.push(cut.slice(done));
  return out.join("");
}
