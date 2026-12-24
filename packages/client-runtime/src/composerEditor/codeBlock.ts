import type { ContentMatch, Node as ProseMirrorNode, NodeType } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { Selection, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

import { isClosingFence, parseOpeningFence, serializeSelection } from "./richTextDoc.ts";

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

export function selectionInOneCodeBlock(state: EditorState): boolean {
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

interface TrailingOpeningFence {
  readonly fence: string;
  readonly language: string;
  readonly prefixEnd: number;
}

function hasOpenFenceBeforeLine(masked: string, lineStart: number): boolean {
  if (lineStart === 0) return false;
  let openFence: string | null = null;
  for (const rawLine of masked.slice(0, lineStart - 1).split("\n")) {
    const line = rawLine.replace(/^ {1,3}/, "");
    if (openFence !== null) {
      if (isClosingFence(line, openFence)) openFence = null;
    } else {
      const opening = parseOpeningFence(line);
      if (opening) openFence = opening.fence;
    }
  }
  return openFence !== null;
}

function findClosingRun(line: string, from: number, char: "`" | "~", length: number): number {
  for (let at = from; at < line.length;) {
    if (line[at] !== char) {
      at += 1;
      continue;
    }
    let end = at;
    while (line[end] === char) end += 1;
    if (end - at === length) return at;
    at = end;
  }
  return -1;
}

function parseTrailingOpeningFence(paragraph: ProseMirrorNode): TrailingOpeningFence | null {
  const lastChild = paragraph.lastChild;
  if (!lastChild?.isText || lastChild.marks.length > 0) return null;
  const lastChildStart = paragraph.content.size - lastChild.nodeSize;

  // Keep 1:1 offsets with `paragraph.content` so slicing preserves preceding marks and chips.
  let masked = "";
  paragraph.forEach((child) => {
    if (child.type.name === "hardBreak") {
      masked += "\n";
    } else if (child.isText) {
      masked += child.marks.some((mark) => mark.type.spec.code)
        ? "x".repeat(child.nodeSize)
        : child.text!;
    } else {
      masked += "\uFFFC".repeat(child.nodeSize);
    }
  });

  const lineStart = masked.lastIndexOf("\n") + 1;
  if (hasOpenFenceBeforeLine(masked, lineStart)) return null;
  const line = masked.slice(lineStart);
  let hasUnclosedBacktickFence = false;
  let hasUnclosedTildeFence = false;

  for (let index = 0; index < line.length;) {
    const char = line[index]!;
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "`" || char === "~") {
      let runEnd = index;
      while (line[runEnd] === char) runEnd += 1;
      const length = runEnd - index;
      if (char === "`" || length >= 3) {
        const close = findClosingRun(line, runEnd, char, length);
        if (close !== -1) {
          index = close + length;
          continue;
        }
      }
      if (length >= 3) {
        const startOffset = lineStart + index;
        // Tilde fences require a boundary so casual trailing tildes like "hello~~~" still send.
        const allowed =
          char === "`"
            ? !hasUnclosedBacktickFence
            : !hasUnclosedTildeFence && (index === 0 || /[ \t\uFFFC]/.test(line[index - 1]!));
        if (allowed && startOffset >= lastChildStart) {
          const match = /^([^\s`~]*)[ \t]*$/.exec(line.slice(runEnd));
          if (match) {
            let prefixEnd = startOffset;
            while (
              prefixEnd > lineStart &&
              (masked[prefixEnd - 1] === " " || masked[prefixEnd - 1] === "\t")
            ) {
              prefixEnd -= 1;
            }
            if (prefixEnd === lineStart && lineStart > 0) prefixEnd -= 1;
            return {
              fence: line.slice(index, runEnd),
              language: match[1]!,
              prefixEnd,
            };
          }
        }
        if (char === "`") hasUnclosedBacktickFence = true;
        else hasUnclosedTildeFence = true;
      }
      index = runEnd;
      continue;
    }
    index += 1;
  }
  return null;
}

/** Converts a whole-line or trailing opening fence into a code block when Enter is pressed. */
export function convertCodeFenceOnEnter(
  state: EditorState,
  dispatch?: (transaction: Transaction) => void,
): boolean {
  const { $from, empty } = state.selection;
  // List and quote serializers cannot write fences, so allow only top-level paragraphs.
  if (!empty || $from.parent.type.name !== "paragraph" || $from.depth !== 1) return false;
  if ($from.parentOffset !== $from.parent.content.size) return false;
  const codeBlock = state.schema.nodes.codeBlock;
  if (!codeBlock) return false;

  const wholeOpening = parseOpeningFence(serializeSelection(state.doc, $from.start(), $from.end()));
  const trailing = wholeOpening ? null : parseTrailingOpeningFence($from.parent);
  const opening = wholeOpening ?? trailing;
  if (!opening) return false;

  if (dispatch) {
    const blockStart = $from.before();
    const { fence, language } = opening;
    const block = codeBlock.create({ language, fence, close: `\n${fence}` });
    const preceding =
      trailing && trailing.prefixEnd > 0
        ? $from.parent.copy($from.parent.content.cut(0, trailing.prefixEnd))
        : null;
    const replacement = preceding ? [preceding, block] : block;
    const caret = blockStart + (preceding ? preceding.nodeSize : 0) + 1;
    const transaction = state.tr.replaceWith(
      blockStart,
      blockStart + $from.parent.nodeSize,
      replacement,
    );
    transaction.setSelection(TextSelection.create(transaction.doc, caret));
    dispatch(transaction.scrollIntoView());
  }
  return true;
}
