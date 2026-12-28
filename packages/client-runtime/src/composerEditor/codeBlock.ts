import type { ContentMatch, Node as ProseMirrorNode, NodeType, Schema } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { Selection, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

import { isClosingFence, parseOpeningFence } from "@t3tools/shared/composerCodeFence";
import { isTrailingLineAfterRule, serializeEditorDoc, serializeSelection } from "./richTextDoc.ts";

const CODE_BLOCK_INDENT = "  ";

function leadingWhitespace(line: string): string {
  return /^[ \t]*/.exec(line)?.[0] ?? "";
}

function outdentLine(line: string): string {
  if (line.startsWith(CODE_BLOCK_INDENT)) return line.slice(CODE_BLOCK_INDENT.length);
  if (line.startsWith("\t")) return line.slice(1);
  if (line.startsWith(" ")) return line.slice(1);
  return line;
}

function indentLines(lines: ReadonlyArray<string>, direction: "in" | "out"): string[] {
  return lines.map((line) => {
    if (direction === "in") return /^\r?$/.test(line) ? line : `${CODE_BLOCK_INDENT}${line}`;
    return outdentLine(line);
  });
}

export function selectionInOneCodeBlock(state: Pick<EditorState, "selection">): boolean {
  const { $from, $to } = state.selection;
  return $from.parent.type.spec.code === true && $from.sameParent($to);
}

function codeBlockRange(
  state: EditorState,
): { readonly from: number; readonly to: number; readonly text: string } | null {
  const { $from, $to } = state.selection;
  const parent = $from.parent;
  if (parent.type.spec.code !== true) return null;
  // Structural equality would let selections span identical fences.
  if (!$from.sameParent($to)) return null;
  const from = $from.start();
  return { from, to: from + parent.content.size, text: parent.textContent };
}

/** The node for a text that is one closed code block and nothing else but a final line break. */
export function closedCodeBlockNode(schema: Schema, text: string) {
  const lines = text.replace(/\n$/, "").split("\n");
  const opening = parseOpeningFence(lines[0]!);
  if (!opening) return null;
  const end = lines.findIndex((line, index) => index > 0 && isClosingFence(line, opening.fence));
  if (end !== lines.length - 1) return null;
  const code = lines.slice(1, end).join("\n");
  const attrs = { ...opening, close: `\n${lines[end]}` };
  return schema.nodes.codeBlock!.create(attrs, code ? schema.text(code) : null);
}

export function indentedNewlineInCodeBlock(
  state: EditorState,
  dispatch?: (transaction: Transaction) => void,
): boolean {
  const block = codeBlockRange(state);
  if (!block) return false;

  const { from, to } = state.selection;
  const beforeCursor = block.text.slice(0, from - block.from);
  const currentLine = beforeCursor.slice(beforeCursor.lastIndexOf("\n") + 1);
  const indent = leadingWhitespace(currentLine);

  if (indent.length === 0) return false;

  if (dispatch) {
    const inserted = `\n${indent}`;
    const transaction = state.tr.insertText(inserted, from, to);
    const caret = from + inserted.length;
    transaction.setSelection(TextSelection.create(transaction.doc, caret));
    dispatch(transaction.scrollIntoView());
  }
  return true;
}

function defaultBlockAt(match: ContentMatch): NodeType | null {
  for (let index = 0; index < match.edgeCount; index += 1) {
    const { type } = match.edge(index);
    if (type.isTextblock && !type.hasRequiredAttrs()) return type;
  }
  return null;
}

export function exitCodeBlockOnTrailingBlankLines(view: EditorView): boolean {
  const { $from, empty } = view.state.selection;
  if (!empty || $from.parent.type.spec.code !== true) return false;
  if ($from.parentOffset !== $from.parent.content.size) return false;
  // A closing fence's attr owns only the LF of a CRLF, so its CR stays at the end of the code.
  const trailing = /(\r?\n[ \t]*\r?\n[ \t]*)\r?$/.exec($from.parent.textContent);
  if (!trailing) return false;
  const above = $from.node(-1);
  const after = $from.indexAfter(-1);
  const exitType = defaultBlockAt(above.contentMatchAt(after));
  const exitBlock = exitType?.createAndFill();
  if (!exitType || !exitBlock || !above.canReplaceWith(after, after, exitType)) return false;

  const blankStart = $from.pos - trailing[0].length;
  const transaction = view.state.tr.delete(blankStart, blankStart + trailing[1]!.length);
  // Close the fence on exit so following prose is not read as code.
  if (!$from.parent.attrs.close) {
    transaction.setNodeAttribute($from.before(), "close", `\n${$from.parent.attrs.fence}`);
  }
  const exitPos = transaction.mapping.map($from.after());
  transaction.replaceWith(exitPos, exitPos, exitBlock);
  transaction.setSelection(Selection.near(transaction.doc.resolve(exitPos), 1));
  view.dispatch(transaction.scrollIntoView());
  return true;
}

export function exitCodeBlockOnClosingFence(
  state: EditorState,
  dispatch?: (transaction: Transaction) => void,
): boolean {
  const block = codeBlockRange(state);
  if (!block || !state.selection.empty) return false;
  const caret = state.selection.from - block.from;
  const lineStart = block.text.lastIndexOf("\n", caret - 1) + 1;
  const newlineAfter = block.text.indexOf("\n", caret);
  const lineEnd = newlineAfter === -1 ? block.text.length : newlineAfter;
  const line = block.text.slice(lineStart, lineEnd);
  const node = state.selection.$from.parent;
  if (caret !== lineEnd || !isClosingFence(line, String(node.attrs.fence))) return false;

  if (dispatch) {
    const { schema } = state;
    const paragraph = (text: string) =>
      schema.nodes.paragraph!.create(null, text ? schema.text(text) : null);
    const code = block.text.slice(0, Math.max(0, lineStart - 1));
    const rest = newlineAfter === -1 ? [] : block.text.slice(newlineAfter + 1).split("\n");
    const closed = node.type.create(
      // `code` is also empty when its one line is, which the closer has to keep.
      { ...node.attrs, close: !code && lineStart > 0 ? `\n\n${line}` : `\n${line}` },
      code ? schema.text(code) : null,
    );
    const start = state.selection.$from.before();
    const transaction = state.tr.replaceWith(start, start + node.nodeSize, [
      closed,
      paragraph(""),
      ...rest.map(paragraph),
    ]);
    transaction.setSelection(TextSelection.create(transaction.doc, start + closed.nodeSize + 1));
    dispatch(transaction.scrollIntoView());
  }
  return true;
}

export function indentCodeBlock(
  state: EditorState,
  direction: "in" | "out",
  dispatch?: (transaction: Transaction) => void,
): boolean {
  const block = codeBlockRange(state);
  if (!block) return false;

  const { from, to } = state.selection;
  const startOffset = from - block.from;
  const endOffset = to - block.from;

  if (from === to && direction === "in") {
    if (dispatch) {
      const transaction = state.tr.insertText(CODE_BLOCK_INDENT, from, to);
      dispatch(transaction.scrollIntoView());
    }
    return true;
  }

  const lineStart = startOffset === 0 ? 0 : block.text.lastIndexOf("\n", startOffset - 1) + 1;
  const newlineAfter = block.text.indexOf("\n", Math.max(startOffset, endOffset - 1));
  const lineEnd = newlineAfter === -1 ? block.text.length : newlineAfter;

  const originalLines = block.text.slice(lineStart, lineEnd).split("\n");
  const nextLines = indentLines(originalLines, direction);
  if (nextLines.join("\n") === originalLines.join("\n")) return true;

  if (dispatch) {
    const transaction = state.tr;
    let position = block.from + lineStart;
    originalLines.forEach((line, index) => {
      const delta = nextLines[index]!.length - line.length;
      const start = transaction.mapping.map(position);
      if (delta > 0) transaction.insertText(CODE_BLOCK_INDENT, start);
      if (delta < 0) transaction.delete(start, start - delta);
      position += line.length + 1;
    });
    transaction.setSelection(state.selection.map(transaction.doc, transaction.mapping));
    dispatch(transaction.scrollIntoView());
  }
  return true;
}

interface FencePair {
  readonly fence: string;
  readonly language: string;
  /** Top-level block indexes of the two fence lines. */
  readonly opener: number;
  readonly closer: number;
  readonly from: number;
  readonly to: number;
  readonly code: string;
  readonly close: string;
  /** Lines that followed the closer inside a block the parser left unclosed. */
  readonly rest: readonly string[];
}

/** The Markdown of whole top-level blocks, so a heading or rule keeps its markers. */
function serializeBlocks(doc: ProseMirrorNode, first: number, end: number): string {
  const blocks = Array.from({ length: end - first }, (_, offset) => doc.child(first + offset));
  const body = doc.type.create(null, blocks);
  const { value } = serializeEditorDoc(body);
  // The serializer drops an empty line that ends a draft after a rule; here the closer follows it.
  return isTrailingLineAfterRule(body, body.childCount - 1) ? `${value}\n` : value;
}

/**
 * Pairs the literal fence lines among the top-level blocks in document order and returns the pair
 * that block `caret` is part of. Lists and quotes cannot hold fences, and a code block ends the
 * search for a partner. The exception is a fence line the paste parser just made into an unclosed
 * block, which holds the caret or is still empty: it can be either end.
 */
function findFencePair(doc: ProseMirrorNode, caret: number): FencePair | null {
  let open: { fence: string; language: string; index: number; from: number; body: string } | null =
    null;
  let from = 0;
  for (let index = 0; index < doc.childCount; index += 1) {
    const node = doc.child(index);
    const to = from + node.nodeSize;
    const { fence, language, close } = node.attrs;
    const unclosed = node.type.name === "codeBlock" && !close;
    const pasted = unclosed && (index === caret || (open !== null && node.content.size === 0));
    let line: string | null = null;
    if (pasted) line = `${fence}${language}`;
    // Only a fence line is worth serializing.
    else if (
      node.type.name === "paragraph" &&
      /^(?:`{3}|~{3})/.test(node.textBetween(0, Math.min(3, node.content.size)))
    ) {
      line = serializeBlocks(doc, index, index + 1);
    }
    if (open && line !== null && isClosingFence(line, open.fence)) {
      if (open.index === caret || index === caret) {
        const between = index > open.index + 1 ? serializeBlocks(doc, open.index + 1, index) : null;
        const code = [open.body || null, between].filter((part) => part !== null).join("\n");
        return {
          fence: open.fence,
          language: open.language,
          opener: open.index,
          closer: index,
          from: open.from,
          to,
          code,
          // As in `exitCodeBlockOnClosingFence`, a single empty line lives in the closer.
          close: between === "" && !open.body ? `\n\n${line}` : `\n${line}`,
          rest: pasted && node.content.size > 0 ? node.textContent.split("\n") : [],
        };
      }
      open = null;
    } else if (pasted && index === caret) {
      open = { fence, language, index, from, body: node.textContent };
    } else if (node.type.name === "codeBlock") {
      open = null;
    } else if (!open && line !== null) {
      const opening = parseOpeningFence(line);
      if (opening) open = { ...opening, index, from, body: "" };
    }
    if (index >= caret && open?.index !== caret) return null;
    from = to;
  }
  return null;
}

/** Replaces a pair with its block; `caret` says where typing carries on. */
function pairingTransaction(
  state: EditorState,
  pair: FencePair,
  caret: "inside" | "after" | "keep",
): Transaction {
  const { schema } = state;
  const { fence, language, code, close, from, to } = pair;
  const block = schema.nodes.codeBlock!.create(
    { language, fence, close },
    code ? schema.text(code) : null,
  );
  const rest = pair.rest.map((line) =>
    schema.nodes.paragraph!.create(null, line ? schema.text(line) : null),
  );
  const transaction = state.tr.replaceWith(from, to, [block, ...rest]);
  const end = from + block.nodeSize;
  const selectionReplaced = state.selection.from >= from && state.selection.from <= to;
  if (caret === "keep" && selectionReplaced && rest.length > 0) {
    const restEnd = rest.reduce((position, node) => position + node.nodeSize, end);
    transaction.setSelection(TextSelection.create(transaction.doc, restEnd - 1));
  } else if (caret === "after" || (caret === "keep" && selectionReplaced)) {
    const next = transaction.doc.resolve(end).nodeAfter;
    if (caret === "after" || !next?.isTextblock || next.type.spec.code) {
      transaction.insert(end, schema.nodes.paragraph!.create());
    }
    transaction.setSelection(TextSelection.create(transaction.doc, end + 1));
  } else if (caret === "inside") {
    transaction.setSelection(TextSelection.create(transaction.doc, from + 1));
  }
  return transaction.scrollIntoView();
}

/**
 * Pairs the fence line a paste ended in or above its last lines. The parser made that line an
 * unclosed code block and left the caret in it, so any other paste stops at once.
 */
export function pairPastedCodeFence(state: EditorState): Transaction | null {
  const { $from } = state.selection;
  if ($from.depth !== 1 || $from.parent.type.name !== "codeBlock" || $from.parent.attrs.close) {
    return null;
  }
  const pair = findFencePair(state.doc, $from.index(0));
  return pair ? pairingTransaction(state, pair, "keep") : null;
}

/** Tiptap's input rules only fire on a space, leaving a fence followed by Enter literal. */
export function convertCodeFenceOnEnter(
  state: EditorState,
  dispatch?: (transaction: Transaction) => void,
): boolean {
  const { $from, empty } = state.selection;
  // List and quote serializers cannot write fences, so allow only top-level paragraphs.
  if (!empty || $from.parent.type.name !== "paragraph" || $from.depth !== 1) return false;
  if ($from.parentOffset !== $from.parent.content.size) return false;
  const opening = parseOpeningFence(serializeSelection(state.doc, $from.start(), $from.end()));
  const codeBlock = state.schema.nodes.codeBlock;
  if (!opening || !codeBlock) return false;
  // A closing fence line parses as an opening one too.
  const caret = $from.index(0);
  const pair = findFencePair(state.doc, caret);
  if (pair) {
    dispatch?.(pairingTransaction(state, pair, pair.closer === caret ? "after" : "inside"));
    return true;
  }

  if (dispatch) {
    const blockStart = $from.before();
    const { fence, language } = opening;
    const transaction = state.tr.replaceWith(
      blockStart,
      blockStart + $from.parent.nodeSize,
      codeBlock.create({ language, fence, close: `\n${fence}` }),
    );
    transaction.setSelection(TextSelection.create(transaction.doc, blockStart + 1));
    dispatch(transaction.scrollIntoView());
  }
  return true;
}
