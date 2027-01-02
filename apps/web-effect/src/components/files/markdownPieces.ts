import {
  groupMarkdownPieces,
  isLargeMarkdownWrapper,
  isMarkdownBlockTag,
  MARKDOWN_ELEMENT_SIZE,
  MARKDOWN_PIECE_MAX_SIZE,
} from "@t3tools/shared/markdownPieceGroups";

import {
  assignHeadingIds,
  decodeMarkdownFragmentId,
  legacyMarkdownFragmentId,
  renderedMarkdownFragmentId,
} from "../../lib/markdown/fragments.ts";
import { markdownFileHtml, sanitizeMarkdownFileHtml } from "../../lib/wordsMarkdown.ts";

// apps/web's markdownPieces: a Markdown file is rendered once and cut between its top-level
// blocks, so references, footnotes and heading ids work across pieces.

const OFFSET_ATTRIBUTES = [
  "data-speech-start",
  "data-speech-end",
  "data-math-start",
  "data-math-end",
] as const;
const POSITIONED = OFFSET_ATTRIBUTES.map((name) => `[${name}]`).join(",");

export interface MarkdownPiece {
  /** The lines of the file the piece draws. */
  readonly source: string;
  /** The piece's HTML, sanitized; its source offsets are offsets into `source`. */
  readonly html: string;
  /** Every id in the piece, in order, as they are before `renderedMarkdownFragmentId`. */
  readonly ids: readonly string[];
  /** The text of a block that is too large to render, to show in its place. */
  readonly plainText: string | undefined;
}

function sizeOf(node: Node): number {
  let size = 0;
  const pending: Node[] = [node];
  for (let next = pending.pop(); next; next = pending.pop()) {
    if (next.nodeType === Node.TEXT_NODE) size += next.nodeValue?.length ?? 0;
    else if (next.nodeType === Node.ELEMENT_NODE || next.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
      size += MARKDOWN_ELEMENT_SIZE;
      for (let child = next.firstChild; child; child = child.nextSibling) pending.push(child);
    }
  }
  return size;
}

const tagOf = (node: Node) => (node instanceof Element ? node.localName : undefined);
const hasText = (node: Node) => node.nodeType !== Node.TEXT_NODE || node.nodeValue?.trim() !== "";

/** The parts of the file, going into the wrappers that hold too much of it. */
function cut(nodes: readonly ChildNode[]): Node[][] {
  const sized = nodes.map((node) => ({ tagName: tagOf(node), size: sizeOf(node) }));
  const isCut = (index: number) => {
    const node = nodes[index]!;
    return (
      isLargeMarkdownWrapper(sized[index]!) &&
      [...node.childNodes].some((child) => {
        const tag = tagOf(child);
        return tag !== undefined && isMarkdownBlockTag(tag);
      })
    );
  };
  return groupMarkdownPieces(sized, isCut).flatMap(([first, last]): Node[][] => {
    const node = nodes[first]!;
    if (!(node instanceof Element) || !isCut(first)) {
      const piece = nodes.slice(first, last);
      return piece.some(hasText) ? [piece] : [];
    }
    return cut([...node.childNodes]).map((children, index) => {
      const shell = node.cloneNode(false) as Element;
      if (index > 0) shell.removeAttribute("id");
      shell.append(...children);
      return [shell];
    });
  });
}

function plainText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue ?? "";
  if (!(node instanceof Element) && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return "";
  if (node instanceof Element && node.localName === "svg") {
    return node.getAttribute("aria-label") ?? "";
  }
  const children = [...node.childNodes];
  if (node instanceof Element && node.localName === "tr") {
    return children
      .filter((child) => child instanceof Element)
      .map(plainText)
      .join(" | ");
  }
  return children.map(plainText).join("");
}

/** Builds a piece's HTML when something first draws or searches it. */
class LazyPiece implements MarkdownPiece {
  #html: string | undefined;
  readonly #raw: string;
  readonly source: string;
  readonly ids: readonly string[];
  readonly plainText: string | undefined;
  constructor(fragment: DocumentFragment, file: string) {
    const positioned = [...fragment.querySelectorAll(POSITIONED)];
    let first = file.length;
    let last = 0;
    for (const element of positioned) {
      for (const name of OFFSET_ATTRIBUTES) {
        const value = element.getAttribute(name);
        if (value === null) continue;
        first = Math.min(first, Number(value));
        last = Math.max(last, Number(value));
      }
    }
    const start = first < last ? file.lastIndexOf("\n", first - 1) + 1 : 0;
    const lineEnd = file.indexOf("\n", last);
    const end = first < last ? (lineEnd === -1 ? file.length : lineEnd) : 0;
    for (const element of positioned) {
      for (const name of OFFSET_ATTRIBUTES) {
        const value = element.getAttribute(name);
        if (value !== null) element.setAttribute(name, String(Number(value) - start));
      }
    }
    this.source = file.slice(start, end);
    this.ids = Array.from(fragment.querySelectorAll("[id]"), (element) => element.id);
    this.plainText =
      sizeOf(fragment) > MARKDOWN_PIECE_MAX_SIZE
        ? plainText(fragment).replace(/^\n+/, "").trimEnd()
        : undefined;
    const container = document.createElement("div");
    container.append(fragment);
    this.#raw = container.innerHTML;
  }
  get html() {
    return (this.#html ??= sanitizeMarkdownFileHtml(this.#raw));
  }
}

/**
 * A Markdown file in pieces of about one screen, for a virtualized list. The file is rendered once
 * and cut between blocks; each piece is sanitized when it is first drawn or searched.
 */
export function markdownPieces(markdown: string): readonly MarkdownPiece[] {
  // Parsed inert, so nothing in it loads before the piece is sanitized.
  const template = document.createElement("template");
  template.innerHTML = markdownFileHtml(markdown);
  // Numbered across the whole file, as a single render numbers repeated headings.
  assignHeadingIds(template.content);
  return cut([...template.content.childNodes]).map((nodes) => {
    const fragment = document.createDocumentFragment();
    fragment.append(...nodes);
    return new LazyPiece(fragment, markdown);
  });
}

/** The piece and drawn id that a `#fragment` link scrolls to. */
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
