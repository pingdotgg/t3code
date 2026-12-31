import {
  joinBackward,
  joinForward,
  joinTextblockBackward,
  joinTextblockForward,
} from "@tiptap/pm/commands";
import {
  Fragment,
  Mark,
  type MarkType,
  type Node as ProseMirrorNode,
  type ResolvedPos,
} from "@tiptap/pm/model";
import { Bold, starInputRegex as boldStarInputRegex } from "@tiptap/extension-bold";
import { Code } from "@tiptap/extension-code";
import { Blockquote } from "@tiptap/extension-blockquote";
import { CodeBlock } from "@tiptap/extension-code-block";
import { Heading } from "@tiptap/extension-heading";
import { HorizontalRule } from "@tiptap/extension-horizontal-rule";
import { Italic, starInputRegex } from "@tiptap/extension-italic";
import {
  combineTransactionSteps,
  getChangedRanges,
  type Command,
  type Editor,
  InputRule,
  markInputRule,
  mergeAttributes,
} from "@tiptap/core";
import { isHistoryTransaction } from "@tiptap/pm/history";
import { canJoin, findWrapping } from "@tiptap/pm/transform";
import { BulletList, ListItem, OrderedList } from "@tiptap/extension-list";
import { Strike, inputRegex as strikeInputRegex } from "@tiptap/extension-strike";
import { TaskItem } from "@tiptap/extension-task-item";
import { TaskList } from "@tiptap/extension-task-list";
import {
  type EditorState,
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";

import { isClosingFence, parseOpeningFence } from "@t3tools/shared/composerCodeFence";
import { splitPromptIntoComposerSegments } from "./mentions.ts";
import { contentColumn, indentWidth, nextOrderedMarkerText } from "./listContinuation.ts";
import {
  inlineMarkdownUnitMarks,
  MARKDOWN_SOURCE_MARK,
  parseInlineMarkdown,
  RICH_TEXT_DELIMITERS,
  RULE_LINE,
  type RichTextMark,
} from "./richText.ts";
import {
  collectComposerContextReferences,
  type ComposerContextReferenceOccurrence,
} from "@t3tools/shared/composerContextReferences";
import { composerMathRanges } from "@t3tools/shared/composerInlineTokens";
import { markdownMathRanges } from "./markdownMath.ts";

export type SkillMeta = { label: string; description: string | null };

export type IsKnownModel = (instanceId: string, model: string) => boolean;

interface ChipResolver {
  skill: (name: string) => SkillMeta | null;
  model: IsKnownModel;
}

const NO_MODELS: IsKnownModel = () => false;

// Straight under a line of text, Markdown reads these dashes as that line's heading underline.
const DASH_RULE_LINE = /^-+[ \t]*\r?$/;

// One blank line between text and a dash rule is the separator, so the single empty paragraph a
// user leaves there is written as this instead. Two or more are blank lines, as they always were.
const EMPTY_LINE_ABOVE_DASH_RULE = " ";

const MARK_NESTING_ORDER: RichTextMark[] = ["strike", "bold", "italic", "code"];

const MARK_TO_TIPTAP: Record<RichTextMark, string> = {
  bold: "bold",
  italic: "italic",
  strike: "strike",
  code: "code",
};

const TIPTAP_TO_MARK: Record<string, RichTextMark> = {
  bold: "bold",
  italic: "italic",
  strike: "strike",
  code: "code",
};

type CodePair = { from: number; to: number };

const codePairKey = new PluginKey<CodePair[]>("typedBacktickPairs");

// Input rules only see text before the caret, so filling an already typed
// pair needs a separate exit handler. Only typed pairs opt into that handler.
function codePairCaretPlugin(type: MarkType) {
  return new Plugin<CodePair[]>({
    key: codePairKey,
    state: {
      init: () => [],
      apply(tr, pairs) {
        const mapped = pairs.flatMap((pair) => {
          const from = tr.mapping.mapResult(pair.from, 1);
          const to = tr.mapping.mapResult(pair.to, -1);
          return from.deleted || to.deleted ? [] : [{ from: from.pos, to: to.pos }];
        });
        const typed = (tr.getMeta(codePairKey) as CodePair | undefined) ?? composedCodePair(tr);
        return typed ? [...mapped, typed] : mapped;
      },
    },
    props: {
      handleTextInput(view, from, to, text, insert) {
        if (view.composing || from !== to || text !== "`") return false;
        const $from = view.state.doc.resolve(from);
        if (!$from.parent.isTextblock || $from.parent.type.spec.code) return false;
        if (touchesMarkdownSource(view.state, from, to)) return false;
        const before = $from.nodeBefore?.text ?? "";
        if (closesBacktickPair($from)) {
          view.dispatch(insert().setMeta(codePairKey, { from: from - 1, to: from + 1 }));
          return true;
        }
        if (before.endsWith("`")) return false;

        // The opening tick can be typed after the closing one. Input rules
        // cannot recognize that pair because they only read before the caret.
        const after = $from.parent.textBetween(
          $from.parentOffset,
          $from.parent.content.size,
          "\n",
          "\n",
        );
        const match = /^([^`\n]+)`(?!`)/.exec(after);
        if (!match) return false;
        const end = from + match[1]!.length;
        let plain = true;
        view.state.doc.nodesBetween(from, end + 1, (node) => {
          if (node.isInline && (!node.isText || node.marks.length > 0)) plain = false;
        });
        if (!plain) return false;
        const tr = insert()
          .delete(end + 1, end + 2)
          .delete(from, from + 1);
        tr.addMark(from, end, type.create());
        tr.setSelection(TextSelection.create(tr.doc, from));
        tr.addStoredMark(type.create());
        view.dispatch(tr);
        return true;
      },
    },
    appendTransaction(transactions, oldState, state) {
      if (!state.selection.empty || oldState.selection.from === state.selection.from) return null;
      if (transactions.some((tr) => tr.docChanged)) return null;
      const pair = codePairKey.getState(state)?.find(({ to }) => to === state.selection.from);
      if (!pair) return null;
      const $start = state.doc.resolve(pair.from);
      const $end = state.selection.$from;
      if (!$start.sameParent($end) || $start.parent.type.spec.code) return null;
      if (
        $start.nodeBefore?.text?.endsWith("`") ||
        $end.nodeAfter?.text?.startsWith("`") ||
        !/^`[^`]+`$/.test(state.doc.textBetween(pair.from, pair.to))
      ) {
        return null;
      }
      let plain = true;
      state.doc.nodesBetween(pair.from, pair.to, (node) => {
        if (node.isInline && (!node.isText || node.marks.length > 0)) plain = false;
      });
      if (!plain) return null;
      const tr = state.tr.delete(pair.to - 1, pair.to).delete(pair.from, pair.from + 1);
      tr.addMark(pair.from, pair.to - 2, type.create());
      tr.setSelection(TextSelection.create(tr.doc, pair.to - 2));
      tr.removeStoredMark(type);
      return tr;
    },
  });
}

/**
 * Whether a backtick typed at `$pos` would complete an empty `` pair. The
 * backtick before `$pos` only opens one when earlier backticks are all paired.
 */
function closesBacktickPair($pos: ResolvedPos): boolean {
  return (
    $pos.parent.isTextblock &&
    !$pos.parent.type.spec.code &&
    /(^|[^`])`$/.test($pos.nodeBefore?.text ?? "") &&
    literalBackticksBefore($pos) % 2 === 1
  );
}

/**
 * Layouts where backtick is a dead key type it through composition, and the
 * pair handler above skips composing input. Read the pair
 * from the composed insert instead; dispatching mid-composition would break it.
 */
function composedCodePair(tr: Transaction): CodePair | undefined {
  if (tr.getMeta("composition") === undefined || tr.steps.length !== 1) {
    return undefined;
  }

  const step = tr.steps[0];
  if (!(step instanceof ReplaceStep) || step.from !== step.to || step.slice.size !== 1) {
    return undefined;
  }

  if (step.slice.content.firstChild?.text !== "`") {
    return undefined;
  }

  if (!closesBacktickPair(tr.before.resolve(step.from))) {
    return undefined;
  }

  return { from: step.from - 1, to: step.from + 1 };
}

/**
 * Tiptap's code mark excludes every other mark, which rejects the `bold+code`
 * spans markdown like `**\`x\`**` parses into and drops the whole insert.
 */
export const ComposerCodeExtension = Code.extend({
  excludes: "code",
  // The forward arrow leaves code through the caret stops at styled edges, so
  // the stock exit (inserting a space at the end of a line) is not needed.
  exitable: false,
  // Code reads left to right inside an Arabic or Hebrew line, and the isolate
  // keeps its punctuation from trading places with the text around it.
  addOptions() {
    return { ...this.parent!(), HTMLAttributes: { dir: "ltr" } };
  },
  addProseMirrorPlugins() {
    return [...(this.parent?.() ?? []), codePairCaretPlugin(this.type)];
  },
  // Tiptap's rule reads back from the caret, so after a literal `enabled` the
  // next typed backtick would reuse its closing backtick and wrap ` and ` in
  // code. Backticks pair left to right, so skip an opener that closes a pair.
  addInputRules() {
    return (this.parent?.() ?? []).map(
      (rule) =>
        new InputRule({
          find: rule.find,
          undoable: rule.undoable,
          handler: (props) => {
            if (
              literalBackticksBefore(props.state.doc.resolve(props.range.from)) % 2 === 1 ||
              touchesMarkdownSource(props.state, props.range.from, props.range.to)
            ) {
              return null;
            }

            return rule.handler(props);
          },
        }),
    );
  },
});

/** Counts backticks typed as plain text before `$pos` in its textblock; code text never pairs. */
function literalBackticksBefore($pos: ResolvedPos): number {
  let count = 0;
  $pos.parent.forEach((node, offset) => {
    if (offset >= $pos.parentOffset) return;
    if (!node.isText) {
      count = 0;
      return;
    }
    if (node.marks.some((mark) => mark.type.spec.code)) return;

    const text = node.text!.slice(0, $pos.parentOffset - offset);
    count += [...text.matchAll(/(?<!`)`(?!`)/g)].length;
  });
  return count;
}

/**
 * Whether `from`-`to`, or the caret at `from`, is in shown Markdown source.
 * Typed delimiters there stay text until the caret leaves and the source is parsed.
 */
function touchesMarkdownSource(state: EditorState, from: number, to: number): boolean {
  const type = state.schema.marks[MARKDOWN_SOURCE_MARK];
  if (!type) return false;
  if (from < to) return state.doc.rangeHasMark(from, to, type);
  const $pos = state.doc.resolve(from);
  return [$pos.nodeBefore, $pos.nodeAfter].some((node) => node && type.isInSet(node.marks));
}

// Code permits nested emphasis, so Tiptap's exclusion check cannot protect literal delimiters.
function markInputRuleOutsideCode(find: RegExp, type: MarkType) {
  const rule = markInputRule({ find, type });
  return new InputRule({
    find,
    handler: (props) => {
      const { state, range, match } = props;
      const code = state.schema.marks.code;
      const content = match[match.length - 1] ?? "";
      const textStart = range.from + match[0].indexOf(content);
      const textEnd = textStart + content.length;
      if (touchesMarkdownSource(state, range.from, range.to)) return null;
      // CommonMark, and pasted text, leave delimiters that touch whitespace inside literal.
      if (/^\s|\s$/.test(content)) return null;
      if (
        code &&
        (state.doc.rangeHasMark(range.from + match[0].search(/\S/), textStart, code) ||
          state.doc.rangeHasMark(textEnd, state.selection.from, code))
      ) {
        return null;
      }
      return rule.handler(props);
    },
  });
}

const SURROUND_MARKS: Record<string, string> = { "`": "code", "*": "italic", _: "italic" };

export function surroundSelectionWithMark(
  state: EditorState,
  from: number,
  to: number,
  marker: string,
) {
  const markType = state.schema.marks[SURROUND_MARKS[marker] ?? ""];
  if (!markType || touchesMarkdownSource(state, from, to)) return null;
  const $from = state.doc.resolve(from);
  if (!$from.sameParent(state.doc.resolve(to)) || !$from.parent.type.allowsMarkType(markType)) {
    return null;
  }
  // Inline markdown cannot span lines, so keep literal wrapping across hard breaks.
  let crossesLine = false;
  state.doc.nodesBetween(from, to, (node) => {
    if (node.type.name === "hardBreak") crossesLine = true;
    return !crossesLine;
  });
  if (crossesLine) return null;
  const tr = state.tr.addMark(from, to, markType.create());
  // Nearby delimiters can change how the saved span parses. Atoms are opaque
  // to inline markdown, so use a placeholder instead of parsing their sources.
  const children: ProseMirrorNode[] = [];
  tr.doc.resolve(from).parent.forEach((node) => {
    children.push(
      node.isAtom && !node.isText && node.type.name !== "hardBreak"
        ? state.schema.text("\uFFFC", node.marks)
        : node,
    );
  });
  const paragraph = state.schema.nodes.paragraph!.create(null, children);
  const markdown = serializeEditorDoc(state.doc.type.create(null, paragraph)).value;
  const rebuilt = buildTiptapContent(markdown, () => null, { blocks: false });
  const restored = state.schema.nodeFromJSON({ type: "doc", content: rebuilt });
  return paragraph.content.eq(restored.firstChild!.content) ? tr : null;
}

/**
 * The composer writes italic and bold as `*text*` and `**text**`, so it keeps
 * only the `*` shortcuts. Tiptap's `_` rules fire on identifiers like
 * `node_modules` or `__init__` and format back to an earlier underscore.
 */
export const ComposerItalicExtension = Italic.extend({
  addInputRules() {
    return [markInputRuleOutsideCode(starInputRegex, this.type)];
  },
});

export const ComposerBoldExtension = Bold.extend({
  addInputRules() {
    return [markInputRuleOutsideCode(boldStarInputRegex, this.type)];
  },
});

export const ComposerStrikeExtension = Strike.extend({
  addInputRules() {
    return [markInputRuleOutsideCode(strikeInputRegex, this.type)];
  },
});

/**
 * Tiptap's block chords can nest blocks inside quotes that the serializer cannot write,
 * silently dropping their text from stored drafts.
 */
function withoutBlockChords<Shortcuts extends Record<string, unknown>>(
  shortcuts: Shortcuts | undefined,
  drop: readonly string[],
): Shortcuts {
  return Object.fromEntries(
    Object.entries(shortcuts ?? {}).filter(([key]) => !drop.includes(key)),
  ) as Shortcuts;
}

// Markdown supports one paragraph followed by nested lists per item.
const LIST_ITEM_CONTENT = "paragraph list*";

/** Task lists come from `- [ ]` alone; Mod-Shift-9 would nest one in a quote. */
export const ComposerTaskListExtension = TaskList.extend({
  addKeyboardShortcuts() {
    return withoutBlockChords(this.parent?.(), ["Mod-Shift-9"]);
  },
});

/** Tiptap's nesting shortcuts leave indent unchanged, so rebuilding the draft undoes them. */
const LIST_NESTING_KEYS = ["Tab", "Shift-Tab"];

export const ComposerTaskItemExtension = TaskItem.extend({
  content: LIST_ITEM_CONTENT,
  addAttributes() {
    return {
      ...this.parent?.(),
      indent: { default: "" },
      markerSpace: { default: " " },
      contentSpace: { default: null },
    };
  },
  addKeyboardShortcuts() {
    return withoutBlockChords(this.parent?.(), LIST_NESTING_KEYS);
  },
}).configure({ nested: true });

export const ComposerCodeBlockExtension = CodeBlock.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      language: { default: "" },
      fence: { default: "```" },
      close: { default: "\n```" },
    };
  },
  addKeyboardShortcuts() {
    return {
      ...withoutBlockChords(this.parent?.(), ["Mod-Alt-c"]),
      Backspace: () => unwrapCodeBlockAtStart(this.editor),
    };
  },
});

// Joining with the previous line would lose the fence and leave stray code lines.
function unwrapCodeBlockAtStart(editor: Editor): boolean {
  const { $from, empty } = editor.state.selection;
  if (!empty || $from.parent.type.name !== "codeBlock" || $from.parentOffset !== 0) return false;
  const { schema } = editor.state;
  const paragraphs = $from.parent.textContent
    .split("\n")
    .map((line) => schema.nodes.paragraph!.create(null, line ? schema.text(line) : null));
  const start = $from.before();
  const tr = editor.state.tr.replaceWith(start, $from.after(), paragraphs);
  editor.view.dispatch(tr.setSelection(TextSelection.create(tr.doc, start + 1)));
  return true;
}

function codeBlockSource(
  node: ProseMirrorNode,
  followed: boolean,
): {
  open: string;
  content: string;
  close: string;
} {
  const attrs = node.attrs as Record<string, unknown>;
  let fence = typeof attrs.fence === "string" && attrs.fence ? attrs.fence : "```";
  const language = typeof attrs.language === "string" ? attrs.language : "";
  let close = typeof attrs.close === "string" ? attrs.close : "";
  const content = node.textContent;
  // Use a longer fence when code contains a closing fence.
  const longest = Math.max(
    0,
    ...content
      .split("\n")
      .filter((line) => isClosingFence(line.replace(/^ {1,3}/, ""), fence))
      .map((line) => /^ {0,3}([`~]+)/.exec(line)![1]!.length),
  );
  if (longest > 0) {
    fence = fence[0]!.repeat(longest + 1);
    if (close) close = `\n${fence}`;
  }
  // Close before a following block so rebuilding does not absorb it as code.
  if (!close && followed) close = `\n${fence}`;
  return { open: `${fence}${language}${content ? "\n" : ""}`, content, close };
}

const ComposerListItemExtension = ListItem.extend({
  content: LIST_ITEM_CONTENT,
  addAttributes() {
    return {
      ...this.parent?.(),
      indent: { default: "" },
      marker: { default: "-" },
      space: { default: " " },
    };
  },
  addCommands() {
    return {
      ...this.parent?.(),
      // Tiptap's Cmd/Option/Shift+Backspace join backward, which would nest an item under the one above.
      joinBackward:
        () =>
        ({ state, dispatch }) =>
          ((listItemTypeAt(state.selection.$from) !== null ||
            startsBelowList(state.selection.$from)) &&
            joinTextblockBackward(state, dispatch)) ||
          joinBackward(state, dispatch),
      // Cmd/Option+Delete join forward, which would nest the next item under this one.
      joinForward:
        () =>
        ({ state, dispatch }) =>
          (listItemTypeAt(state.selection.$from) !== null && deleteAcrossList(state, dispatch)) ||
          joinForward(state, dispatch),
    };
  },
  addKeyboardShortcuts() {
    return {
      ...withoutBlockChords(this.parent?.(), LIST_NESTING_KEYS),
      // Replacing Tiptap's Backspace drops its undoInputRule, which keeps a just-typed "+ " literal.
      Backspace: () => this.editor.commands.undoInputRule() || backspaceAcrossList(this.editor),
      Delete: () => deleteAcrossList(this.editor.state, this.editor.view.dispatch),
    };
  },
  // ProseMirror can reuse the parent list when only an item's marker changes.
  // Item metadata lets CSS resize its gutter through CommonMark's nine-digit limit.
  renderHTML({ node, HTMLAttributes }) {
    const marker = String(node.attrs.marker);
    return [
      "li",
      mergeAttributes(HTMLAttributes, {
        "data-marker": marker,
        "data-marker-width": Math.min(marker.length, 10),
      }),
      0,
    ];
  },
});

export const ComposerListExtensions = [
  BulletList.extend({
    addProseMirrorPlugins() {
      return [
        ...(this.parent?.() ?? []),
        listNormalizationPlugin(() => this.editor.view.composing),
      ];
    },
    addKeyboardShortcuts() {
      return withoutBlockChords(this.parent?.(), ["Mod-Shift-8"]);
    },
  }),
  OrderedList.extend({
    addKeyboardShortcuts() {
      return withoutBlockChords(this.parent?.(), ["Mod-Shift-7"]);
    },
  }),
  ComposerListItemExtension,
];

const ComposerBlockquoteExtension = Blockquote.extend({
  content: "paragraph+",
  addAttributes() {
    return { ...this.parent?.(), prefix: { default: "> " } };
  },
  addKeyboardShortcuts() {
    return withoutBlockChords(this.parent?.(), ["Mod-Shift-b"]);
  },
});

const ComposerHorizontalRuleExtension = HorizontalRule.extend({
  addAttributes() {
    return { ...this.parent?.(), source: { default: "---" } };
  },
  addProseMirrorPlugins() {
    return [
      ...(this.parent?.() ?? []),
      new Plugin({
        appendTransaction: (transactions, _, state) => {
          if (!transactions.some((tr) => tr.docChanged)) return null;
          if (state.doc.lastChild?.type.name !== "horizontalRule") return null;
          return state.tr.insert(state.doc.content.size, state.schema.nodes.paragraph!.create());
        },
      }),
    ];
  },
});

function isTrailingLineAfterRule(doc: ProseMirrorNode, index: number): boolean {
  const block = doc.child(index);
  return (
    index === doc.childCount - 1 &&
    index > 0 &&
    block.type.name === "paragraph" &&
    block.content.size === 0 &&
    doc.child(index - 1).type.name === "horizontalRule"
  );
}

const ComposerHeadingExtension = Heading.extend({
  addAttributes() {
    return { ...this.parent?.(), space: { default: " " } };
  },
  addKeyboardShortcuts() {
    return {};
  },
});

export const ComposerBlockExtensions = [
  ComposerBlockquoteExtension,
  ComposerHorizontalRuleExtension,
  ComposerHeadingExtension,
];

function randomNodeKey(): string {
  // oxlint-disable-next-line effecttsgo/global-random -- ProseMirror node keys are built outside Effect.
  return `tiptap-${Math.random().toString(36).slice(2)}`;
}

interface TaskLinePrefix {
  indent: string;
  checked: boolean;
  markerSpace: string;
  contentSpace: string;
}

function parseTaskPrefix(head: string): { prefix: TaskLinePrefix; markerLength: number } | null {
  const match = head.match(/^([ \t]*)-([ \t]+)\[([ xX])\]([ \t]*)/);
  if (!match) return null;
  const after = head.slice(match[0].length);
  if (after.length > 0 && !match[4]) return null;
  return {
    prefix: {
      indent: match[1] ?? "",
      checked: (match[3] ?? " ").toLowerCase() === "x",
      markerSpace: match[2]!,
      contentSpace: match[4]!,
    },
    markerLength: match[0].length,
  };
}

// The owner may be offscreen or edited since recording started. Use the Markdown that will be rebuilt.
export function richTextAppendBoundary(
  text: string,
  transcript: string,
): "line" | "mark" | "space" | undefined {
  const start = text.lastIndexOf("\n") + 1;
  const line = text.slice(start);
  const block = parseOpeningFence(line) || RULE_LINE.test(line);
  const bareMarker = parseListPrefix(line)?.markerLength === line.length && !/[ \t]$/.test(line);
  if (!block && !bareMarker && !/[*_~`]$/.test(line)) return;

  // Match the editor's column-zero fences. Markdown also accepts indented openers.
  let fence: string | undefined;
  for (const previous of text.slice(0, start).split("\n")) {
    if (!fence) fence = parseOpeningFence(previous)?.fence;
    else if (isClosingFence(previous, fence)) fence = undefined;
  }
  if (fence) return isClosingFence(line, fence) ? "line" : undefined;
  if (block) return "line";
  if (bareMarker) return "space";

  // The sent message also recognizes underscore emphasis. Only force a space if the mark would break.
  const underscores = line.endsWith("_");
  if (inlineMarkdownUnitMarks(line, underscores).at(-1) !== null) return;
  const joined = inlineMarkdownUnitMarks(line + transcript.slice(0, 2), underscores);
  return joined[line.length - 1] === null ? "mark" : "space";
}

type ListLinePrefix =
  | ({ kind: "task" } & TaskLinePrefix)
  | { kind: "bullet" | "ordered"; indent: string; marker: string; space: string };

function trackDiffHunk(lineAt: (index: number) => string | undefined) {
  // Context consumes a line from both ranges. Additions and deletions consume one.
  let oldLeft = 0;
  let newLeft = 0;
  let blankIsContext = false;
  const take = (line: string) => {
    if (line === "" || line.startsWith(" ")) {
      oldLeft -= 1;
      newLeft -= 1;
    } else if (line.startsWith("-")) oldLeft -= 1;
    else if (line.startsWith("+")) newLeft -= 1;
    else return line.startsWith("\\ ");
    return true;
  };
  // Git reads an empty line as context, because copying often drops its only space. One also
  // follows a cut-off hunk, so it is context only when the lines from it use up both ranges exactly.
  const completesFrom = (start: number) => {
    const left = [oldLeft, newLeft] as const;
    let fits = true;
    for (let index = start; fits && (oldLeft > 0 || newLeft > 0); index += 1) {
      const source = lineAt(index);
      fits =
        source !== undefined &&
        (source.includes("\n") ? source.split("\n").every(take) : take(source)) &&
        oldLeft >= 0 &&
        newLeft >= 0;
    }
    [oldLeft, newLeft] = left;
    return fits;
  };
  const consume = (line: string, index: number, alone: boolean) => {
    const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: |$)/.exec(line);
    if (header) {
      oldLeft = Number(header[1] ?? 1);
      newLeft = Number(header[2] ?? 1);
      blankIsContext = false;
      return true;
    }
    if (oldLeft + newLeft <= 0) return false;
    if (line === "" && !blankIsContext) blankIsContext = alone && completesFrom(index);
    if ((line === "" && !blankIsContext) || !take(line)) oldLeft = newLeft = 0;
    else if (oldLeft + newLeft >= 0) return true;
    return false;
  };
  return (index: number) => {
    const source = lineAt(index);
    if (source === undefined) return false;
    if (!source.includes("\n")) return consume(source, index, true);
    // Editable math can hold several patch lines in a single paragraph.
    return source.split("\n").every((line) => consume(line, index, false));
  };
}

/** Reads only the empty and diff-like lines around each position, so typing a list marker never walks the draft. */
function dropDiffHunkLines(doc: ProseMirrorNode, positions: Set<number>): void {
  // Any other block ends a hunk.
  const lineAt = (index: number) => {
    const node = doc.maybeChild(index);
    return node?.type.name === "paragraph" ? paragraphText(node) : undefined;
  };
  let scanned = 0;
  for (const pos of [...positions].sort((a, b) => a - b)) {
    const $pos = doc.resolve(pos);
    if ($pos.depth !== 0 || $pos.index() < scanned) continue;
    let header = $pos.index() - 1;
    while (header >= scanned && /^(?:$|[ +\-\\])/.test(lineAt(header) ?? ".")) header -= 1;
    scanned = $pos.index() + 1;
    if (header < 0 || !lineAt(header)?.startsWith("@@ ")) continue;
    const inHunk = trackDiffHunk(lineAt);
    let index = header;
    let linePos = $pos.posAtIndex(header);
    while (inHunk(index)) {
      positions.delete(linePos);
      linePos += doc.child(index).nodeSize;
      index += 1;
    }
    scanned = Math.max(scanned, index);
  }
}

function parseListPrefix(line: string): { prefix: ListLinePrefix; markerLength: number } | null {
  const task = parseTaskPrefix(line);
  if (task) return { prefix: { kind: "task", ...task.prefix }, markerLength: task.markerLength };
  const ordered = /^([ \t]*)(\d{1,9}[.)])((?:[ \t]+)|$)/.exec(line);
  if (ordered) {
    return {
      prefix: { kind: "ordered", indent: ordered[1]!, marker: ordered[2]!, space: ordered[3]! },
      markerLength: ordered[0].length,
    };
  }
  const bullet = /^([ \t]*)([-*+])((?:[ \t]+)|$)/.exec(line);
  if (bullet) {
    return {
      prefix: { kind: "bullet", indent: bullet[1]!, marker: bullet[2]!, space: bullet[3]! },
      markerLength: bullet[0].length,
    };
  }
  return null;
}

/** Only changed top-level paragraphs can acquire a literal list prefix outside an input rule. */
function listNormalizationPlugin(isComposing: () => boolean) {
  const key = new PluginKey<Set<number>>("composerListNormalization");
  return new Plugin<Set<number>>({
    key,
    state: {
      init: () => new Set<number>(),
      // Each state owns its copy because appendTransaction rewrites it in place.
      apply(tr, value) {
        const next = tr.getMeta(key) as Set<number> | undefined;
        return new Set(next ?? value);
      },
    },
    props: {
      handleDOMEvents: {
        // ProseMirror tags the DOM flush after compositionend as composition, so nothing else would normalize.
        compositionend(view) {
          // oxlint-disable-next-line effecttsgo/global-timers -- a ProseMirror DOM handler, outside Effect.
          setTimeout(() => {
            if (!view.isDestroyed && !view.composing && (key.getState(view.state)?.size ?? 0) > 0) {
              view.dispatch(view.state.tr);
            }
          });
          return false;
        },
      },
    },
    appendTransaction(transactions, oldState, state) {
      const prior = key.getState(oldState) ?? new Set<number>();
      const pending = key.getState(state)!;
      pending.clear();
      // Tiptap's undoInputRule (Backspace right after a rule) restores the typed text on purpose.
      const undoesInputRule = oldState.plugins.some(
        (plugin) => plugin.spec.isInputRules && plugin.getState(oldState),
      );
      if (undoesInputRule || transactions.some(isHistoryTransaction)) {
        return null;
      }
      if (prior.size === 0 && !transactions.some((tr) => tr.docChanged)) return null;
      const changes = combineTransactionSteps(oldState.doc, [...transactions]);
      for (const pos of prior) {
        const mapped = changes.mapping.mapResult(pos, 1);
        if (!mapped.deleted) pending.add(mapped.pos);
      }
      for (const { newRange } of getChangedRanges(changes)) {
        state.doc.nodesBetween(newRange.from, newRange.to, (node, pos) => {
          if (node.type.name !== "paragraph") return false;
          const parsed = parseListPrefix(paragraphText(node));
          // Typing after a marker left literal keeps it literal; only an edit reaching the marker converts.
          if (parsed && newRange.from <= pos + 1 + parsed.markerLength) pending.add(pos);
          return false;
        });
      }
      // The next non-composition transaction can normalize after the browser finishes its DOM edits.
      if (isComposing() || transactions.some((tr) => tr.getMeta("composition") != null))
        return null;

      if (!pending.size) return null;
      dropDiffHunkLines(state.doc, pending);
      const tr = state.tr;
      for (const pos of [...pending].sort((a, b) => b - a)) {
        pending.delete(pos);
        if (state.doc.resolve(pos).depth !== 0) continue;
        const node = state.doc.nodeAt(pos);
        if (node?.type.name !== "paragraph") continue;
        const text = paragraphText(node);
        const parsed = parseListPrefix(text);
        // Input rules only introduce unindented top-level lists; keep the same boundary here.
        if (!parsed || parsed.prefix.indent) continue;
        const { prefix, markerLength } = parsed;
        if (
          Object.values(state.schema.marks).some((mark) => node.rangeHasMark(0, markerLength, mark))
        )
          continue;
        const active = state.selection.$from.depth === 1 && state.selection.$from.before(1) === pos;
        const content = text.slice(markerLength);
        // Keep `- ` and unfinished task markers literal while the user is entering the gesture.
        if (
          active &&
          (prefix.kind === "task"
            ? !prefix.contentSpace
            : prefix.kind === "bullet" &&
              prefix.marker === "-" &&
              (!content || /^\[(?:[ xX]\]?)?$/.test(content)))
        ) {
          pending.add(pos);
          continue;
        }
        if (prefix.kind !== "task" && !prefix.space) continue;
        const listType =
          state.schema.nodes[
            prefix.kind === "task"
              ? "taskList"
              : prefix.kind === "ordered"
                ? "orderedList"
                : "bulletList"
          ];
        if (!listType) continue;
        const attrs =
          prefix.kind === "ordered" ? { start: Number.parseInt(prefix.marker, 10) || 1 } : {};
        const $from = tr.doc.resolve(pos + 1);
        const range = $from.blockRange();
        const wrapping = range && findWrapping(range, listType, attrs);
        if (!range || !wrapping) continue;
        tr.wrap(range, wrapping);
        tr.setNodeMarkup(
          pos + 1,
          undefined,
          prefix.kind === "task"
            ? {
                checked: prefix.checked,
                indent: prefix.indent,
                markerSpace: prefix.markerSpace,
                contentSpace: prefix.contentSpace,
              }
            : { indent: prefix.indent, marker: prefix.marker, space: prefix.space },
        );
        tr.delete(pos + 3, pos + 3 + markerLength);
        joinCompatibleLists(tr, pos + tr.doc.nodeAt(pos)!.nodeSize);
        joinCompatibleLists(tr, pos);
      }
      if (!tr.docChanged) return null;
      const mapped = new Set(
        [...pending].flatMap((pos) => {
          const result = tr.mapping.mapResult(pos, 1);
          return result.deleted ? [] : [result.pos];
        }),
      );
      return tr.setMeta(key, mapped);
    },
  });
}

function paragraphText(node: ProseMirrorNode): string {
  return node.textBetween(0, node.content.size, undefined, "\ufffc");
}

/** Rebuilding from Markdown merges adjacent lists of one type whose markers share a delimiter. */
export function joinCompatibleLists(tr: Transaction, pos: number): void {
  const $pos = tr.doc.resolve(pos);
  const before = $pos.nodeBefore;
  const after = $pos.nodeAfter;
  const delimiter = (list: ProseMirrorNode) =>
    String(list.firstChild?.attrs.marker ?? "").slice(-1);
  if (
    before &&
    after &&
    before.type === after.type &&
    delimiter(before) === delimiter(after) &&
    canJoin(tr.doc, pos)
  ) {
    tr.join(pos);
  }
}

function listKey(prefix: ListLinePrefix): string {
  if (prefix.kind === "task") return "task";
  if (prefix.kind === "ordered") return `ordered:${prefix.marker.slice(-1)}`;
  return `bullet:${prefix.marker}`;
}

type InlineJson = Record<string, unknown>;
type AtomJson = { type: string; attrs: Record<string, unknown> };

interface DocLine {
  list: ListLinePrefix | null;
  inline: InlineJson[];
}

/** Null for a `$name` or `model:` reference the resolver does not know: it stays editable text. */
function atomJsonForSegment(
  segment: Exclude<ReturnType<typeof splitPromptIntoComposerSegments>[number], { type: "text" }>,
  chips: ChipResolver,
): AtomJson | null {
  if (segment.type === "mention") {
    return {
      type: "composer-mention",
      attrs: { path: segment.path, source: segment.source },
    };
  }
  if (segment.type === "secret") {
    return { type: "composer-secret", attrs: { name: segment.name, source: segment.source } };
  }
  if (segment.type === "skill") {
    const meta = chips.skill(segment.name);
    if (!meta) return null;
    return {
      type: "composer-skill",
      attrs: {
        skillName: segment.name,
        skillLabel: meta.label,
        skillDescription: meta.description,
      },
    };
  }
  if (segment.type === "model") {
    if (!chips.model(segment.instanceId, segment.model)) return null;
    return {
      type: "composer-model",
      attrs: { instanceId: segment.instanceId, model: segment.model, source: segment.source },
    };
  }
  if (segment.type === "citation") {
    return {
      type: "composer-citation",
      attrs: { citation: segment.citation, source: segment.source, citeKey: randomNodeKey() },
    };
  }
  return {
    type: "composer-context-reference",
    attrs: {
      kind: segment.kind,
      contextId: segment.contextId,
      label: segment.label,
      source: segment.source,
    },
  };
}

interface PendingItem {
  prefix: ListLinePrefix;
  content: InlineJson[];
  children: PendingList[];
}

interface PendingList {
  key: string;
  items: PendingItem[];
}

function listJson(list: PendingList): InlineJson {
  const first = list.items[0]!.prefix;
  const items = list.items.map((item) => {
    const content = [
      { type: "paragraph", content: item.content },
      ...item.children.map((child) => listJson(child)),
    ];
    if (item.prefix.kind === "task") {
      return {
        type: "taskItem",
        attrs: {
          checked: item.prefix.checked,
          indent: item.prefix.indent,
          markerSpace: item.prefix.markerSpace,
          contentSpace: item.prefix.contentSpace,
        },
        content,
      };
    }
    return {
      type: "listItem",
      attrs: { indent: item.prefix.indent, marker: item.prefix.marker, space: item.prefix.space },
      content,
    };
  });
  if (first.kind === "task") return { type: "taskList", content: items };
  if (first.kind === "ordered") {
    return {
      type: "orderedList",
      attrs: { start: Number.parseInt(first.marker, 10) || 1 },
      content: items,
    };
  }
  return { type: "bulletList", content: items };
}

function textJsonForSpan(text: string, marks: RichTextMark[]): Record<string, unknown> {
  const json: Record<string, unknown> = { type: "text", text };
  if (marks.length > 0) {
    json.marks = [...marks]
      .sort((a, b) => MARK_NESTING_ORDER.indexOf(a) - MARK_NESTING_ORDER.indexOf(b))
      .map((mark) => ({ type: MARK_TO_TIPTAP[mark] }));
  }
  return json;
}

/** Keeps literalLength leading characters unstyled so path queries reach file search unchanged. */
export function buildTiptapContent(
  value: string,
  skillLabelFor: (name: string) => SkillMeta | null,
  options?: {
    styling?: boolean;
    blocks?: boolean;
    literalText?: boolean;
    literalLength?: number;
    isKnownModel?: IsKnownModel;
  },
): Record<string, unknown>[] {
  const chips = { skill: skillLabelFor, model: options?.isKnownModel ?? NO_MODELS };
  if (options?.literalText) {
    return value.split("\n").map((line) => ({
      type: "paragraph",
      ...(line ? { content: [{ type: "text", text: line }] } : {}),
    }));
  }
  const styling = options?.styling ?? true;
  const blockSyntax = styling && (options?.blocks ?? true);
  let sentinel = "\uFFFC";
  for (let codePoint = 0xe000; value.includes(sentinel); codePoint += 1) {
    sentinel = String.fromCodePoint(codePoint);
  }
  const atoms: InlineJson[] = [];
  const atomSources: string[] = [];
  const literal = value.slice(0, options?.literalLength ?? 0);
  const remainder = value.slice(literal.length);
  // A ```math fence is a code block when block syntax is on; leave it to the fence loop.
  const formulas = composerMathRanges(remainder, markdownMathRanges).filter((formula) => {
    const start = literal.length + formula.start;
    if (!blockSyntax || (start > 0 && value[start - 1] !== "\n")) return true;
    const lineEnd = remainder.indexOf("\n", formula.start);
    return !parseOpeningFence(remainder.slice(formula.start, lineEnd < 0 ? undefined : lineEnd));
  });
  let offset = 0;
  const chunks: Array<{ text: string } | { source: string }> = [];
  for (const formula of formulas) {
    chunks.push({ text: remainder.slice(offset, formula.start) }, { source: formula.source });
    offset = formula.end;
  }
  chunks.push({ text: remainder.slice(offset) });
  // Math stays editable source. Shield its commands and Markdown-like markers
  // from styling and context-chip parsing, then restore ordinary text nodes.
  const text = chunks
    .map((chunk) => {
      if ("source" in chunk) {
        atoms.push(textJsonForSpan(chunk.source, []));
        atomSources.push(chunk.source);
        return sentinel;
      }
      return splitPromptIntoComposerSegments(chunk.text)
        .map((segment) => {
          if (segment.type === "text") return segment.text;
          const atom = atomJsonForSegment(segment, chips);
          if (!atom) return segment.source;
          atoms.push(atom);
          atomSources.push(segment.source);
          return sentinel;
        })
        .join("");
    })
    .join("");
  let atomIndex = 0;
  const buildInline = (content: string): InlineJson[] => {
    // The composer writes emphasis with `*`, so `_` stays text: pasted `__init__` must not become `**init**`.
    const spans = styling ? parseInlineMarkdown(content, false) : [{ text: content, marks: [] }];
    const inline: InlineJson[] = [];
    for (const span of spans) {
      span.text.split(sentinel).forEach((piece, index) => {
        if (index > 0) {
          const atom = atoms[atomIndex++]!;
          inline.push({ ...atom, marks: textJsonForSpan("", span.marks).marks });
        }
        if (piece) inline.push(textJsonForSpan(piece, span.marks));
      });
    }
    return inline;
  };
  const buildDocLine = (line: string): DocLine => {
    const parsed = blockSyntax ? parseListPrefix(line) : null;
    const content = parsed ? line.slice(parsed.markerLength) : line;
    return { list: parsed?.prefix ?? null, inline: buildInline(content) };
  };

  const sourceLines = text.split("\n");
  const entries: (
    | { code: Record<string, unknown> }
    | { rule: string }
    | { heading: { level: number; space: string; inline: InlineJson[] } }
    | { quote: { prefix: string; inline: InlineJson[] } }
    | { line: DocLine }
  )[] = [];
  const restoreSources = (line: string) =>
    line.includes(sentinel) ? line.replaceAll(sentinel, () => atomSources[atomIndex++]!) : line;

  // A hunk looks ahead of the line being built, so its lines get their atom sources up front.
  let sourceIndex = 0;
  const lineSources = blockSyntax
    ? sourceLines.map((line) =>
        line.includes(sentinel)
          ? line.replaceAll(sentinel, () => atomSources[sourceIndex++]!)
          : line,
      )
    : sourceLines;
  const inHunk = trackDiffHunk((index) => lineSources[index]);
  for (let index = 0; index < sourceLines.length; index += 1) {
    const line = sourceLines[index]!;
    if (index === 0 && literal) {
      entries.push({
        line: { list: null, inline: [textJsonForSpan(literal, []), ...buildInline(line)] },
      });
      continue;
    }
    if (blockSyntax && inHunk(index)) {
      entries.push({ line: { list: null, inline: buildInline(line) } });
      continue;
    }
    const opening = blockSyntax ? parseOpeningFence(line) : null;
    if (!opening) {
      if (blockSyntax && RULE_LINE.test(line)) {
        entries.push({ rule: line });
        continue;
      }
      const heading = blockSyntax ? /^(#{1,6})([ \t]+)([^\n]*)$/.exec(line) : null;
      if (heading) {
        entries.push({
          heading: {
            level: heading[1]!.length,
            space: heading[2]!,
            inline: buildInline(heading[3]!),
          },
        });
        continue;
      }
      const quote = blockSyntax ? /^(>[ \t]*)([^\n]*)$/.exec(line) : null;
      if (quote) entries.push({ quote: { prefix: quote[1]!, inline: buildInline(quote[2]!) } });
      else entries.push({ line: buildDocLine(line) });
      continue;
    }
    const language = restoreSources(opening.language);
    const body: string[] = [];
    let cursor = index + 1;
    let close = "";
    while (cursor < sourceLines.length) {
      const candidate = sourceLines[cursor]!;
      if (isClosingFence(candidate, opening.fence)) {
        close = `\n${candidate}`;
        break;
      }
      body.push(restoreSources(candidate));
      cursor += 1;
    }
    const closed = cursor < sourceLines.length;
    const content = body.join("\n");
    entries.push({
      code: {
        type: "codeBlock",
        attrs: { language, fence: opening.fence, close },
        ...(content ? { content: [{ type: "text", text: content }] } : {}),
      },
    });
    index = closed ? cursor : sourceLines.length;
  }

  const blocks: Record<string, unknown>[] = [];
  let rootLists: PendingList[] = [];
  let stack: { indent: string; list: PendingList; container: PendingList[] }[] = [];
  const flushLists = () => {
    for (const list of rootLists) blocks.push(listJson(list));
    rootLists = [];
    stack = [];
  };
  const openList = (container: PendingList[], key: string): PendingList => {
    const list = { key, items: [] };
    container.push(list);
    return list;
  };
  let openQuote: { prefix: string; content: InlineJson[][] } | null = null;
  const flushQuote = () => {
    if (!openQuote) return;
    blocks.push({
      type: "blockquote",
      attrs: { prefix: openQuote.prefix },
      content: openQuote.content.map((inline) => ({ type: "paragraph", content: inline })),
    });
    openQuote = null;
  };
  const isProseLine = (entry: (typeof entries)[number] | undefined, empty: boolean) =>
    entry !== undefined &&
    "line" in entry &&
    !entry.line.list &&
    (entry.line.inline.length === 0) === empty;
  for (const [entryIndex, entry] of entries.entries()) {
    if ("quote" in entry) {
      flushLists();
      if (openQuote && openQuote.prefix !== entry.quote.prefix) flushQuote();
      openQuote ??= { prefix: entry.quote.prefix, content: [] };
      openQuote.content.push(entry.quote.inline);
      continue;
    }
    // The serializer separates a quote or list from the prose after it with one blank line; it is not an empty paragraph.
    // After a list it precedes any empty paragraphs the user left, so those survive.
    // Markdown reads a numbered item that does not start at 1 straight after a line as more of that line.
    const afterProse = isProseLine(entries[entryIndex - 1], false) && isProseLine(entry, true);
    let proseIndex = entryIndex + 1;
    if (afterProse || (openQuote === null && rootLists.length > 0 && isProseLine(entry, true))) {
      while (isProseLine(entries[proseIndex], true)) proseIndex += 1;
    }
    const blockSeparator =
      (openQuote !== null || rootLists.length > 0) &&
      isProseLine(entry, true) &&
      isProseLine(entries[proseIndex], false);
    const next = entries[proseIndex];
    const laterListSeparator =
      afterProse &&
      next !== undefined &&
      "line" in next &&
      next.line.list?.kind === "ordered" &&
      Number.parseInt(next.line.list.marker, 10) !== 1;
    const following = entries[entryIndex + 1];
    const aboveDashRule =
      isProseLine(entries[entryIndex - 1], false) &&
      following !== undefined &&
      "rule" in following &&
      DASH_RULE_LINE.test(following.rule);
    flushQuote();
    if (blockSeparator || laterListSeparator || (aboveDashRule && isProseLine(entry, true))) {
      flushLists();
      continue;
    }
    if (
      aboveDashRule &&
      "line" in entry &&
      !entry.line.list &&
      entry.line.inline.length === 1 &&
      entry.line.inline[0]!.text === EMPTY_LINE_ABOVE_DASH_RULE &&
      !entry.line.inline[0]!.marks
    ) {
      flushLists();
      blocks.push({ type: "paragraph", content: [] });
      continue;
    }
    if ("code" in entry) {
      flushLists();
      blocks.push(entry.code);
      continue;
    }
    if ("rule" in entry) {
      flushLists();
      blocks.push({ type: "horizontalRule", attrs: { source: entry.rule } });
      continue;
    }
    if ("heading" in entry) {
      flushLists();
      blocks.push({
        type: "heading",
        attrs: { level: entry.heading.level, space: entry.heading.space },
        content: entry.heading.inline,
      });
      continue;
    }
    const line = entry.line;
    if (!line.list) {
      flushLists();
      blocks.push({ type: "paragraph", content: line.inline });
      continue;
    }
    const item: PendingItem = { prefix: line.list, content: line.inline, children: [] };
    const key = listKey(line.list);
    const indent = line.list.indent;
    for (;;) {
      const top = stack[stack.length - 1];
      if (!top) {
        stack.push({ indent, list: openList(rootLists, key), container: rootLists });
        continue;
      }
      if (top.indent === indent) {
        if (top.list.key !== key) top.list = openList(top.container, key);
        top.list.items.push(item);
        break;
      }
      if (top.indent !== "" && !indent.startsWith(top.indent)) {
        if (stack.length > 1) {
          stack.pop();
          continue;
        }
        top.indent = indent;
        if (top.list.key !== key) top.list = openList(top.container, key);
        top.list.items.push(item);
        break;
      }
      const parent = top.list.items[top.list.items.length - 1];
      if (!parent) {
        top.list.items.push(item);
        break;
      }
      const list = openList(parent.children, key);
      stack.push({ indent, list, container: parent.children });
      list.items.push(item);
      break;
    }
  }
  flushQuote();
  flushLists();
  return blocks;
}

/** Text appended to such a value belongs on the next line, or it breaks the divider or reopens the block. */
export function endsWithDividerOrClosedCodeBlock(value: string): boolean {
  const lastLine = value.slice(value.lastIndexOf("\n") + 1);
  if (!RULE_LINE.test(lastLine) && !isClosingFence(lastLine, lastLine.slice(0, 3))) return false;
  // Only the whole document tells them from a deleted `---` in a diff or a line of code.
  const last = buildTiptapContent(value, () => null).at(-1);
  return (
    last?.type === "horizontalRule" ||
    (last?.type === "codeBlock" && (last.attrs as { close: string }).close !== "")
  );
}

export function buildDocJson(
  value: string,
  skillLabelFor: (name: string) => SkillMeta | null,
  options?: { styling?: boolean; literalText?: boolean; isKnownModel?: IsKnownModel },
) {
  const content = buildTiptapContent(value, skillLabelFor, options);
  if (content.at(-1)?.type === "horizontalRule") content.push({ type: "paragraph" });
  return { type: "doc", content };
}

export interface RichRun {
  kind: "text" | "token" | "break" | "prefix";
  /** Flat document offset (atoms count 1, markers excluded). */
  flatStart: number;
  docLen: number;
  /** Markdown length (tokens expand to their source). */
  mdLen: number;
  openLen: number;
  closeLen: number;
  pmPos: number;
  mdStart: number;
  nodeName?: string;
}

// Shared by every caller that serializes the same doc, so it must not be mutated.
export interface RichDocMap {
  readonly value: string;
  readonly runs: ReadonlyArray<Readonly<RichRun>>;
  readonly docLength: number;
  readonly contextIds: ReadonlyArray<string>;
  // Collected once from `value`, so cursor mapping can skip reparsing fenced drafts.
  readonly contextReferences: ReadonlyArray<ComposerContextReferenceOccurrence>;
}

function readAtomSource(node: ProseMirrorNode): string {
  const attrs = node.attrs as Record<string, unknown>;
  switch (node.type.name) {
    case "composer-secret":
    case "composer-mention":
    case "composer-model":
    case "composer-citation":
    case "composer-context-reference":
      return typeof attrs.source === "string" ? attrs.source : "";
    case "composer-skill": {
      const name = typeof attrs.skillName === "string" ? attrs.skillName : "";
      return name ? `$${name}` : "";
    }
    default:
      return "";
  }
}

interface RichAccumulator {
  runs: RichRun[];
  value: string;
  flat: number;
  md: number;
}

function pushBreakRun(acc: RichAccumulator, position?: number): void {
  const previous = acc.runs[acc.runs.length - 1];
  const pmPos = position ?? (previous ? previous.pmPos + previous.docLen : 1);
  acc.runs.push({
    kind: "break",
    flatStart: acc.flat,
    docLen: 1,
    mdLen: 1,
    openLen: 0,
    closeLen: 0,
    pmPos,
    mdStart: acc.md,
  });
  acc.value += "\n";
  acc.flat += 1;
  acc.md += 1;
}

function horizontalRuleSource(block: ProseMirrorNode): string {
  const source = (block.attrs as Record<string, unknown>).source;
  return typeof source === "string" && source ? source : "---";
}

// A blank line keeps prose out of a quote or list (lazy continuation) and a dash rule from
// underlining the line above into a setext heading; an empty paragraph already separates them.
function needsBlankLineBetween(blocks: readonly ProseMirrorNode[], index: number): boolean {
  const previous = blocks[index - 1]!;
  const block = blocks[index]!;
  const isEmptyParagraph = (node: ProseMirrorNode | undefined) =>
    node?.type.name === "paragraph" && node.content.size === 0;
  if (LIST_NODE_NAMES.has(previous.type.name)) {
    let next = index;
    while (isEmptyParagraph(blocks[next])) next += 1;
    return blocks[next]?.type.name === "paragraph";
  }
  if (previous.type.name === "blockquote") {
    return block.type.name === "paragraph" && block.content.size > 0;
  }
  if (previous.type.name === "paragraph" && previous.content.size > 0) {
    let next = index;
    while (isEmptyParagraph(blocks[next])) next += 1;
    const marker = String(blocks[next]?.firstChild?.attrs.marker ?? "");
    if (blocks[next]?.type.name === "orderedList" && Number.parseInt(marker, 10) !== 1) return true;
  }
  return (
    block.type.name === "horizontalRule" &&
    previous.type.name === "paragraph" &&
    previous.content.size > 0 &&
    DASH_RULE_LINE.test(horizontalRuleSource(block))
  );
}

function isOnlyEmptyLineAboveDashRule(blocks: readonly ProseMirrorNode[], index: number): boolean {
  const previous = blocks[index - 1];
  const next = blocks[index + 1];
  return (
    blocks[index]!.content.size === 0 &&
    previous?.type.name === "paragraph" &&
    previous.content.size > 0 &&
    next?.type.name === "horizontalRule" &&
    DASH_RULE_LINE.test(horizontalRuleSource(next))
  );
}

// Blank-line runs own no document characters; offsets clamp to the start of the next block.
function pushBlankLineRun(acc: RichAccumulator, pmPos: number): void {
  acc.runs.push({
    kind: "prefix",
    flatStart: acc.flat,
    docLen: 0,
    mdLen: 1,
    openLen: 0,
    closeLen: 0,
    pmPos,
    mdStart: acc.md,
  });
  acc.value += "\n";
  acc.md += 1;
}

// Moves an offset into a parsed `value` past the blank lines its serialization inserted,
// treating other differences as same-length rewrites. When the two
// strings do not align that way end to end, the offset is returned unmapped.
export function serializedMarkdownOffset(
  value: string,
  serialized: string,
  offset: number,
): number {
  if (value === serialized) return offset;
  let index = 0;
  let mapped = 0;
  let target = -1;
  while (index < value.length && mapped < serialized.length) {
    if (index === offset && target < 0) target = mapped;
    if (value[index] === serialized[mapped] || serialized[mapped] !== "\n") index += 1;
    mapped += 1;
  }
  if (index !== value.length || mapped !== serialized.length) return offset;
  return target < 0 ? mapped + (offset - index) : target;
}

// Reuse mark normalization for unchanged fragments, not document-relative offsets.
const normalizedInlineContents = new WeakMap<Fragment, ReturnType<typeof normalizeInlineContent>>();

function normalizeInlineContent(content: Fragment) {
  const children: ProseMirrorNode[] = [];
  content.forEach((child) => {
    if (!child.isText || child.marks.some((mark) => mark.type.name === "code")) {
      children.push(child);
      return;
    }
    const text = child.text!;
    const start = text.length - text.trimStart().length;
    const end = Math.max(start, text.trimEnd().length);
    let offset = 0;
    for (const boundary of [start, end, text.length]) {
      if (boundary > offset) children.push(child.cut(offset, boundary));
      offset = boundary;
    }
  });
  for (const mark of MARK_NESTING_ORDER) {
    if (mark === "code") continue;
    for (const direction of [1, -1]) {
      let hasContent = false;
      for (
        let index = direction === 1 ? 0 : children.length - 1;
        index >= 0 && index < children.length;
        index += direction
      ) {
        const child = children[index]!;
        if (
          child.type.name === "hardBreak" ||
          !child.marks.some((item) => item.type.name === mark)
        ) {
          hasContent = false;
        } else if (
          child.isText &&
          !child.marks.some((item) => item.type.name === "code") &&
          /^\s+$/.test(child.text!)
        ) {
          if (!hasContent)
            children[index] = child.mark(child.marks.filter((item) => item.type.name !== mark));
        } else {
          hasContent = true;
        }
      }
    }
  }
  const markEnds = new Map<RichTextMark, number>();
  const orderedMarks: RichTextMark[][] = [];
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index]!;
    const marks =
      child.type.name === "hardBreak"
        ? []
        : child.marks
            .map((mark) => TIPTAP_TO_MARK[mark.type.name])
            .filter((mark): mark is RichTextMark => Boolean(mark));
    for (const mark of MARK_NESTING_ORDER) {
      if (!marks.includes(mark)) markEnds.delete(mark);
      else if (!markEnds.has(mark)) markEnds.set(mark, index);
    }
    orderedMarks[index] = marks.sort(
      (a, b) =>
        markEnds.get(b)! - markEnds.get(a)! ||
        MARK_NESTING_ORDER.indexOf(a) - MARK_NESTING_ORDER.indexOf(b),
    );
  }
  for (let index = 1; index < orderedMarks.length; index += 1) {
    const marks = orderedMarks[index]!;
    const retained: RichTextMark[] = [];
    for (const mark of orderedMarks[index - 1]!) {
      if (!marks.includes(mark)) break;
      retained.push(mark);
    }
    orderedMarks[index] = [...retained, ...marks.filter((mark) => !retained.includes(mark))];
  }
  return { children, orderedMarks };
}

function appendInlineRuns(
  container: ProseMirrorNode,
  contentStart: number,
  acc: RichAccumulator,
): void {
  const content = container.content;
  const cacheable = content.childCount > 1 || Boolean(content.firstChild?.marks.length);
  const cached = cacheable ? normalizedInlineContents.get(content) : undefined;
  const normalized = cached ?? normalizeInlineContent(content);
  if (cacheable && !cached) normalizedInlineContents.set(content, normalized);
  const { children, orderedMarks } = normalized;
  const commonLength = (left: RichTextMark[], right: RichTextMark[]) => {
    let index = 0;
    while (index < left.length && left[index] === right[index]) index += 1;
    return index;
  };
  let inlineOffset = 0;
  children.forEach((child, index) => {
    const pmPos = contentStart + inlineOffset;
    inlineOffset += child.nodeSize;
    if (child.type.name === "hardBreak") {
      pushBreakRun(acc, pmPos);
      return;
    }
    const marks = orderedMarks[index]!;
    const open = marks
      .slice(commonLength(marks, orderedMarks[index - 1] ?? []))
      .map((mark) => RICH_TEXT_DELIMITERS[mark])
      .join("");
    const close = marks
      .slice(commonLength(marks, orderedMarks[index + 1] ?? []))
      .reverse()
      .map((mark) => RICH_TEXT_DELIMITERS[mark])
      .join("");
    const source = child.isText ? child.text! : readAtomSource(child);
    const docLen = child.isText ? source.length : 1;
    const mdText = open + source + close;
    acc.runs.push({
      kind: child.isText ? "text" : "token",
      flatStart: acc.flat,
      docLen,
      mdLen: mdText.length,
      openLen: open.length,
      closeLen: close.length,
      pmPos,
      mdStart: acc.md,
      ...(child.isText ? {} : { nodeName: child.type.name }),
    });
    acc.value += mdText;
    acc.flat += docLen;
    acc.md += mdText.length;
  });
  if (children.length === 0) {
    acc.runs.push({
      kind: "text",
      flatStart: acc.flat,
      docLen: 0,
      mdLen: 0,
      openLen: 0,
      closeLen: 0,
      pmPos: contentStart,
      mdStart: acc.md,
    });
  }
}

export const LIST_NODE_NAMES = new Set(["taskList", "bulletList", "orderedList"]);
export const LIST_ITEM_NODE_NAMES = new Set(["taskItem", "listItem"]);

// Tiptap leaves indent and marker attributes unchanged when moving items; rebuilding would undo the move.
function alignListItemWithSiblings(tr: Transaction, itemType: string): void {
  const $pos = tr.selection.$from;
  if ($pos.depth < 3 || $pos.node(-1).type.name !== itemType) return;
  const item = $pos.node(-1);
  const list = $pos.node(-2);
  const index = $pos.index(-2);
  const sibling =
    index > 0 ? list.child(index - 1) : index + 1 < list.childCount ? list.child(index + 1) : null;
  if (!sibling) return;
  const attrs: Record<string, unknown> = { ...item.attrs, indent: sibling.attrs.indent };
  if (item.type.name === "taskItem") {
    attrs.markerSpace = sibling.attrs.markerSpace;
  } else {
    const marker = typeof sibling.attrs.marker === "string" ? sibling.attrs.marker : "-";
    attrs.marker = index > 0 && /^\d+[.)]$/.test(marker) ? nextOrderedMarkerText(marker) : marker;
  }
  tr.setNodeMarkup($pos.before(-1), undefined, attrs);
  // Nested items must reach the item's content column. A wider marker (`9.` to `10.`) needs it for
  // split-off items, and a lifted item adopts later siblings that keep their narrower indent.
  let nested = Number.POSITIVE_INFINITY;
  item.forEach((list) => {
    if (!LIST_NODE_NAMES.has(list.type.name)) return;
    list.forEach((child) => {
      nested = Math.min(nested, indentWidth(itemIndent(child.attrs)));
    });
  });
  const shift = itemContentColumn(item.type.name, attrs) - nested;
  if (shift > 0) shiftNestedItems(tr, item, $pos.before(-1), itemIndent(attrs), shift);
  if (typeof attrs.marker === "string" && /^\d+[.)]$/.test(attrs.marker)) {
    renumberFollowingItems(tr, $pos.before(-2), index, attrs.marker);
  }
}

export function renumberFollowingItems(
  tr: Transaction,
  listPos: number,
  index: number,
  marker: string,
): void {
  const list = tr.doc.nodeAt(listPos);
  if (!list) return;
  let pos = listPos + 1;
  let previous = marker;
  list.forEach((child, _, childIndex) => {
    if (childIndex > index) {
      previous = nextOrderedMarkerText(previous);
      if (child.attrs.marker !== previous) {
        const attrs = { ...child.attrs, marker: previous };
        tr.setNodeMarkup(pos, undefined, attrs);
        const shift =
          itemContentColumn(child.type.name, attrs) -
          itemContentColumn(child.type.name, child.attrs);
        // A narrower marker leaves them in place: they still nest, and moving left can un-nest them.
        if (shift > 0) shiftNestedItems(tr, child, pos, itemIndent(child.attrs), shift);
      }
    }
    pos += child.nodeSize;
  });
}

function itemIndent(attrs: ProseMirrorNode["attrs"]): string {
  return typeof attrs.indent === "string" ? attrs.indent : "";
}

function itemContentColumn(typeName: string, attrs: ProseMirrorNode["attrs"]): number {
  const task = typeName === "taskItem";
  const marker = !task && typeof attrs.marker === "string" && attrs.marker ? attrs.marker : "-";
  const space = task ? attrs.markerSpace : attrs.space;
  return contentColumn(itemIndent(attrs), marker.length, typeof space === "string" ? space : " ");
}

// A nested indent is literal whitespace, so it does not follow an ancestor's marker width.
// Reload nests by literal prefix: every moved indent keeps `prefix` and pads the rest with spaces.
function shiftNestedItems(
  tr: Transaction,
  item: ProseMirrorNode,
  itemPos: number,
  prefix: string,
  shift: number,
): void {
  const prefixWidth = indentWidth(prefix);
  let pos = itemPos + 1;
  item.forEach((list) => {
    if (LIST_NODE_NAMES.has(list.type.name)) {
      let childPos = pos + 1;
      list.forEach((child) => {
        const indent = itemIndent(child.attrs);
        const padding = indentWidth(indent) + shift - prefixWidth;
        const attrs = { ...child.attrs, indent: prefix + " ".repeat(padding) };
        if (attrs.indent !== indent) tr.setNodeMarkup(childPos, undefined, attrs);
        const childShift =
          itemContentColumn(child.type.name, attrs) -
          itemContentColumn(child.type.name, child.attrs);
        shiftNestedItems(tr, child, childPos, prefix, childShift);
        childPos += child.nodeSize;
      });
    }
    pos += list.nodeSize;
  });
}

// Only `- [ ]` items become task nodes; `* [ ]`, `+ [ ]` and `1. [ ]` keep the checkbox as text.
function leadingCheckboxLength(paragraph: ProseMirrorNode): number {
  const first = paragraph.firstChild;
  if (!first?.isText) return 0;
  return /^\[[ xX]\](?:[ \t]+|$)/.exec(first.text ?? "")?.[0].length ?? 0;
}

function renumberAdoptedOrderedList(tr: Transaction, before: ResolvedPos): void {
  const after = tr.selection.$from;
  if (before.depth < 3 || after.depth < 3 || before.node(-2).type.name !== "orderedList") return;
  if (before.index(-2) + 1 >= before.node(-2).childCount) return;
  if (before.node(-1).lastChild?.type.name === "orderedList") return;
  const item = after.node(-1);
  const last = item.lastChild;
  if (last?.type.name !== "orderedList" || last.childCount === 0) return;
  const delimiter = String(last.child(0).attrs.marker).slice(-1);
  if (delimiter !== "." && delimiter !== ")") return;
  const listPos = after.before(-1) + item.nodeSize - 1 - last.nodeSize;
  if (last.attrs.start !== 1) tr.setNodeMarkup(listPos, undefined, { ...last.attrs, start: 1 });
  renumberFollowingItems(tr, listPos, -1, `0${delimiter}`);
}

/** `prepare` runs first in the same transaction, which the split then reads. */
export function splitOrLiftListItem(editor: Editor, prepare: Command): boolean {
  const $from = editor.state.selection.$from;
  const itemType = listItemTypeAt($from);
  if (!itemType) return false;
  const emptyItem = $from.parent.content.size === 0;
  const move: Command = ({ commands, tr }) => {
    const $pos = tr.selection.$from;
    const checkbox = itemType === "listItem" ? leadingCheckboxLength($pos.parent) : 0;
    const task = checkbox > 0 && $pos.parentOffset >= checkbox;
    const emptyTask = task && checkbox === $pos.parent.content.size;
    const empty = emptyItem || emptyTask;
    const item = $pos.node(-1);
    const box = $pos.parent.textContent.slice(0, checkbox);
    if (
      !empty &&
      tr.selection.empty &&
      $pos.parentOffset === checkbox &&
      (item.attrs.checked || /x/i.test(box))
    ) {
      const text = box ? tr.doc.type.schema.text(box.replace(/x/i, " ")) : null;
      const line = $pos.parent.type.create(null, text);
      tr.insert(
        $pos.before(-1),
        item.type.create({ ...item.attrs, checked: false }, line),
      ).scrollIntoView();
      alignListItemWithSiblings(tr, itemType);
      return true;
    }
    // Lift before clearing the checkbox: liftListItem reads positions through tr.mapping.
    const before = empty && $pos.sameParent(tr.selection.$to) ? $pos : null;
    const moved =
      (!emptyTask &&
        commands.splitListItem(
          itemType,
          itemType === "taskItem" ? { checked: false } : { space: " " },
        )) ||
      (empty && commands.liftListItem(itemType));
    if (!moved) return false;
    if (emptyTask) tr.delete(tr.selection.$from.start(), tr.selection.$from.end());
    alignListItemWithSiblings(tr, itemType);
    if (before && before.depth > tr.selection.$from.depth) renumberAdoptedOrderedList(tr, before);
    if (task && !empty) tr.insertText("[ ] ", tr.selection.from);
    return true;
  };
  return editor.can().command(move) && editor.chain().command(prepare).command(move).run();
}

export function convertBulletItemToTask(
  tr: Transaction,
  from: number,
  to: number,
  checked: boolean,
): void {
  tr.delete(from, to);
  const $pos = tr.doc.resolve(from);
  const item = $pos.node(-1);
  const list = $pos.node(-2);
  const index = $pos.index(-2);
  const { schema } = tr.doc.type;
  const before: ProseMirrorNode[] = [];
  const after: ProseMirrorNode[] = [];
  list.forEach((child, _, childIndex) => {
    if (childIndex < index) before.push(child);
    else if (childIndex > index) after.push(child);
  });
  const markerSpace =
    typeof item.attrs.space === "string" && item.attrs.space ? item.attrs.space : " ";
  const task = schema.nodes.taskItem!.create(
    { checked, indent: item.attrs.indent, markerSpace },
    item.content,
  );
  const lists = [
    ...(before.length > 0 ? [list.copy(Fragment.from(before))] : []),
    schema.nodes.taskList!.create(null, task),
    ...(after.length > 0 ? [list.copy(Fragment.from(after))] : []),
  ];
  const listStart = $pos.before(-2);
  tr.replaceWith(listStart, listStart + list.nodeSize, lists);
  const caret = listStart + (before.length > 0 ? lists[0]!.nodeSize : 0) + 3;
  tr.setSelection(TextSelection.create(tr.doc, caret));
}

function listItemTypeAt($pos: ResolvedPos): "listItem" | "taskItem" | null {
  const name = $pos.depth > 1 ? $pos.node(-1).type.name : null;
  return name === "listItem" || name === "taskItem" ? name : null;
}

/**
 * Tiptap's list keymap, which StarterKit loads, does both by moving nodes
 * without touching their indent or marker, so the composer turns it off.
 */
function backspaceAcrossList(editor: Editor): boolean {
  const { state } = editor;
  const { $from, empty } = state.selection;
  if (!empty || $from.parentOffset !== 0) return false;
  const itemType = listItemTypeAt($from);
  if (itemType && $from.index(-1) === 0) {
    const lift: Command = ({ commands, tr }) => {
      const before = tr.selection.$from;
      const moved = commands.liftListItem(itemType);
      if (moved) {
        alignListItemWithSiblings(tr, itemType);
        if (before.depth > tr.selection.$from.depth) renumberAdoptedOrderedList(tr, before);
      }
      return moved;
    };
    // can() skips the schema check and can accept tasks with no parent list to lift into.
    // Those join the line above; joinBackward would re-nest them or select the parent line.
    return editor.chain().command(lift).run() || joinTextblockBackward(state, editor.view.dispatch);
  }
  return startsBelowList($from) && joinTextblockBackward(state, editor.view.dispatch);
}

function startsBelowList($from: ResolvedPos): boolean {
  const before = $from.depth === 1 ? $from.node(0).maybeChild($from.index(0) - 1) : null;
  return (
    before !== null &&
    LIST_NODE_NAMES.has(before.type.name) &&
    $from.parent.type.name !== "codeBlock"
  );
}

/**
 * Tiptap's default would instead nest the next item, or a whole list, under
 * this one at its old indent.
 */
function deleteAcrossList(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  const { $from, empty } = state.selection;
  if (!empty || !$from.parent.isTextblock || $from.depth === 0) return false;
  if ($from.parentOffset !== $from.parent.content.size) return false;
  const next = Selection.findFrom(state.doc.resolve($from.after()), 1, true);
  if (!next) return false;
  if (next.$from.parent.type.name === "codeBlock") return $from.parent.type.name !== "codeBlock";
  if (!listItemTypeAt($from) && !listItemTypeAt(next.$from)) return false;
  return joinTextblockForward(state, dispatch);
}

function listItemPrefix(item: ProseMirrorNode, empty: boolean): string {
  const attrs = item.attrs as Record<string, unknown>;
  const indent = typeof attrs.indent === "string" ? attrs.indent : "";
  if (item.type.name === "taskItem") {
    const markerSpace = typeof attrs.markerSpace === "string" ? attrs.markerSpace : " ";
    const contentSpace =
      typeof attrs.contentSpace === "string"
        ? attrs.contentSpace || (empty ? "" : " ")
        : empty
          ? ""
          : " ";
    return `${indent}-${markerSpace}[${attrs.checked === true ? "x" : " "}]${contentSpace}`;
  }
  const marker = typeof attrs.marker === "string" && attrs.marker ? attrs.marker : "-";
  const space =
    typeof attrs.space === "string" ? attrs.space || (empty ? "" : " ") : empty ? "" : " ";
  return `${indent}${marker}${space}`;
}

function walkList(list: ProseMirrorNode, listStart: number, acc: RichAccumulator): void {
  let itemPos = listStart + 1;
  let firstItem = true;
  list.content.forEach((item) => {
    if (!firstItem) pushBreakRun(acc);
    firstItem = false;
    const itemContentStart = itemPos + 1;
    const first = item.firstChild;
    // A copied slice that starts in a nested list keeps the parent item without its paragraph.
    if (first?.type.name === "paragraph") {
      const prefix = listItemPrefix(item, first.content.childCount === 0);
      acc.runs.push({
        kind: "prefix",
        flatStart: acc.flat,
        docLen: 0,
        mdLen: prefix.length,
        openLen: 0,
        closeLen: 0,
        pmPos: itemContentStart + 1,
        mdStart: acc.md,
      });
      acc.value += prefix;
      acc.md += prefix.length;
    }
    let childPos = itemContentStart;
    let firstBlock = true;
    item.content.forEach((child) => {
      if (!firstBlock) pushBreakRun(acc);
      firstBlock = false;
      if (LIST_NODE_NAMES.has(child.type.name)) {
        walkList(child, childPos, acc);
      } else if (child.type.name === "paragraph") {
        appendInlineRuns(child, childPos + 1, acc);
      }
      childPos += child.nodeSize;
    });
    itemPos += item.nodeSize;
  });
}

function appendCodeBlockRun(
  block: ProseMirrorNode,
  pmPos: number,
  followed: boolean,
  acc: RichAccumulator,
): void {
  const { open, content, close } = codeBlockSource(block, followed);
  const mdLen = open.length + content.length + close.length;
  acc.runs.push({
    kind: "text",
    flatStart: acc.flat,
    docLen: content.length,
    mdLen,
    openLen: open.length,
    closeLen: close.length,
    pmPos,
    mdStart: acc.md,
    nodeName: "codeBlock",
  });
  acc.flat += content.length;
  acc.md += mdLen;
  acc.value += open + content + close;
}

function walkBlockquote(quote: ProseMirrorNode, quoteStart: number, acc: RichAccumulator): void {
  const attrs = quote.attrs as Record<string, unknown>;
  const prefix = typeof attrs.prefix === "string" ? attrs.prefix : "> ";
  let childPos = quoteStart + 1;
  let firstLine = true;
  quote.content.forEach((child) => {
    if (!firstLine) pushBreakRun(acc);
    firstLine = false;
    acc.runs.push({
      kind: "prefix",
      flatStart: acc.flat,
      docLen: 0,
      mdLen: prefix.length,
      openLen: 0,
      closeLen: 0,
      pmPos: childPos + 1,
      mdStart: acc.md,
    });
    acc.value += prefix;
    acc.md += prefix.length;
    if (child.type.name === "paragraph") appendInlineRuns(child, childPos + 1, acc);
    childPos += child.nodeSize;
  });
}

/** Restores list and quote markers omitted by slices that contain only shared-block content. */
export function serializeSelection(doc: ProseMirrorNode, from: number, to: number): string {
  const slice = doc.slice(from, to);
  const $from = doc.resolve(from);
  let depth = $from.sharedDepth(to);
  let content: Fragment | ProseMirrorNode = slice.content;
  if (slice.content.firstChild?.isInline) {
    content = doc.type.schema.nodes.paragraph!.create(null, slice.content);
  } else {
    while (depth > 0) {
      const shared = $from.node(depth);
      content = shared.copy(Fragment.from(content));
      if (!LIST_ITEM_NODE_NAMES.has(shared.type.name)) break;
      depth -= 1;
    }
  }
  const { runs, value } = serializeEditorDoc(doc.type.create(null, content));
  // Nothing of the first block is selected when the selection starts at its end, so skip its markers.
  const { parent, parentOffset } = $from;
  const start =
    parent.isTextblock && parentOffset > 0 && parentOffset === parent.content.size
      ? (runs.find((run) => run.kind === "break")?.mdStart ?? 0)
      : 0;
  if (!endsBeforeMarkedText(doc.resolve(to))) return value.slice(start);
  // Nothing of the last block is selected, so keep the line break before it but not its markers.
  const lineBreak = runs.findLast((run) => run.kind === "break");
  return value.slice(start, lineBreak ? lineBreak.mdStart + lineBreak.mdLen : undefined);
}

function endsBeforeMarkedText($to: ResolvedPos): boolean {
  const { parent } = $to;
  if (!parent.isTextblock || parent.content.size === 0 || $to.parentOffset > 0) return false;
  return $to.depth > 1 || parent.type.name !== "paragraph";
}

// Docs are immutable, and one keystroke serializes the same doc from the marker
// plugin, onUpdate, and onSelectionUpdate.
const serializedDocs = new WeakMap<ProseMirrorNode, RichDocMap>();

export function serializeEditorDoc(doc: ProseMirrorNode): RichDocMap {
  let map = serializedDocs.get(doc);
  if (!map) {
    map = serializeDoc(doc);
    serializedDocs.set(doc, map);
  }
  return map;
}

function serializeDoc(doc: ProseMirrorNode): RichDocMap {
  const acc: RichAccumulator = { runs: [], value: "", flat: 0, md: 0 };
  const blocks: ProseMirrorNode[] = [];
  doc.content.forEach((node) => {
    blocks.push(node);
  });

  let pmBlockStart = 0;
  blocks.forEach((block, blockIndex) => {
    if (blockIndex > 0 && !isTrailingLineAfterRule(doc, blockIndex)) pushBreakRun(acc);
    if (blockIndex > 0 && needsBlankLineBetween(blocks, blockIndex)) {
      pushBlankLineRun(acc, pmBlockStart + 1);
    }
    if (LIST_NODE_NAMES.has(block.type.name)) {
      walkList(block, pmBlockStart, acc);
    } else if (block.type.name === "codeBlock") {
      appendCodeBlockRun(block, pmBlockStart + 1, blockIndex < blocks.length - 1, acc);
    } else if (block.type.name === "blockquote") {
      walkBlockquote(block, pmBlockStart, acc);
    } else if (block.type.name === "heading") {
      const attrs = block.attrs as Record<string, unknown>;
      const level = typeof attrs.level === "number" ? attrs.level : 1;
      const space = typeof attrs.space === "string" ? attrs.space : " ";
      const prefix = `${"#".repeat(level)}${space}`;
      acc.runs.push({
        kind: "prefix",
        flatStart: acc.flat,
        docLen: 0,
        mdLen: prefix.length,
        openLen: 0,
        closeLen: 0,
        pmPos: pmBlockStart + 1,
        mdStart: acc.md,
      });
      acc.value += prefix;
      acc.md += prefix.length;
      appendInlineRuns(block, pmBlockStart + 1, acc);
    } else if (block.type.name === "horizontalRule") {
      const source = horizontalRuleSource(block);
      acc.runs.push({
        kind: "prefix",
        flatStart: acc.flat,
        docLen: 0,
        mdLen: source.length,
        openLen: 0,
        closeLen: 0,
        pmPos: pmBlockStart + block.nodeSize,
        mdStart: acc.md,
      });
      acc.value += source;
      acc.md += source.length;
    } else if (block.type.name === "paragraph") {
      if (isOnlyEmptyLineAboveDashRule(blocks, blockIndex)) {
        acc.runs.push({
          kind: "prefix",
          flatStart: acc.flat,
          docLen: 0,
          mdLen: EMPTY_LINE_ABOVE_DASH_RULE.length,
          openLen: 0,
          closeLen: 0,
          pmPos: pmBlockStart + 1,
          mdStart: acc.md,
        });
        acc.value += EMPTY_LINE_ABOVE_DASH_RULE;
        acc.md += EMPTY_LINE_ABOVE_DASH_RULE.length;
      }
      appendInlineRuns(block, pmBlockStart + 1, acc);
    }
    pmBlockStart += block.nodeSize;
  });

  const contextReferences = collectComposerContextReferences(acc.value);
  return {
    value: acc.value,
    runs: acc.runs,
    docLength: acc.flat,
    contextIds: Array.from(new Set(contextReferences.map((reference) => reference.contextId))),
    contextReferences,
  };
}

export interface SkillChipReplacement {
  from: number;
  to: number;
  node: ProseMirrorNode;
}

function isStaleChip(node: ProseMirrorNode, chips: ChipResolver): boolean {
  const { skillName, instanceId, model } = node.attrs as Record<string, unknown>;
  if (node.type.name === "composer-skill") {
    return typeof skillName === "string" && skillName !== "" && !chips.skill(skillName);
  }
  if (node.type.name === "composer-model") return !chips.model(String(instanceId), String(model));
  return false;
}

/**
 * Use the same Markdown token boundaries as draft restoration. Apply edits
 * last-first so positions stay valid and unrelated citation nodes keep their keys.
 */
export function skillChipReplacements(
  doc: ProseMirrorNode,
  skillLabelFor: (name: string) => SkillMeta | null,
  isKnownModel: IsKnownModel = NO_MODELS,
): SkillChipReplacement[] {
  const chips = { skill: skillLabelFor, model: isKnownModel };
  const schema = doc.type.schema;
  const replacements: SkillChipReplacement[] = [];
  doc.descendants((node, pos) => {
    if (!isStaleChip(node, chips)) return;
    replacements.push({
      from: pos,
      to: pos + node.nodeSize,
      node: schema.text(readAtomSource(node), node.marks),
    });
  });
  const map = serializeEditorDoc(doc);
  let end = 0;
  let runIndex = 0;
  for (const segment of splitPromptIntoComposerSegments(map.value, map.contextReferences)) {
    const start = end;
    end += segment.type === "text" ? segment.text.length : segment.source.length;
    if (segment.type !== "skill" && segment.type !== "model") continue;
    const atom = atomJsonForSegment(segment, chips);
    const type = atom && schema.nodes[atom.type];
    if (!atom || !type) continue;
    // Segments and runs are both contiguous in Markdown order, so only this run can hold the token.
    while (runIndex < map.runs.length) {
      const { mdStart, mdLen } = map.runs[runIndex]!;
      if (mdStart + mdLen > start) break;
      runIndex += 1;
    }
    const run = map.runs[runIndex];
    // Only text needs converting; an existing chip is a token run.
    if (
      !run ||
      run.kind !== "text" ||
      run.nodeName === "codeBlock" ||
      start < run.mdStart + run.openLen ||
      end > run.mdStart + run.openLen + run.docLen
    ) {
      continue;
    }
    const from = run.pmPos + (start - run.mdStart - run.openLen);
    replacements.push({
      from,
      to: from + segment.source.length,
      node: type.create(atom.attrs, null, doc.nodeAt(from)?.marks),
    });
  }
  return replacements.sort((left, right) => right.from - left.from);
}

// Run ends belong to the next run, except code ends must stay inside their closing fence.
function runOwnsOffset(run: RichRun, flatOffset: number): boolean {
  const end = run.flatStart + run.docLen;
  return flatOffset < end || (flatOffset === end && run.nodeName === "codeBlock");
}

export function flatToMarkdown(map: RichDocMap, flatOffset: number): number {
  const bounded = Math.max(0, Math.min(flatOffset, map.docLength));
  for (const run of map.runs) {
    if (runOwnsOffset(run, bounded)) {
      if (run.kind === "text" || run.kind === "token") {
        return run.mdStart + run.openLen + (bounded - run.flatStart);
      }
      return run.mdStart + (bounded - run.flatStart);
    }
  }
  const last = map.runs[map.runs.length - 1];
  return last ? last.mdStart + last.mdLen : 0;
}

export function markdownToFlat(map: RichDocMap, markdownOffset: number): number {
  for (const run of map.runs) {
    if (markdownOffset < run.mdStart + run.mdLen) {
      if (run.kind === "prefix") return run.flatStart;
      if (run.kind === "text" || run.kind === "token") {
        const within = markdownOffset - run.mdStart;
        if (within <= run.openLen) return run.flatStart;
        // A chip is one document position however long its source is.
        if (run.kind === "token" || within >= run.openLen + run.docLen) {
          return run.flatStart + run.docLen;
        }
        return run.flatStart + (within - run.openLen);
      }
      return run.flatStart + (markdownOffset - run.mdStart);
    }
  }
  return map.docLength;
}

export function flatToPm(map: RichDocMap, flatOffset: number): number {
  const bounded = Math.max(0, Math.min(flatOffset, map.docLength));
  for (const run of map.runs) {
    if (bounded < run.flatStart + run.docLen) {
      return run.pmPos + (bounded - run.flatStart);
    }
  }
  const last = map.runs[map.runs.length - 1];
  if (!last) return 1;
  return last.pmPos + last.docLen;
}

export function pmToFlat(map: RichDocMap, pmPos: number): number {
  for (const run of map.runs) {
    if (pmPos >= run.pmPos && pmPos <= run.pmPos + run.docLen) {
      if (run.kind === "token" && pmPos === run.pmPos + run.docLen) {
        return run.flatStart + run.docLen;
      }
      return run.flatStart + Math.min(pmPos - run.pmPos, run.docLen);
    }
  }
  let best = 0;
  for (const run of map.runs) {
    if (run.pmPos <= pmPos) best = run.flatStart + run.docLen;
  }
  return Math.max(0, Math.min(best, map.docLength));
}

// Styled boundaries need two caret stops at one position, one for each side's marks.

// Shown Markdown source has real characters at its edges, so it needs no extra stop.
function styleMarks(marks: readonly Mark[]): readonly Mark[] {
  return marks.filter((mark) => mark.type.name !== MARKDOWN_SOURCE_MARK);
}

function styledEdge(state: EditorState) {
  const { selection } = state;
  if (!selection.empty) return null;
  const { $from } = selection;
  if (!$from.parent.inlineContent) return null;
  const before = styleMarks($from.nodeBefore?.marks ?? Mark.none);
  const after = styleMarks($from.nodeAfter?.marks ?? Mark.none);
  if (Mark.sameSet(before, after)) return null;
  return { before, after, current: styleMarks(state.storedMarks ?? $from.marks()) };
}

export function caretTakesMarksBefore(state: EditorState): boolean {
  const edge = styledEdge(state);
  return edge !== null && Mark.sameSet(edge.current, edge.before);
}

export function stepCaretAcrossStyledEdge(
  state: EditorState,
  direction: -1 | 1,
): Transaction | null {
  const edge = styledEdge(state);
  if (!edge) return null;
  if (!Mark.sameSet(edge.current, edge.before) && !Mark.sameSet(edge.current, edge.after)) {
    return null;
  }
  const target = direction === -1 ? edge.before : edge.after;
  if (Mark.sameSet(edge.current, target)) return null;
  return state.tr.setStoredMarks(target);
}
