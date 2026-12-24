import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { THREAD_FIND_BLOCK_TAGS } from "@t3tools/shared/threadFindBlockTags";
import type { Element, ElementContent, Nodes, Root, RootContent } from "hast";

import {
  decodeMarkdownFragmentId,
  legacyMarkdownFragmentId,
  renderedMarkdownFragmentId,
} from "~/components/chat/markdownFragments";
import { transformMarkdownUrls } from "~/components/chat/markdownRenderer";
import { markdownUrlTransform } from "~/components/chat/markdownUrlTransform";
import { wordsHast } from "~/markdown/wordsHast";

// About one screen of rendered Markdown.
const PIECE_TARGET_SIZE = 4 * 1024;
// One block past this is too slow to render at once.
const PIECE_MAX_SIZE = 128 * 1024;
// Rules, badges and table cells take room and time to render without having much text.
const ELEMENT_SIZE = 8;

// Elements that look the same cut in two, so a README in one `<div>` is still many pieces.
const WRAPPERS = new Set(
  "a article aside b center div em footer header i main section small span strong".split(" "),
);
const HEADING = /^h[1-6]$/;
const isBlock = (node: Nodes) =>
  node.type === "element" && THREAD_FIND_BLOCK_TAGS.has(node.tagName);

export interface MarkdownPiece {
  /** Some of the file's top-level blocks. Positions in it are offsets into `source`. */
  readonly tree: Root;
  /** The lines of the file from the first position in `tree` to the last. */
  readonly source: string;
  /** Where `source` starts in the file. */
  readonly start: number;
  /** The text of a block that is too large to render, to show in its place. */
  readonly plainText?: string;
}

/** Keeps only large sizes, which nested wrappers ask for again. */
type Sizes = Map<Nodes, number>;

function sizeOf(node: Nodes, sizes: Sizes): number {
  const known = sizes.get(node);
  if (known !== undefined) return known;
  let size = node.type === "text" ? node.value.length : ELEMENT_SIZE;
  if ("children" in node) for (const child of node.children) size += sizeOf(child, sizes);
  if (size > PIECE_TARGET_SIZE) sizes.set(node, size);
  return size;
}

function cut(nodes: readonly RootContent[], sizes: Sizes): RootContent[][] {
  const pieces: RootContent[][] = [];
  let piece: RootContent[] = [];
  let size = 0;
  const finish = () => {
    if (piece.some((node) => node.type !== "text" || node.value.trim())) pieces.push(piece);
    piece = [];
    size = 0;
  };
  for (const node of nodes) {
    const nodeSize = sizeOf(node, sizes);
    if (
      node.type === "element" &&
      nodeSize > PIECE_TARGET_SIZE &&
      WRAPPERS.has(node.tagName) &&
      node.children.some(isBlock)
    ) {
      finish();
      const { id: _id, ...repeated } = node.properties;
      for (const [index, children] of cut(node.children, sizes).entries()) {
        const part = {
          ...node,
          properties: index === 0 ? node.properties : repeated,
          children: children as ElementContent[],
        };
        pieces.push([part]);
      }
      continue;
    }
    // Text and inline HTML share a line with what is before them.
    if (isBlock(node)) {
      // The space between two pieces is the space above a heading, so one is worth waiting for.
      const limit = HEADING.test((node as Element).tagName)
        ? PIECE_TARGET_SIZE
        : 2 * PIECE_TARGET_SIZE;
      if (size + nodeSize > limit) finish();
    }
    piece.push(node);
    size += nodeSize;
  }
  finish();
  return pieces;
}

function plainText(node: Nodes): string {
  if (node.type === "text") return node.value;
  if (node.type !== "element" && node.type !== "root") return "";
  const math = node.type === "element" ? node.properties.dataThreadFindMath : undefined;
  if (typeof math === "string") return math;
  if (node.type === "element" && node.tagName === "tr") {
    const cells = node.children.filter((child) => child.type === "element");
    return cells.map(plainText).join(" | ");
  }
  return node.children.map(plainText).join("");
}

function toPiece(tree: Root, file: string, sizes: Sizes): MarkdownPiece {
  const positioned: Nodes[] = [];
  let first = file.length;
  let last = 0;
  const visit = (node: Nodes) => {
    if (node.position) {
      positioned.push(node);
      first = Math.min(first, node.position.start.offset!);
      last = Math.max(last, node.position.end.offset!);
    }
    if ("children" in node) node.children.forEach(visit);
  };
  visit(tree);
  const start = first < last ? file.lastIndexOf("\n", first - 1) + 1 : 0;
  const lineEnd = file.indexOf("\n", last);
  const end = first < last ? (lineEnd === -1 ? file.length : lineEnd) : 0;
  const point = (offset: number) => ({
    line: 1,
    column: offset - start + 1,
    offset: offset - start,
  });
  for (const node of positioned) {
    const { position } = node;
    node.position = {
      start: point(position!.start.offset!),
      end: point(position!.end.offset!),
    };
  }
  return {
    tree,
    source: file.slice(start, end),
    start,
    ...(sizeOf(tree, sizes) > PIECE_MAX_SIZE
      ? { plainText: plainText(tree).replace(/^\n+/, "").trimEnd() }
      : {}),
  };
}

/**
 * A Markdown file in pieces of about one screen, for a virtualized list. The file is parsed once
 * and its tree is cut between blocks, so references, footnotes and heading ids work across pieces.
 */
export function markdownPieces(markdown: string, math: boolean): readonly MarkdownPiece[] {
  const text = maskMarkdownFrontmatter(markdown);
  const tree = wordsHast(text, {
    math,
    mathSearch: math,
    breaks: false,
    escapeHtml: false,
    insights: false,
    extensions: {},
  });
  transformMarkdownUrls(tree, markdownUrlTransform);
  const sizes: Sizes = new Map();
  return cut(tree.children, sizes).map((children) =>
    toPiece({ type: "root", children }, text, sizes),
  );
}

/** The piece and rendered id that a `#fragment` link scrolls to. */
export function findMarkdownFragment(
  pieces: readonly MarkdownPiece[],
  href: string,
): { readonly index: number; readonly id: string } | null {
  const exactId = decodeMarkdownFragmentId(href);
  const legacyId = legacyMarkdownFragmentId(exactId);
  // Older fragment forms count only if no id matches exactly.
  let fallback: { readonly index: number; readonly id: string } | null = null;
  const find = (node: Nodes, index: number): string | null => {
    if (node.type !== "element" && node.type !== "root") return null;
    if (node.type === "element" && typeof node.properties.id === "string") {
      const id = renderedMarkdownFragmentId(node.properties.id);
      if (id === exactId) return id;
      if (legacyId !== "" && legacyMarkdownFragmentId(id) === legacyId) fallback ??= { index, id };
    }
    for (const child of node.children) {
      const id = find(child, index);
      if (id !== null) return id;
    }
    return null;
  };
  for (const [index, piece] of pieces.entries()) {
    if (piece.plainText !== undefined) continue;
    const id = find(piece.tree, index);
    if (id !== null) return { index, id };
  }
  return fallback;
}
