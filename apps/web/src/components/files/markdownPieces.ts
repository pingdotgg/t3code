import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { THREAD_FIND_BLOCK_TAGS } from "@t3tools/shared/threadFindBlockTags";
import type { ElementContent, Nodes, Root, RootContent } from "hast";

import {
  decodeMarkdownFragmentId,
  legacyMarkdownFragmentId,
  renderedMarkdownFragmentId,
} from "~/components/chat/markdownFragments";
import { transformMarkdownUrls } from "~/components/chat/markdownRenderer";
import { markdownUrlTransform } from "~/components/chat/markdownUrlTransform";
import { hastSize } from "~/markdown/htmlBlocks";
import { wordsBlocks } from "~/markdown/wordsHast";

// About one screen of rendered Markdown.
const PIECE_TARGET_SIZE = 4 * 1024;
// One block past this is too slow to render at once.
const PIECE_MAX_SIZE = 128 * 1024;

// Elements that look the same cut in two, so a README in one `<div>` is still many pieces.
const WRAPPERS = new Set(
  "a article aside b center div em footer header i main section small span strong".split(" "),
);
const HEADING = /^h[1-6]$/;
const isBlockTag = (tagName: string) => tagName !== "br" && THREAD_FIND_BLOCK_TAGS.has(tagName);
const isBlock = (node: Nodes) => node.type === "element" && isBlockTag(node.tagName);

export interface MarkdownPiece {
  /** Some of the file's top-level blocks. Positions in it are offsets into `source`. */
  readonly tree: Root;
  /** The lines of the file from the first position in `tree` to the last. */
  readonly source: string;
  /** Where `source` starts in the file. */
  readonly start: number;
  /** `tree`, with what find matches in its math. */
  readonly findTree: Root;
  /** Every id in `tree`, in order, as they are before `renderedMarkdownFragmentId`. */
  readonly ids: readonly string[];
  /** The text of a block that is too large to render, to show in its place. */
  readonly plainText: string | undefined;
}

interface Sized {
  readonly tagName?: string | undefined;
  readonly size: number;
}

/** Fills pieces of about one screen, each `[first, last)` in `nodes`. */
function groups(nodes: readonly Sized[], isAlone: (index: number) => boolean): [number, number][] {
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
    if (node.tagName !== undefined && isBlockTag(node.tagName)) {
      // The space between two pieces is the space above a heading, so one is worth waiting for.
      const limit = HEADING.test(node.tagName) ? PIECE_TARGET_SIZE : 2 * PIECE_TARGET_SIZE;
      if (size + node.size > limit) finish(index);
    }
    size += node.size;
  }
  finish(nodes.length);
  return pieces;
}

const isLargeWrapper = ({ tagName, size }: Sized) =>
  size > PIECE_TARGET_SIZE && tagName !== undefined && WRAPPERS.has(tagName);

/** The parts of a tree, going into the wrappers that hold too much of it. */
function cut(nodes: readonly RootContent[]): RootContent[][] {
  const sized = nodes.map((node) => ({
    tagName: node.type === "element" ? node.tagName : undefined,
    size: hastSize(node),
  }));
  const isCut = (index: number) => {
    const node = nodes[index]!;
    return isLargeWrapper(sized[index]!) && node.type === "element" && node.children.some(isBlock);
  };
  return groups(sized, isCut).flatMap(([first, last]): RootContent[][] => {
    const node = nodes[first]!;
    if (node.type !== "element" || !isCut(first)) {
      const piece = nodes.slice(first, last);
      return piece.some((child) => child.type !== "text" || child.value.trim()) ? [piece] : [];
    }
    const { id: _id, ...repeated } = node.properties;
    return cut(node.children).map((children, index) => [
      {
        ...node,
        properties: index === 0 ? node.properties : repeated,
        children: children as ElementContent[],
      },
    ]);
  });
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

type Content = Pick<MarkdownPiece, "tree" | "source" | "start"> & { readonly hasMath: boolean };

function toContent(tree: Root, file: string): Content {
  const positioned: Nodes[] = [];
  let first = file.length;
  let last = 0;
  let hasMath = false;
  const visit = (node: Nodes) => {
    if (node.type === "element" && node.properties.dataThreadFindMath !== undefined) hasMath = true;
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
  return { tree, source: file.slice(start, end), start, hasMath };
}

function treeIds(node: Nodes): string[] {
  if (node.type !== "element" && node.type !== "root") return [];
  const id = node.type === "element" ? node.properties.id : undefined;
  return [...(typeof id === "string" ? [id] : []), ...node.children.flatMap(treeIds)];
}

function hasMath(node: Nodes): boolean {
  const pending: Nodes[] = [node];
  for (let next = pending.pop(); next; next = pending.pop()) {
    if (next.type === "element" && typeof next.properties.dataThreadFindMath === "string") {
      return true;
    }
    if ("children" in next) {
      for (const child of next.children) pending.push(child);
    }
  }
  return false;
}

/** Builds a piece's tree when something first shows or searches it. */
class LazyPiece implements MarkdownPiece {
  #content: Content | undefined;
  #findTree: Root | undefined;
  readonly #read: (mathSearch: boolean) => Content;
  readonly #headingIds: () => readonly string[] | null;
  readonly #size: number;
  constructor(
    size: number,
    read: (mathSearch: boolean) => Content,
    headingIds: () => readonly string[] | null,
  ) {
    this.#size = size;
    this.#read = read;
    this.#headingIds = headingIds;
  }
  get #built() {
    return (this.#content ??= this.#read(false));
  }
  get tree() {
    return this.#built.tree;
  }
  get source() {
    return this.#built.source;
  }
  get start() {
    return this.#built.start;
  }
  get findTree() {
    if (!this.#built.hasMath) return this.tree;
    return (this.#findTree ??= this.#read(true).tree);
  }
  get ids() {
    return this.#headingIds() ?? treeIds(this.tree);
  }
  get plainText() {
    return this.#size > PIECE_MAX_SIZE
      ? plainText(this.tree).replace(/^\n+/, "").trimEnd()
      : undefined;
  }
}

/**
 * A Markdown file in pieces of about one screen, for a virtualized list. The file is parsed once
 * and cut between blocks, so references, footnotes and heading ids work across pieces.
 */
export function markdownPieces(markdown: string, math: boolean): readonly MarkdownPiece[] {
  const text = maskMarkdownFrontmatter(markdown);
  const { blocks, hast, headingIds } = wordsBlocks(text, math);
  const read = (first: number, last: number, mathSearch: boolean) => {
    const tree = hast(first, last, mathSearch);
    transformMarkdownUrls(tree, markdownUrlTransform);
    return tree;
  };
  const isCut = (index: number) =>
    blocks[index]!.tagName === undefined || isLargeWrapper(blocks[index]!);
  return groups(blocks, isCut).flatMap(([first, last]): MarkdownPiece[] => {
    if (isCut(first)) {
      const parts = cut(read(first, last, false).children);
      let findParts: RootContent[][] | undefined;
      return parts.map((children, partIndex) => {
        const tree: Root = { type: "root", children };
        const size = hastSize(tree);
        const content = toContent(tree, text);
        const containsMath = math && hasMath(tree);
        return new LazyPiece(
          size,
          (mathSearch) => {
            if (!mathSearch || !containsMath) return content;
            findParts ??= cut(read(first, last, true).children);
            const part = findParts[partIndex];
            return part ? toContent({ type: "root", children: part }, text) : content;
          },
          () => null,
        );
      });
    }
    let size = 0;
    for (let index = first; index < last; index++) size += blocks[index]!.size;
    return [
      new LazyPiece(
        size,
        (mathSearch) => toContent(read(first, last, mathSearch), text),
        () => headingIds(first, last),
      ),
    ];
  });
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
  for (const [index, piece] of pieces.entries()) {
    if (piece.plainText !== undefined) continue;
    for (const rawId of piece.ids) {
      const id = renderedMarkdownFragmentId(rawId);
      if (id === exactId) return { index, id };
      if (legacyId !== "" && legacyMarkdownFragmentId(id) === legacyId) fallback ??= { index, id };
    }
  }
  return fallback;
}
