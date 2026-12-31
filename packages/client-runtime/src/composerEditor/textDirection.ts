import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { type EditorState, Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

import {
  textDirection,
  unquotedDirection,
  type TextDirection,
  type UnquotedDirection,
} from "@t3tools/shared/textDirection";

interface ComposerTextDirections {
  /** One entry per top-level block. */
  readonly blocks: ReadonlyArray<TextDirection | null>;
  readonly decorations: DecorationSet;
}

// Nodes are immutable and blocks are shared between documents, so a keystroke
// only recounts the block it changed, and every reader of one document shares
// one result.
const blockDirections = new WeakMap<ProseMirrorNode, UnquotedDirection>();
const docDirections = new WeakMap<ProseMirrorNode, ComposerTextDirections>();

function proseText(block: ProseMirrorNode): string {
  let text = "";
  block.descendants((node) => {
    if (node.isText) {
      text += node.marks.some((mark) => mark.type.spec.code) ? " " : node.text;
    } else if (node.isBlock || node.isAtom) {
      text += " ";
    }
  });
  return text;
}

/**
 * Moves `quotes` from offsets in `proseText` to positions in the block. A decoration wraps each
 * text node on its own, so a quote across several, as around bold words, cannot be isolated.
 */
function quotesInBlock(
  block: ProseMirrorNode,
  quotes: UnquotedDirection["quotes"],
): UnquotedDirection["quotes"] | null {
  const moved: Array<UnquotedDirection["quotes"][number]> = [];
  let offset = 0;
  block.descendants((node, position) => {
    const code = node.marks.some((mark) => mark.type.spec.code);
    const length =
      node.isText && !code ? node.text!.length : node.isText || node.isBlock || node.isAtom ? 1 : 0;
    for (let quote = quotes[moved.length]; quote; quote = quotes[moved.length]) {
      if (!node.isText || code || quote.start < offset || quote.end > offset + length) break;
      const shift = position - offset;
      moved.push({ ...quote, start: quote.start + shift, end: quote.end + shift });
    }
    offset += length;
  });
  return moved.length === quotes.length ? moved : null;
}

function blockDirection(block: ProseMirrorNode): UnquotedDirection {
  let found = blockDirections.get(block);
  if (found === undefined) {
    const text = proseText(block);
    found = unquotedDirection(text);
    if (found.quotes.length > 0) {
      const quotes = quotesInBlock(block, found.quotes);
      found = quotes
        ? { direction: found.direction, quotes }
        : { direction: textDirection(text), quotes: [] };
    }
    blockDirections.set(block, found);
  }
  return found;
}

/**
 * Lines inside a list or quote follow the block around them, which keeps the
 * bullets and the quote rule on the same side as the text. A line without
 * letters yet continues the one above, so a new line after Arabic starts on
 * the right. Code blocks stay left to right.
 */
export function composerTextDirections(doc: ProseMirrorNode): ComposerTextDirections {
  const cached = docDirections.get(doc);
  if (cached) return cached;
  const blocks: Array<TextDirection | null> = [];
  const decorations: Decoration[] = [];
  let previous: TextDirection | null = null;
  doc.forEach((block, offset) => {
    if (block.type.spec.code) {
      blocks.push("ltr");
      return;
    }
    const { direction, quotes } = blockDirection(block);
    const dir = direction ?? previous;
    blocks.push(dir);
    if (dir) decorations.push(Decoration.node(offset, offset + block.nodeSize, { dir }));
    for (const quote of quotes) {
      const start = offset + 1;
      decorations.push(
        Decoration.inline(start + quote.start, start + quote.end, { dir: quote.direction }),
      );
    }
    previous = dir;
  });
  const directions = { blocks, decorations: DecorationSet.create(doc, decorations) };
  docDirections.set(doc, directions);
  return directions;
}

export function caretLineDirection(state: EditorState): TextDirection | null {
  return composerTextDirections(state.doc).blocks[state.selection.$head.index(0)] ?? null;
}

export const ComposerTextDirectionExtension = Extension.create({
  name: "composer-text-direction",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("composer-text-direction"),
        props: {
          decorations: (state) => composerTextDirections(state.doc).decorations,
          // On Chrome, ProseMirror reads the arrow keys' direction from the
          // editor root, so the root follows the line holding the caret.
          attributes: (state): Record<string, string> => {
            const dir = caretLineDirection(state);
            return dir ? { dir } : {};
          },
        },
      }),
    ];
  },
});
