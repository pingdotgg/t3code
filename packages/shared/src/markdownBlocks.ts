import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { maskMarkdownFrontmatter } from "./markdownFrontmatter.ts";

const parser = unified().use(remarkParse).use(remarkGfm).freeze();

export interface MarkdownBlock {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/**
 * The document's top-level blocks with where each sits in the source, so an editor can change one
 * and leave every other byte alone. Frontmatter and blank lines belong to no block.
 */
export function markdownBlocks(source: string): ReadonlyArray<MarkdownBlock> {
  return parser.parse(maskMarkdownFrontmatter(source)).children.flatMap(({ position }) => {
    const start = position?.start.offset;
    const end = position?.end.offset;
    return start === undefined || end === undefined || end <= start
      ? []
      : [{ start, end, text: source.slice(start, end) }];
  });
}

/** Writes `text` over a block. An empty one takes the blank lines after it along. */
export function replaceMarkdownBlock(source: string, block: MarkdownBlock, text: string): string {
  const next = text.replace(/\s+$/, "");
  if (next !== "") return source.slice(0, block.start) + next + source.slice(block.end);
  const gap = /^[ \t]*(?:\r?\n[ \t]*)*/.exec(source.slice(block.end))?.[0].length ?? 0;
  return source.slice(0, block.start) + source.slice(block.end + gap);
}

/** Adds a block after `block`, or at the end of an empty document. */
export function insertMarkdownBlock(
  source: string,
  block: MarkdownBlock | undefined,
  text: string,
): string {
  if (block === undefined)
    return `${source}${source === "" || source.endsWith("\n") ? "" : "\n"}${text}\n`;
  return `${source.slice(0, block.end)}\n\n${text}${source.slice(block.end)}`;
}
