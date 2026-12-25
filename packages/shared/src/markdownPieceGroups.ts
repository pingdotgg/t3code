import { THREAD_FIND_BLOCK_TAGS } from "./threadFindBlockTags.ts";

// About one screen of rendered Markdown.
export const MARKDOWN_PIECE_TARGET_SIZE = 4 * 1024;
// One block past this is too slow to render at once.
export const MARKDOWN_PIECE_MAX_SIZE = 128 * 1024;
/** Roughly how much an element adds to a block's size, in characters of text. */
export const MARKDOWN_ELEMENT_SIZE = 8;

// Elements that look the same cut in two, so a README in one `<div>` is still many pieces.
const WRAPPERS = new Set(
  "a article aside b center div em footer header i main section small span strong".split(" "),
);
const HEADING = /^h[1-6]$/;

export const isMarkdownBlockTag = (tagName: string) =>
  tagName !== "br" && THREAD_FIND_BLOCK_TAGS.has(tagName);

/** A rendered top-level node: its lowercase tag, if an element, and `MARKDOWN_ELEMENT_SIZE` size. */
export interface MarkdownSizedNode {
  readonly tagName?: string | undefined;
  readonly size: number;
}

/** A wrapper holding so much that its children are cut into pieces, each in a copy of it. */
export const isLargeMarkdownWrapper = ({ tagName, size }: MarkdownSizedNode) =>
  size > MARKDOWN_PIECE_TARGET_SIZE && tagName !== undefined && WRAPPERS.has(tagName);

/**
 * Fills pieces of about one screen from a rendered file's nodes, each `[first, last)`. A node
 * `isAlone` is a piece of its own.
 */
export function groupMarkdownPieces(
  nodes: readonly MarkdownSizedNode[],
  isAlone: (index: number) => boolean,
): [number, number][] {
  const pieces: [number, number][] = [];
  let first = 0;
  let size = 0;
  const finish = (last: number) => {
    if (last > first) pieces.push([first, last]);
    first = last;
    size = 0;
  };
  for (const [index, node] of nodes.entries()) {
    if (isAlone(index)) {
      finish(index);
      finish(index + 1);
      continue;
    }
    // Text and inline HTML share a line with what is before them.
    if (node.tagName !== undefined && isMarkdownBlockTag(node.tagName)) {
      // The space between two pieces is the space above a heading, so one is worth waiting for.
      const limit = HEADING.test(node.tagName)
        ? MARKDOWN_PIECE_TARGET_SIZE
        : 2 * MARKDOWN_PIECE_TARGET_SIZE;
      if (size + node.size > limit) finish(index);
    }
    size += node.size;
  }
  finish(nodes.length);
  return pieces;
}
