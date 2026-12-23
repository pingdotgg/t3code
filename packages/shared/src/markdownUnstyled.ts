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
 * Markdown without its heading, bold, italic and strikethrough markers. Only the markers are cut:
 * lists, links, code, images and every other character stay as written.
 */
export function unstyledMarkdown(markdown: string): string {
  // Remark positions start after a byte order mark; clipboard readers strip it before this.
  if (markdown.startsWith("\uFEFF") || !/[#*_~=-]/.test(markdown)) return markdown;
  const cuts: Array<{ start: number; end: number }> = [];
  const blockStarts = new Set<number>();
  const cutAround = (node: Parents) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    const first = node.children[0]?.position?.start.offset;
    const last = node.children.at(-1)?.position?.end.offset;
    if (start === undefined || end === undefined || first === undefined || last === undefined) {
      return;
    }
    cuts.push({ start, end: first }, { start: last, end });
  };
  const visit = (node: Nodes, previous?: Nodes, next?: Nodes) => {
    if (node.type === "paragraph" && node.position?.start.offset !== undefined) {
      blockStarts.add(node.position.start.offset);
    }
    if (node.type === "heading" && node.position) {
      const before = previous?.position?.end.line;
      const after = next?.position?.start.line;
      // Without a blank line the bare text would join the block beside it, so it stays a heading.
      if (before !== node.position.start.line - 1 && after !== node.position.end.line + 1) {
        blockStarts.add(node.position.start.offset!);
        cutAround(node);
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

  let out = "";
  let at = 0;
  // Where a cut left text at the start of a line, which may now read as a list, quote or heading.
  const exposed = new Set<number>();
  for (const cut of cuts) {
    if (cut.start < at || cut.end <= cut.start) continue;
    out += markdown.slice(at, cut.start);
    if (
      blockStarts.has(cut.start) ||
      exposed.has(out.length) ||
      /^[ \t>]*$/.test(out.slice(out.lastIndexOf("\n") + 1))
    ) {
      exposed.add(out.length);
    }
    at = cut.end;
  }
  out += markdown.slice(at);
  for (const offset of [...exposed].sort((a, b) => b - a)) {
    const lineEnd = out.indexOf("\n", offset);
    const end = lineEnd < 0 ? out.length : lineEnd;
    out = out.slice(0, offset) + escapeBlockStarts(out.slice(offset, end)) + out.slice(end);
  }
  return out;
}
