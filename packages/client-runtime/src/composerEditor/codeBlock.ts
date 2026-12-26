import type {
  ContentMatch,
  Node as ProseMirrorNode,
  NodeType,
  ResolvedPos,
} from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { Selection, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

import { isClosingFence, parseOpeningFence } from "./codeFence.ts";
import { HTML_OPEN_TAG } from "./richText.ts";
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

const TRAILING_FENCE = /((?<!`)`{3,}|(?<![^\s\uFFFC])~{3,})([^\s`~]*)[ \t]*$/;
// Enter also sends, so only this much of the paragraph's end is checked before every send.
const TRAILING_FENCE_WINDOW = 100;
// Escaped delimiters, HTML tags, inline code closed on its line, and fence runs closed on any later
// line by a run at least as long. A tilde run inside a word, as in `hello~~~`, opens nothing.
const ESCAPED_OR_CLOSED = new RegExp(
  [
    /\\(?:`+|~+|.)/.source,
    HTML_OPEN_TAG.source,
    /(?<![`~])(?<code>`{1,2})(?!`).*?(?<!`)\k<code>(?!`)/.source,
    /(?<![`~])(?<ticks>`{3,})(?!`)[^]*?(?<!`)\k<ticks>`*/.source,
    /(?<![^\s\uFFFC])(?<tildes>~{3,})(?!~)[^]*?(?<!~)\k<tildes>~*/.source,
  ].join("|"),
  "g",
);
const UNCLOSED_FENCE = { "`": /`{3}/, "~": /(?<![^\s\uFFFC])~{3}/ };

function parseTrailingOpeningFence(doc: ProseMirrorNode, $end: ResolvedPos) {
  const last = $end.parent.lastChild;
  if (!last?.isText || last.marks.length > 0) return null;
  if (!TRAILING_FENCE.test(last.text!.slice(-TRAILING_FENCE_WINDOW))) return null;

  // One character per position, so offsets within a line's text are offsets in its node.
  // Delimiters in code-marked text are content, so they are masked.
  const lineText = (node: ProseMirrorNode) => {
    let line = "";
    node.forEach((child) => {
      if (!child.isText) line += child.type.name === "hardBreak" ? "\n" : "\uFFFC";
      else if (child.marks.some((mark) => mark.type.name === "code")) {
        line += "x".repeat(child.nodeSize);
      } else line += child.text!;
    });
    return line;
  };
  // Each composer line is its own block, so the fence may close one opened in an earlier block.
  const earlier: string[] = [];
  doc.nodesBetween(0, $end.before(), (node) => {
    if (node.isTextblock && !node.type.spec.code) earlier.push(`${lineText(node)}\n`);
  });
  const before = earlier.join("");
  const text = lineText($end.parent);
  const open = (before + text).replace(ESCAPED_OR_CLOSED, (closed) => "x".repeat(closed.length));
  const match = TRAILING_FENCE.exec(open);
  if (!match) return null;
  const delimiter = match[1]!.startsWith("`") ? "`" : "~";
  if (UNCLOSED_FENCE[delimiter].test(open.slice(0, match.index))) return null;
  return {
    fence: match[1]!,
    language: match[2]!,
    prefixEnd: text.slice(0, match.index - before.length).replace(/\n?[ \t]*$/, "").length,
  };
}

/**
 * Tiptap's input rules only fire on a space, leaving a fence followed by Enter literal.
 * Text before a trailing fence stays in its own paragraph above the code block.
 */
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

  const { parent } = $from;
  const whole = parseOpeningFence(serializeSelection(state.doc, $from.start(), $from.end()));
  const opening = whole ? { ...whole, prefixEnd: 0 } : parseTrailingOpeningFence(state.doc, $from);
  if (!opening) return false;

  if (dispatch) {
    const blockStart = $from.before();
    const { fence, language, prefixEnd } = opening;
    const block = codeBlock.create({ language, fence, close: `\n${fence}` });
    const preceding = prefixEnd > 0 ? [parent.cut(0, prefixEnd)] : [];
    const transaction = state.tr.replaceWith(blockStart, $from.after(), [...preceding, block]);
    const caret = blockStart + (preceding[0]?.nodeSize ?? 0) + 1;
    transaction.setSelection(TextSelection.create(transaction.doc, caret));
    dispatch(transaction.scrollIntoView());
  }
  return true;
}
