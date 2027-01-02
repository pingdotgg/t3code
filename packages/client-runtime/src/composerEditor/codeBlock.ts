import type { ContentMatch, Node as ProseMirrorNode, NodeType, Schema } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { Selection, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

import {
  isClosingFence,
  parseInteractiveOpeningFence,
  parseOpeningFence,
} from "@t3tools/shared/composerCodeFence";
import { serializeSelection } from "./richTextDoc.ts";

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
  const attrs = { ...opening, close: `\n${lines[end]}`, hasBodyLine: end > 1 };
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
      { ...node.attrs, close: `\n${line}`, hasBodyLine: lineStart > 0 },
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

function plainUnmarkedParagraph(node: ProseMirrorNode): boolean {
  if (node.type.name !== "paragraph") return false;
  let plain = true;
  node.forEach((child) => {
    if (!child.isText || child.marks.length > 0) plain = false;
  });
  return plain;
}

function openingCodeFenceAtRange(
  doc: ProseMirrorNode,
  range: { readonly from: number; readonly to: number },
): {
  readonly blockStart: number;
  readonly nodeSize: number;
  readonly fence: string;
  readonly language: string;
  readonly closeFence: string;
} | null {
  const $from = doc.resolve(range.from);
  const $to = doc.resolve(range.to);
  if ($from.depth !== 1 || !$from.sameParent($to) || !plainUnmarkedParagraph($from.parent)) {
    return null;
  }
  const lineBefore = $from.parent.textBetween(0, $from.parentOffset);
  const lineAfter = $from.parent.textBetween($to.parentOffset, $from.parent.content.size);
  const opening = parseInteractiveOpeningFence(lineBefore);
  if (!opening) return null;
  const afterEmpty = /^\r?$/.test(lineAfter);
  if (!afterEmpty && !isClosingFence(lineAfter, opening.fence)) return null;
  return {
    blockStart: $from.before(),
    nodeSize: $from.parent.nodeSize,
    fence: opening.fence,
    language: opening.language,
    closeFence: afterEmpty ? opening.fence : lineAfter.replace(/\r$/, ""),
  };
}

export function isSelectionAtOpeningCodeFence(
  state: Pick<EditorState, "doc" | "selection">,
): boolean {
  return openingCodeFenceAtRange(state.doc, state.selection) !== null;
}

export function pasteIntoOpeningCodeFence(
  state: EditorState,
  plainText: string,
  range: { readonly from: number; readonly to: number } = state.selection,
): Transaction | null {
  const codeBlock = state.schema.nodes.codeBlock;
  if (!codeBlock || !/[\r\n]/.test(plainText)) return null;
  const target = openingCodeFenceAtRange(state.doc, range);
  if (!target) return null;
  const body = plainText.replace(/\r\n?/g, "\n").replace(/^\n/, "").replace(/\n$/, "");
  const node = codeBlock.create(
    { fence: target.fence, language: target.language, close: `\n${target.closeFence}` },
    body ? state.schema.text(body) : null,
  );
  const transaction = state.tr.replaceWith(
    target.blockStart,
    target.blockStart + target.nodeSize,
    node,
  );
  transaction.setSelection(
    TextSelection.create(transaction.doc, target.blockStart + 1 + body.length),
  );
  return transaction;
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
  const line = serializeSelection(state.doc, $from.start(), $from.end());
  const opening = parseOpeningFence(line);
  const codeBlock = state.schema.nodes.codeBlock;
  if (!opening || !codeBlock) return false;

  if (dispatch) {
    const blockStart = $from.before();
    const interactive = parseInteractiveOpeningFence(line);
    const { fence } = opening;
    const language = interactive ? interactive.language : "";
    const body = interactive ? "" : `${opening.language.replace(/\r$/, "")}\n`;
    const transaction = state.tr.replaceWith(
      blockStart,
      blockStart + $from.parent.nodeSize,
      codeBlock.create(
        { language, fence, close: `\n${fence}` },
        body ? state.schema.text(body) : null,
      ),
    );
    transaction.setSelection(TextSelection.create(transaction.doc, blockStart + 1 + body.length));
    dispatch(transaction.scrollIntoView());
  }
  return true;
}
