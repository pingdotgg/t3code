import {
  type ContentMatch,
  Mark,
  type Node as ProseMirrorNode,
  type NodeType,
  type ResolvedPos,
  type Schema,
} from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { Selection, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

import { isClosingFence, parseOpeningFence } from "@t3tools/shared/composerCodeFence";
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

interface TrailingFenceMatch {
  readonly index: number;
  readonly fence: string;
  readonly language: string;
}

interface ClosingFenceLine {
  readonly start: number;
  readonly end: number;
  readonly char: "`" | "~";
  readonly length: number;
}

const UNCLOSED_FENCE = /`{3}|(?<![^\s\uFFFC])~{3}/;

/**
 * Matches a trailing opening fence (` ```lang ` or ` ~~~lang `) at the end of `text`,
 * keeping the delimiter start at or after `minStart` so marked prefixes stay outside the fence.
 */
function matchTrailingFence(text: string, minStart = 0): TrailingFenceMatch | null {
  let end = text.length;
  while (end > minStart && (text[end - 1] === " " || text[end - 1] === "\t")) {
    end -= 1;
  }
  let infoStart = end;
  while (infoStart > minStart && !/[\s`~]/.test(text[infoStart - 1]!)) {
    infoStart -= 1;
  }
  if (infoStart <= minStart) return null;
  const char = text[infoStart - 1]!;
  if (char !== "`" && char !== "~") return null;
  let fenceStart = infoStart;
  while (fenceStart > minStart && text[fenceStart - 1] === char) {
    fenceStart -= 1;
  }
  if (infoStart - fenceStart < 3) return null;
  // A tilde run inside a word, as in `hello~~~`, opens nothing; U+FFFC is an inline chip boundary.
  if (char === "~" && fenceStart > 0 && !/[\s\uFFFC]/.test(text[fenceStart - 1]!)) {
    return null;
  }
  return {
    index: fenceStart,
    fence: text.slice(fenceStart, infoStart),
    language: text.slice(infoStart, end),
  };
}

/**
 * Masks escaped delimiters, HTML tags, same-line inline code spans (exact backtick length),
 * and multiline fenced blocks closed by a valid closing fence line (`isClosingFence`).
 * Preserves string length and line breaks so offsets match ProseMirror positions.
 */
function maskEscapedAndClosed(source: string, boundaries: ReadonlySet<number>): string {
  const closingLines: ClosingFenceLine[] = [];
  for (let lineStart = 0; lineStart <= source.length;) {
    const nl = source.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? source.length : nl;
    const line = source.slice(lineStart, lineEnd);
    const first = line[0];
    if (
      (first === "`" || first === "~") &&
      !boundaries.has(lineStart) &&
      isClosingFence(line, first.repeat(3))
    ) {
      let runEnd = lineStart + 1;
      let crossesBoundary = false;
      while (runEnd < lineEnd && source[runEnd] === first) {
        if (boundaries.has(runEnd)) {
          crossesBoundary = true;
          break;
        }
        runEnd += 1;
      }
      if (!crossesBoundary) {
        closingLines.push({
          start: lineStart,
          end: lineEnd,
          char: first,
          length: runEnd - lineStart,
        });
      }
    }
    if (nl === -1) break;
    lineStart = nl + 1;
  }

  let out = "";
  let lineEnd = source.indexOf("\n");
  if (lineEnd === -1) lineEnd = source.length;
  const unclosedInlineOnLine = new Set<number>();
  const noCloserAtOrAbove = { "`": Infinity, "~": Infinity };
  let closeCursor = 0;

  const findClosingLineAfter = (afterPos: number, char: "`" | "~", minLength: number) => {
    if (minLength >= noCloserAtOrAbove[char]) return null;
    while (closeCursor < closingLines.length && closingLines[closeCursor]!.start <= afterPos) {
      closeCursor += 1;
    }
    for (let k = closeCursor; k < closingLines.length; k += 1) {
      const candidate = closingLines[k]!;
      if (candidate.char === char && candidate.length >= minLength) {
        return candidate;
      }
    }
    noCloserAtOrAbove[char] = Math.min(noCloserAtOrAbove[char], minLength);
    return null;
  };

  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "\n") {
      out += "\n";
      i += 1;
      const nextNl = source.indexOf("\n", i);
      lineEnd = nextNl === -1 ? source.length : nextNl;
      unclosedInlineOnLine.clear();
      continue;
    }

    if (ch === "\\" && i + 1 < source.length && !boundaries.has(i + 1)) {
      const next = source[i + 1]!;
      if (next === "`" || next === "~") {
        let end = i + 2;
        while (end < source.length && source[end] === next && !boundaries.has(end)) {
          end += 1;
        }
        out += "x".repeat(end - i);
        i = end;
        continue;
      }
      if (!/\s/.test(next)) {
        out += "xx";
        i += 2;
        continue;
      }
      out += "\\";
      i += 1;
      continue;
    }

    if (ch === "<") {
      HTML_OPEN_TAG.lastIndex = i;
      const tag = HTML_OPEN_TAG.exec(source)?.[0];
      if (tag) {
        out += "x".repeat(tag.length);
        i += tag.length;
        if (i > lineEnd) {
          const nextNl = source.indexOf("\n", i);
          lineEnd = nextNl === -1 ? source.length : nextNl;
          unclosedInlineOnLine.clear();
        }
        continue;
      }
    }

    if (ch === "`") {
      let runEnd = i + 1;
      while (runEnd < source.length && source[runEnd] === "`" && !boundaries.has(runEnd)) {
        runEnd += 1;
      }
      const len = runEnd - i;

      // Same-line inline code span: closes only at a run of the exact same length on this line.
      if (!unclosedInlineOnLine.has(len)) {
        let closeStart = -1;
        for (let at = runEnd; at < lineEnd;) {
          if (source[at] !== "`") {
            at += 1;
            continue;
          }
          let end = at + 1;
          while (end < lineEnd && source[end] === "`" && !boundaries.has(end)) {
            end += 1;
          }
          if (end - at === len) {
            closeStart = at;
            break;
          }
          at = end;
        }
        if (closeStart !== -1) {
          const spanEnd = closeStart + len;
          out += "x".repeat(spanEnd - i);
          i = spanEnd;
          continue;
        }
        unclosedInlineOnLine.add(len);
      }

      // Multiline fenced block: valid for 3+ backticks with no backticks in the info string.
      if (len >= 3 && !source.slice(runEnd, lineEnd).includes("`")) {
        const closer = findClosingLineAfter(lineEnd, "`", len);
        if (closer) {
          out += "x".repeat(closer.end - i);
          i = closer.end;
          const nextNl = source.indexOf("\n", i);
          lineEnd = nextNl === -1 ? source.length : nextNl;
          unclosedInlineOnLine.clear();
          continue;
        }
      }

      out += source.slice(i, runEnd);
      i = runEnd;
      continue;
    }

    if (ch === "~") {
      let runEnd = i + 1;
      while (runEnd < source.length && source[runEnd] === "~" && !boundaries.has(runEnd)) {
        runEnd += 1;
      }
      const len = runEnd - i;
      const validBoundary = i === 0 || /[\s\uFFFC]/.test(source[i - 1]!);
      if (validBoundary && len >= 3) {
        const closer = findClosingLineAfter(lineEnd, "~", len);
        if (closer) {
          out += "x".repeat(closer.end - i);
          i = closer.end;
          const nextNl = source.indexOf("\n", i);
          lineEnd = nextNl === -1 ? source.length : nextNl;
          unclosedInlineOnLine.clear();
          continue;
        }
      }
      out += source.slice(i, runEnd);
      i = runEnd;
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

function parseTrailingOpeningFence(doc: ProseMirrorNode, $end: ResolvedPos) {
  const last = $end.parent.lastChild;
  if (!last?.isText || last.marks.length > 0) return null;
  if (!matchTrailingFence(last.text!)) return null;

  const boundaries = new Set<number>();
  // One character per position, so offsets within a line's text are offsets in its node.
  // Delimiters in code-marked text are content, so they are masked.
  const lineText = (node: ProseMirrorNode, baseOffset: number) => {
    let line = "";
    let prevMarks: readonly Mark[] = [];
    node.forEach((child) => {
      const isCode = child.isText && child.marks.some((mark) => mark.type.name === "code");
      const currentMarks = child.isText && !isCode ? child.marks : [];
      if (!Mark.sameSet(currentMarks, prevMarks)) {
        boundaries.add(baseOffset + line.length);
        prevMarks = currentMarks;
      }
      if (!child.isText) line += child.type.name === "hardBreak" ? "\n" : "\uFFFC";
      else if (isCode) line += "x".repeat(child.nodeSize);
      else line += child.text!;
    });
    if (prevMarks.length > 0) boundaries.add(baseOffset + line.length);
    return line;
  };
  // Each composer line is its own block, so the fence may close one opened in an earlier block.
  const earlier: string[] = [];
  let beforeLength = 0;
  doc.nodesBetween(0, $end.before(), (node) => {
    if (node.isTextblock && !node.type.spec.code) {
      const part = `${lineText(node, beforeLength)}\n`;
      earlier.push(part);
      beforeLength += part.length;
    }
  });
  const before = earlier.join("");
  const text = lineText($end.parent, before.length);
  const lastStart = text.length - last.text!.length;
  const open = maskEscapedAndClosed(before + text, boundaries);
  const match = matchTrailingFence(open, before.length + lastStart);
  if (!match) return null;
  if (UNCLOSED_FENCE.test(open.slice(0, match.index))) return null;
  return {
    fence: match.fence,
    language: match.language,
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
