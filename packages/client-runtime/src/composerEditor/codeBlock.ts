import type { ContentMatch, NodeType } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { Plugin, PluginKey, Selection, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

import { isClosingFence, parseOpeningFence } from "./codeFence.ts";
import { serializeSelection } from "./richTextDoc.ts";

const CODE_BLOCK_INDENT = "  ";

interface Range {
  readonly from: number;
  readonly to: number;
}

const autoIndentKey = new PluginKey<readonly Range[]>("composerAutoIndent");

/**
 * Remembers the indentation auto-indent inserted, so a closing fence drops that and keeps what was
 * typed. A range is forgotten once an edit changes it.
 */
export function autoIndentTracking(): Plugin<readonly Range[]> {
  return new Plugin({
    key: autoIndentKey,
    state: {
      init: (): readonly Range[] => [],
      apply(transaction, ranges) {
        const inserted: Range | undefined = transaction.getMeta(autoIndentKey);
        // Text typed at either end falls outside the range.
        const kept = ranges.flatMap(({ from, to }) => {
          const next = {
            from: transaction.mapping.map(from, 1),
            to: transaction.mapping.map(to, -1),
          };
          return next.to - next.from === to - from ? [next] : [];
        });
        return inserted ? [...kept, inserted] : kept;
      },
    },
  });
}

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
    transaction.setMeta(autoIndentKey, { from: from + 1, to: caret } satisfies Range);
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
  const closer = line.trimStart();
  if (caret !== lineEnd || !isClosingFence(closer, String(node.attrs.fence))) return false;
  // Past three spaces a fence line is code, unless auto-indent put them there.
  const indent = leadingWhitespace(line);
  const indentFrom = block.from + lineStart;
  const carried = autoIndentKey
    .getState(state)
    ?.some(({ from, to }) => from === indentFrom && to - from === indent.length);
  if (!carried && !/^ {0,3}$/.test(indent)) return false;

  if (dispatch) {
    const { schema } = state;
    const paragraph = (text: string) =>
      schema.nodes.paragraph!.create(null, text ? schema.text(text) : null);
    const code = block.text.slice(0, Math.max(0, lineStart - 1));
    const rest = newlineAfter === -1 ? [] : block.text.slice(newlineAfter + 1).split("\n");
    // Indentation auto-indent inserted was not typed; any other is kept as written.
    const stored = carried ? closer : line;
    const closed = node.type.create(
      // `code` is also empty when its one line is, which the closer has to keep.
      { ...node.attrs, close: !code && lineStart > 0 ? `\n\n${stored}` : `\n${stored}` },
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

interface Fence {
  readonly indent: string;
  readonly fence: string;
  readonly language: string;
}

interface FencePair extends Fence {
  /** Top-level block indexes of the two fence lines. */
  readonly opener: number;
  readonly closer: number;
  readonly from: number;
  readonly to: number;
  readonly code: string;
  readonly closeLine: string;
  /** The body is one empty line, which `close` has to carry: an empty block has none. */
  readonly emptyLine: boolean;
  /** Lines that followed the closer inside a block the parser left unclosed. */
  readonly rest: readonly string[];
}

/**
 * Pairs the literal fence lines among the top-level blocks in document order and returns the first
 * pair `wanted` accepts. Lists and quotes cannot hold fences, and a finished code block ends the
 * search for a partner. A block the parser left unclosed counts as an opening fence, or as the
 * closing one when a fence is already open, as after pasting a closer with prose below it.
 */
function findFencePair(
  state: EditorState,
  wanted: (opener: number, closer: number) => boolean,
): FencePair | null {
  let open:
    | (Fence & { readonly index: number; readonly from: number; readonly body: string })
    | null = null;
  let from = 0;
  for (let index = 0; index < state.doc.childCount; index += 1) {
    const node = state.doc.child(index);
    const to = from + node.nodeSize;
    const unclosed = node.type.name === "codeBlock" && !node.attrs.close;
    const bare = unclosed && node.content.size === 0 && !String(node.attrs.language).trim();
    const line =
      node.type.name === "paragraph"
        ? serializeSelection(state.doc, from + 1, to - 1)
        : bare || (open && unclosed && !String(node.attrs.language).trim())
          ? `${node.attrs.indent}${node.attrs.fence}${node.attrs.language}`
          : null;
    if (open && line !== null && isClosingFence(line, open.fence)) {
      if (wanted(open.index, index)) {
        const openerEnd = open.from + state.doc.child(open.index).nodeSize;
        const between =
          index === open.index + 1 ? null : serializeSelection(state.doc, openerEnd + 1, from - 1);
        const code = [open.body || null, between].filter((part) => part !== null).join("\n");
        const rest = unclosed && node.content.size > 0 ? node.textContent.split("\n") : [];
        // As in `exitCodeBlockOnClosingFence`, a single empty line lives in the closer.
        const emptyLine = between === "" && !open.body;
        const closer = { closeLine: line, emptyLine, rest };
        return { ...open, ...closer, opener: open.index, closer: index, to, code };
      }
      open = null;
    } else if (unclosed) {
      const { indent, fence, language } = node.attrs as Fence;
      open = { indent, fence, language, index, from, body: node.textContent };
    } else if (node.type.name === "codeBlock") {
      open = null;
    } else if (!open && line !== null) {
      const opening = parseOpeningFence(line);
      if (opening) open = { ...opening, index, from, body: "" };
    }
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
  const { indent, fence, language, code, closeLine, emptyLine, from, to } = pair;
  const block = schema.nodes.codeBlock!.create(
    { language, fence, indent, close: `${emptyLine ? "\n" : ""}\n${closeLine}` },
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

/** Pairs any fence lines that blocks `first` to `last` complete, as after a paste. */
export function pairCodeFencesBetween(
  state: EditorState,
  first: number,
  last: number,
): Transaction | null {
  const touched = (index: number) => index >= first && index <= last;
  const pair = findFencePair(state, (opener, closer) => touched(opener) || touched(closer));
  return pair ? pairingTransaction(state, pair, "keep") : null;
}

/**
 * Called with the state a typed backtick or tilde leads to: the transaction that pairs the fence it
 * just completed, or null. A typed fence completes it only at the exact length of the opening one,
 * since more may still be coming, while a pasted one may be longer. Inside an open block it completes
 * only on the last line, since lines below would leave the block.
 */
export function pairTypedCodeFence(
  state: EditorState,
  source: "typed" | "pasted" = "typed",
): Transaction | null {
  const { $from, empty } = state.selection;
  if (!empty || $from.depth !== 1 || $from.parentOffset !== $from.parent.content.size) return null;
  const completes = (line: string, fence: string) =>
    isClosingFence(line, fence) && (source === "pasted" || line.trim().length === fence.length);
  if ($from.parent.type.spec.code === true) {
    const { textContent } = $from.parent;
    const line = textContent.slice(textContent.lastIndexOf("\n") + 1).trimStart();
    if (!completes(line, String($from.parent.attrs.fence))) return null;
    let exit: Transaction | null = null;
    exitCodeBlockOnClosingFence(state, (transaction) => {
      exit = transaction;
    });
    return exit;
  }
  if ($from.parent.type.name !== "paragraph") return null;
  const caret = $from.index(0);
  const pair = findFencePair(state, (_, closer) => closer === caret);
  return pair && completes(pair.closeLine, pair.fence)
    ? pairingTransaction(state, pair, "after")
    : null;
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
  const caret = $from.index(0);
  const pair = findFencePair(state, (opener, closer) => opener === caret || closer === caret);
  if (pair) {
    dispatch?.(pairingTransaction(state, pair, pair.closer === caret ? "after" : "inside"));
    return true;
  }
  const opening = parseOpeningFence(serializeSelection(state.doc, $from.start(), $from.end()));
  const codeBlock = state.schema.nodes.codeBlock;
  if (!opening || !codeBlock) return false;

  if (dispatch) {
    const blockStart = $from.before();
    const { indent, fence, language } = opening;
    const transaction = state.tr.replaceWith(
      blockStart,
      blockStart + $from.parent.nodeSize,
      codeBlock.create({ language, fence, indent, close: `\n${fence}` }),
    );
    transaction.setSelection(TextSelection.create(transaction.doc, blockStart + 1));
    dispatch(transaction.scrollIntoView());
  }
  return true;
}
