import type { ContentMatch, Node as ProseMirrorNode, NodeType } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { Selection, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

import { isClosingFence, parseOpeningFence } from "./codeFence.ts";
import { serializeEditorDoc, serializeSelection } from "./richTextDoc.ts";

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
      { ...node.attrs, close: `\n${line}` },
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

interface FenceLine {
  readonly pos: number;
  readonly end: number;
}

interface OpenFence extends FenceLine {
  readonly fence: string;
  readonly language: string;
}

/** The Markdown source of a top-level paragraph that starts with a fence marker, else null. */
function fenceLineSource(doc: ProseMirrorNode, node: ProseMirrorNode): string | null {
  if (node.type.name !== "paragraph") return null;
  const lead = node.firstChild?.text?.slice(0, 3);
  if (lead !== "```" && lead !== "~~~") return null;
  // Serializing the node alone avoids resolving its position, which walks the lines before it.
  return serializeEditorDoc(doc.type.create(null, node)).value;
}

/** The fence line an empty unclosed block stands for: one pasted on its own. */
function loneFence(node: ProseMirrorNode): { fence: string; language: string } | null {
  if (node.type.spec.code !== true || node.content.size > 0 || node.attrs.close) return null;
  return { fence: String(node.attrs.fence), language: String(node.attrs.language) };
}

/**
 * The fence still open at top-level `index`, reading the literal fence lines above it in order as
 * the draft's Markdown is parsed. A code block ends the search, so blocks that hold code stay as
 * they are; an empty unclosed one is an opening fence pasted on its own.
 */
function openFenceAbove(doc: ProseMirrorNode, index: number, pos: number): OpenFence | null {
  const lines: Array<FenceLine & { readonly line: string }> = [];
  let open: OpenFence | null = null;
  let start = pos;
  for (let at = index - 1; at >= 0; at -= 1) {
    const node = doc.child(at);
    start -= node.nodeSize;
    const end = start + node.nodeSize;
    if (node.type.spec.code === true) {
      const lone = loneFence(node);
      if (lone) open = { pos: start, end, ...lone };
      break;
    }
    const line = fenceLineSource(doc, node);
    if (line !== null) lines.push({ pos: start, end, line });
  }
  for (const { line, ...at } of lines.reverse()) {
    if (open) {
      if (isClosingFence(line, open.fence)) open = null;
      continue;
    }
    const opening = parseOpeningFence(line);
    if (opening) open = { ...at, ...opening };
  }
  return open;
}

/** The first closing fence below top-level `index`, literal or pasted on its own, unless a code block comes first. */
function closingFenceBelow(
  doc: ProseMirrorNode,
  index: number,
  pos: number,
  fence: string,
): (FenceLine & { readonly line: string }) | null {
  let start = pos;
  for (let at = index + 1; at < doc.childCount; at += 1) {
    const node = doc.child(at);
    const lone = loneFence(node);
    const line = lone ? `${lone.fence}${lone.language}` : fenceLineSource(doc, node);
    if (line !== null && isClosingFence(line, fence)) {
      return { pos: start, end: start + node.nodeSize, line };
    }
    if (node.type.spec.code === true) return null;
    start += node.nodeSize;
  }
  return null;
}

/**
 * Pairs a fence line that fills the caret's top-level paragraph with the fence it completes, so
 * the lines between them become one block as they do when the draft's Markdown is parsed.
 */
function pairCodeFence(
  state: EditorState,
  line: string,
  by: "enter" | "typing" | "paste",
): Transaction | null {
  const { $from, empty } = state.selection;
  const codeBlock = state.schema.nodes.codeBlock;
  // List and quote serializers cannot write fences, so allow only top-level paragraphs.
  if (!empty || !codeBlock || $from.parent.type.name !== "paragraph" || $from.depth !== 1) {
    return null;
  }
  const typed = parseOpeningFence(line);
  if (!typed) return null;
  const { doc } = state;
  const pos = $from.before();
  const end = $from.after();
  const index = $from.index(0);
  const bodyOf = (opening: OpenFence, bodyTo: number) =>
    opening.end < bodyTo ? serializeSelection(doc, opening.end, bodyTo) : "";
  const block = (opening: OpenFence, close: string, code: string) =>
    codeBlock.create(
      { language: opening.language, fence: opening.fence, close: `\n${close}` },
      code ? state.schema.text(code) : null,
    );

  const opener = isClosingFence(line, typed.fence) ? openFenceAbove(doc, index, pos) : null;
  if (opener && isClosingFence(line, opener.fence)) {
    const body = bodyOf(opener, pos);
    if (by !== "enter") {
      // The fence stays the block's last line, as one typed inside a block does, so the Enter
      // that follows it leaves the block instead of sending the draft.
      const open = block(opener, opener.fence, body ? `${body}\n${line}` : line);
      const transaction = state.tr.replaceWith(opener.pos, end, open);
      return transaction.setSelection(
        TextSelection.create(transaction.doc, opener.pos + open.nodeSize - 1),
      );
    }
    // The fence's line stays, emptied, as the place to go on writing below the block.
    const closed = block(opener, line, body);
    const transaction = state.tr.replaceWith(opener.pos, end, [
      closed,
      state.schema.nodes.paragraph!.create(),
    ]);
    return transaction.setSelection(
      TextSelection.create(transaction.doc, opener.pos + closed.nodeSize + 1),
    );
  }
  const closer = by === "typing" ? null : closingFenceBelow(doc, index, end, typed.fence);
  if (!closer) return null;
  const opening = { pos, end, ...typed };
  const transaction = state.tr.replaceWith(
    pos,
    closer.end,
    block(opening, closer.line, bodyOf(opening, closer.pos)),
  );
  return transaction.setSelection(TextSelection.create(transaction.doc, pos + 1));
}

/**
 * Pairs a fence that `inserted` completes at the end of a line holding nothing else. A typed
 * marker only closes: an opening fence may still get its language, so it waits for Enter.
 */
export function pairInsertedCodeFence(
  state: EditorState,
  inserted: string,
  source: "typing" | "paste",
  dispatch: (transaction: Transaction) => void,
): boolean {
  const { $from } = state.selection;
  const { parent } = $from;
  // A fence line is one run of text, so a line with a chip or styled text is never one.
  if ($from.parentOffset !== parent.content.size || parent.childCount > 1) return false;
  if (inserted.includes("\n") || (parent.firstChild && !parent.firstChild.isText)) return false;
  const typedSoFar = parent.firstChild?.text ?? "";
  const transaction = pairCodeFence(state, `${typedSoFar}${inserted}`, source);
  if (!transaction) return false;
  dispatch(transaction.scrollIntoView());
  return true;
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
    const { fence, language } = opening;
    const paired = pairCodeFence(state, line, "enter");
    const transaction =
      paired ??
      state.tr.replaceWith(
        blockStart,
        blockStart + $from.parent.nodeSize,
        codeBlock.create({ language, fence, close: `\n${fence}` }),
      );
    if (!paired) transaction.setSelection(TextSelection.create(transaction.doc, blockStart + 1));
    dispatch(transaction.scrollIntoView());
  }
  return true;
}
