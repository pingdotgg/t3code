import type { Nodes } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified, type Processor } from "unified";

export const resourceStarts = new WeakMap<Nodes, number>();
export const destinationRanges = new WeakMap<Nodes, { start: number; end: number }>();

function recordLinkPositions(this: Processor) {
  (this.data().fromMarkdownExtensions ??= []).push({
    enter: {
      resourceDestination(token) {
        const node = this.stack.at(-1);
        const { start, end } = token;
        if (
          (node?.type === "link" || node?.type === "image") &&
          start.offset !== undefined &&
          end.offset !== undefined
        ) {
          destinationRanges.set(node, { start: start.offset, end: end.offset });
        }
      },
      resource(token) {
        const node = this.stack.at(-1);
        if ((node?.type === "link" || node?.type === "image") && token.start.offset !== undefined) {
          resourceStarts.set(node, token.start.offset);
        }
      },
    },
  });
}

// GFM like the chat renderer, so footnotes and other GFM containers hold prose, not code.
const markdownParser = unified().use(remarkParse).use(remarkGfm).use(recordLinkPositions);
const commonMarkParser = unified().use(remarkParse).use(recordLinkPositions);
export function parseMarkdown(markdown: string) {
  // GFM walks the tree recursively. Plain CommonMark can still parse deeply nested input.
  for (const parser of [markdownParser, commonMarkParser]) {
    try {
      return parser.parse(markdown);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  return undefined;
}

export function markdownImageDestinations(markdown: string) {
  const root = parseMarkdown(markdown);
  if (!root) throw new Error("Cannot parse image links in this deeply nested PR description.");
  // The parser removes a leading byte-order mark before recording offsets.
  const offset = markdown.startsWith("\uFEFF") ? 1 : 0;
  const pending: Nodes[] = [root];
  const images: Array<{ start: number; end: number; url: string }> = [];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (node.type === "image") {
      const range = destinationRanges.get(node);
      if (range)
        images.push({ start: range.start + offset, end: range.end + offset, url: node.url });
    } else if ("children" in node) {
      pending.push(...node.children);
    }
  }
  return images.reverse();
}

// An unclosed fence or raw HTML block swallows the rest of the reply. Only a root-level block
// can swallow appended embeds; nested ones end with their container.
function unclosedBlockEnd(text: string): string | undefined {
  const last = commonMarkParser.parse(text).children.at(-1);
  const source = text
    .replace(/^\uFEFF/, "")
    .slice(last?.position?.start.offset, last?.position?.end.offset);
  if (last?.type === "html") {
    const tag = /^ {0,3}<(script|pre|style|textarea)(?=[\s>]|$)/i.exec(source)?.[1];
    if (tag !== undefined) {
      return /<\/(?:script|pre|style|textarea)>/i.test(source) ? undefined : `</${tag}>`;
    }
    return /^ {0,3}<!--/.test(source) && !source.includes("-->") ? "-->" : undefined;
  }
  if (last?.type !== "code") return undefined;
  const fence = /^ {0,3}(`{3,}|~{3,})/.exec(source)?.[1];
  if (fence === undefined) return undefined;
  const lines = source.split(/\r\n|\r|\n/);
  const closing = /^ {0,3}(`{3,}|~{3,})[\t ]*$/.exec(lines.at(-1) ?? "")?.[1];
  const closed =
    lines.length > 1 &&
    closing !== undefined &&
    closing[0] === fence[0] &&
    closing.length >= fence.length;
  return closed ? undefined : fence;
}

export function appendMarkdownImages(text: string, embeds: string): string {
  if (!embeds) return text;
  if (!text) return embeds;
  const end = unclosedBlockEnd(text);
  const prefix = end === undefined ? text : `${text}${/[\r\n]$/.test(text) ? "" : "\n"}${end}`;
  return prefix + "\n\n" + embeds;
}
