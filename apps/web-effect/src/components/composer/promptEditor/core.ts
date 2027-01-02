import {
  commands,
  Editor,
  Extension,
  InputRule,
  Node,
  wrappingInputRule,
  type JSONContent,
  type NodeViewRendererProps,
} from "@tiptap/core";
import { Paragraph } from "@tiptap/extension-paragraph";
import StarterKit from "@tiptap/starter-kit";
import { newlineInCode, splitBlockKeepMarks } from "@tiptap/pm/commands";
import { closeHistory, isHistoryTransaction, redoDepth } from "@tiptap/pm/history";
import {
  Fragment,
  Mark,
  Slice,
  type Node as ProseMirrorNode,
  type NodeType,
} from "@tiptap/pm/model";
import type { ResolvedPos } from "@tiptap/pm/model";
import {
  AllSelection,
  EditorState,
  NodeSelection,
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView, type NodeView } from "@tiptap/pm/view";
import {
  restoreComposerDraftEditorState,
  saveComposerDraftEditorState,
} from "@t3tools/client-runtime/composer-editor/draft-history";
import { installMarkdownMathRanges } from "@t3tools/client-runtime/composer-editor/markdown-math";
import {
  collapseShownMarkdownSource,
  ComposerMarkdownSourceExtension,
} from "@t3tools/client-runtime/composer-editor/markdown-source";
import {
  collectComposerPromptInlineTokens,
  selectionTouchesMentionBoundary,
} from "@t3tools/client-runtime/composer-editor/mentions";
import {
  inlineMarkdownUnitMarks,
  MARKDOWN_SOURCE_MARK,
} from "@t3tools/client-runtime/composer-editor/rich-text";
import {
  buildDocJson,
  buildTiptapContent,
  ComposerBlockExtensions,
  ComposerBoldExtension,
  ComposerCodeBlockExtension,
  ComposerCodeExtension,
  ComposerItalicExtension,
  ComposerListExtensions,
  ComposerStrikeExtension,
  ComposerTaskItemExtension,
  ComposerTaskListExtension,
  convertBulletItemToTask,
  flatToMarkdown,
  flatToPm,
  markdownToFlat,
  pmToFlat,
  serializedMarkdownOffset,
  serializeEditorDoc,
  serializeSelection,
  skillChipReplacements,
  splitOrLiftListItem,
  stepCaretAcrossStyledEdge,
  surroundSelectionWithMark,
  type IsKnownModel,
  type SkillMeta,
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import {
  closedCodeBlockNode,
  convertCodeFenceOnEnter,
  exitCodeBlockOnClosingFence,
  exitCodeBlockOnTrailingBlankLines,
  indentCodeBlock,
  indentedNewlineInCodeBlock,
  selectionInOneCodeBlock,
} from "@t3tools/client-runtime/composer-editor/code-block";
import {
  caretLineDirection,
  ComposerTextDirectionExtension,
} from "@t3tools/client-runtime/composer-editor/text-direction";
import {
  COMPOSER_UNDO_GROUP_DELAY,
  type ComposerChangeKind,
  groupUndoByChangeKind,
  markAsClipboardEdit,
  markAsCompositionReplace,
} from "@t3tools/client-runtime/composer-editor/undo-grouping";
import { listToPaste, pasteList } from "@t3tools/client-runtime/composer-editor/list-paste";
import { isPasteAsTextShortcut } from "@t3tools/client-runtime/text-paste";
import {
  readDraftSelection,
  saveDraftSelection,
} from "@t3tools/client-runtime/composer-editor/selection";
import {
  codeLanguageEntry,
  codeLanguageLabel,
  languageOfInfoString,
  withInfoStringLanguage,
} from "@t3tools/client-runtime/composer-editor/code-languages";
import { msg } from "gt-i18n";
import { ChevronDown, createElement } from "lucide";
import { messagesFor } from "../../../i18n/messages.ts";
import { languageIconStyle } from "../../../lib/wordsMarkdown.ts";
import { fileTypeIconStyle } from "../../../ui/fileTypeIcon.ts";
import { detectPastedSecrets } from "@t3tools/client-runtime/secret-request";
import * as Redacted from "effect/Redacted";
import type { ComposerContextClipboardFragment } from "@t3tools/contracts/composerContextClipboard";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextClipboardHtml,
} from "@t3tools/shared/composerContextClipboard";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { restorePastedMarkdownLinks } from "@t3tools/shared/markdownClipboard";

import { DESKTOP_PASTE_AS_TEXT_EVENT } from "../../../lib/pasteAsText.ts";
import { richTextFormattingChord, type RichTextFormattingChord } from "../../../lib/keybindings.ts";
import { clipboardImageNotReady, pasteDecision } from "../attachmentFiles.ts";
import { copiedContextFragment, type CopyContext, planComposerPaste } from "../contextPaste.ts";
import { citationBeforeCaret, citationCommentAnchorId } from "./citationAnchor.ts";
import { fillPendingSecretRequest } from "../../thread/secretRequestFill.ts";
import type { DetectedKey } from "../pendingKeys.ts";
import { showsControlledValue } from "./controlledValue.ts";
import { markdownMathRanges } from "../../../lib/wordsMarkdown.ts";
import {
  chipView,
  type ChipContext,
  type PromptEditorModelChip,
  type PromptEditorRecord,
  type PromptEditorSkill,
} from "./chips.ts";
import "./promptEditor.css";
import { wslImagePasteReader, wslPastedImage } from "../../../lib/wslImagePaste.ts";
import { preserveReadingPosition } from "../../../lib/preserveReadingPosition.ts";

installMarkdownMathRanges(markdownMathRanges);

export type { PromptEditorModelChip, PromptEditorRecord, PromptEditorSkill };

/** What the composer's view says the editor shows. */
export interface PromptEditorState {
  readonly draftKey: string | null;
  readonly value: string;
  /** The caret as an offset into `value`; null puts it at the end. */
  readonly cursor: number | null;
  /** The number of the last `Edited` report the composer took when it rendered `value`. */
  readonly editSeq: number;
  readonly disabled: boolean;
  readonly richText: boolean;
  readonly skills: ReadonlyArray<PromptEditorSkill>;
  readonly models: ReadonlyArray<PromptEditorModelChip>;
  readonly records: ReadonlyArray<PromptEditorRecord>;
  /** The quote whose comment editor is open, by where its link starts in `value`. */
  readonly openCitationStart: number | null;
  readonly locale: string | undefined;
  /** Attributes for the editable element, such as its label and `data-composer-key`. */
  readonly attributes: Readonly<Record<string, string>>;
  /** The largest pasted text the draft can attach as a file; null when it can attach none. */
  readonly pasteAttachLimit: number | null;
  /** The draft's records, which a copy of their chips carries. */
  readonly copyContext: CopyContext;
  /** Mark chords the user's keymap gives an app command here; the editor lets those through. */
  readonly appFormattingChords: ReadonlyArray<RichTextFormattingChord>;
  /**
   * apps/web's offerToStorePastedSecret: whether pasted API keys wait as chips to be secured, and
   * the thread whose open secret request a key pasted alone fills.
   */
  readonly secretPaste: { readonly store: boolean; readonly requestScope: string | null };
  /** A language picked for a code block, by its header's anchor; applied once per `seq`. */
  readonly codeLanguage: {
    readonly seq: number;
    readonly anchorId: string;
    readonly language: string;
  } | null;
}

export type PromptEditorEvent =
  | {
      readonly _tag: "Edited";
      /** Increasing across every editor on the page, so a remounted editor never reuses one. */
      readonly seq: number;
      readonly value: string;
      readonly cursor: number;
      /** Where a selection running on from the caret ends; the caret when nothing is selected. */
      readonly selectionEnd?: number;
      /**
       * The whole draft is selected. Native Select All spans editable text, so the offsets skip a
       * leading Markdown prefix such as a heading's `# `.
       */
      readonly selectsAll?: boolean;
      readonly textChanged: boolean;
    }
  /** Files to attach; pasted alone, their chips take the place of `selection`. */
  | {
      readonly _tag: "PastedFiles";
      readonly files: ReadonlyArray<File>;
      readonly selection?: { readonly start: number; readonly end: number };
    }
  /** A pasted image whose bytes have not arrived yet, as a Universal Clipboard photo. */
  | { readonly _tag: "PastedUnreadyImage" }
  /** API keys taken out of a paste; the rest of it is inserted as usual. */
  | { readonly _tag: "PastedSecrets"; readonly keys: ReadonlyArray<DetectedKey> }
  /** Long text to attach as a file in place of `selection` (offsets into the value). */
  | {
      readonly _tag: "PastedLongText";
      readonly text: string;
      readonly selection: { readonly start: number; readonly end: number };
    }
  | { readonly _tag: "PastedTooLarge"; readonly reason: "message" | "attachment" }
  /** Text a T3 copy made, with the records its chips name, to place in place of `selection`. */
  | {
      readonly _tag: "PastedContext";
      readonly text: string;
      readonly context: ComposerContextClipboardFragment;
      readonly selection: { readonly start: number; readonly end: number };
    }
  | { readonly _tag: "PressedCitationComment"; readonly start: number }
  | { readonly _tag: "PressedCitationSource"; readonly path: string }
  | { readonly _tag: "PressedMention"; readonly path: string }
  | { readonly _tag: "PressedAttachment"; readonly contextId: string }
  | { readonly _tag: "RequestedVoiceSource"; readonly contextId: string }
  | {
      readonly _tag: "PressedContextDetails";
      readonly contextId: string;
      readonly anchorId: string;
    }
  | { readonly _tag: "PressedPullRequest"; readonly url: string }
  | {
      readonly _tag: "HoveredPullRequest";
      readonly contextId: string;
      readonly anchorId: string;
    }
  | { readonly _tag: "LeftPullRequest" }
  | { readonly _tag: "HoveredThread"; readonly contextId: string; readonly anchorId: string }
  | { readonly _tag: "LeftThread" }
  | { readonly _tag: "AnchoredCitation"; readonly start: number | null }
  /** apps/web's code block language picker: its button, by id, and the block's language. */
  | { readonly _tag: "PressedCodeLanguage"; readonly anchorId: string; readonly language: string }
  /** The answer to a send: the text to send, after every edit reported before it. */
  | {
      readonly _tag: "SubmitRequested";
      readonly seq: number;
      readonly value: string;
      readonly cursor: number;
    };

export interface PromptEditorController {
  readonly update: (state: PromptEditorState) => void;
  /** Focuses the editor with the caret at `cursor` in the shown value, or where it was. */
  readonly focusAt: (cursor: number | null) => void;
  /** The text and caret the editor shows now, which reports may not have delivered yet. */
  readonly current: () => { readonly value: string; readonly cursor: number };
  /** Reports what the editor shows as an edit, as text typed before it loaded. */
  readonly reportShown: () => void;
  readonly destroy: () => void;
}

const SURROUND_CLOSE: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "'": "'",
  '"': '"',
  "“": "”",
  "`": "`",
  "<": ">",
  "«": "»",
  "*": "*",
  _: "_",
};

const SILENT_SELECTION_META = "composerSilentSelection";

function chipNode(
  name: string,
  attributes: Record<string, { default: unknown }>,
  tag: string,
  context: ChipContext,
  plugins?: () => Plugin[],
) {
  return Node.create({
    name,
    group: "inline",
    inline: true,
    atom: true,
    selectable: true,
    addAttributes: () => attributes,
    parseHTML: () => [{ tag: `span[${tag}]` }],
    renderHTML: ({ HTMLAttributes }) => ["span", { [tag]: "", ...HTMLAttributes }],
    addNodeView: () => (props: NodeViewRendererProps) => chipView(props, context),
    ...(plugins ? { addProseMirrorPlugins: plugins } : {}),
  });
}

/** The chip nodes, whose views share `context` with their editor. */
const chipNodes = (context: ChipContext) => [
  chipNode(
    "composer-mention",
    { path: { default: "" }, source: { default: "" } },
    "data-composer-mention",
    context,
  ),
  chipNode(
    "composer-secret",
    { name: { default: "" }, source: { default: "" } },
    "data-composer-secret",
    context,
  ),
  chipNode(
    "composer-skill",
    {
      skillName: { default: "" },
      skillLabel: { default: "" },
      skillDescription: { default: null },
    },
    "data-composer-skill",
    context,
  ),
  chipNode(
    "composer-model",
    { instanceId: { default: "" }, model: { default: "" }, source: { default: "" } },
    "data-composer-model",
    context,
  ),
  chipNode(
    "composer-citation",
    { citation: { default: null }, source: { default: "" }, citeKey: { default: "" } },
    "data-composer-citation",
    context,
    () => [
      new Plugin({
        props: {
          handleDOMEvents: {
            // A press on the source link would otherwise node-select the chip, so the next
            // keystroke would replace the citation.
            mousedown: (_view, event) =>
              event.target instanceof Element &&
              event.target.closest("[data-composer-citation-chip] a[href]") !== null,
          },
        },
      }),
    ],
  ),
  chipNode(
    "composer-context-reference",
    {
      kind: { default: "" },
      contextId: { default: "" },
      label: { default: "" },
      source: { default: "" },
    },
    "data-composer-context-reference",
    context,
  ),
];

/** Wait for a character after '- ' so task markers reach their input rule before becoming bullets. */
function listMarkerInputRule(find: RegExp, listType: "bulletList" | "orderedList"): InputRule {
  return new InputRule({
    find,
    handler: ({ state, range, match, chain }) => {
      const marker = match.groups?.marker ?? "-";
      const space = match.groups?.space ?? " ";
      const carried = match.groups?.carried ?? "";
      // Nested lists would serialize flat, so accept only top-level paragraphs.
      const $from = state.doc.resolve(range.from);
      if ($from.parent.type.name !== "paragraph" || $from.depth !== 1) return null;
      const command = chain()
        .deleteRange(range)
        .wrapInList(
          listType,
          listType === "orderedList" ? { start: Number.parseInt(marker, 10) || 1 } : {},
        )
        .updateAttributes("listItem", { marker, space });
      (carried ? command.insertContent(carried) : command).run();
      return undefined;
    },
  });
}

const bulletToTaskInputRule = new InputRule({
  find: /^\[([ xX])\] $/,
  handler: ({ state, range, match, chain }) => {
    const $from = state.doc.resolve(range.from);
    const item = $from.node(-1);
    if ($from.parent.type.name !== "paragraph" || item?.type.name !== "listItem") return null;
    if (!["-", "*", "+"].includes((item.attrs as { marker?: string }).marker ?? "")) return null;
    const checked = (match[1] ?? " ").toLowerCase() === "x";
    chain()
      .command(({ tr }) => {
        convertBulletItemToTask(tr, range.from, range.to, checked);
        return true;
      })
      .run();
    return undefined;
  },
});

function taskInputRule(type: NodeType): InputRule {
  const rule = wrappingInputRule({
    find: /^- \[([ xX])\] $/,
    type,
    getAttributes: (match) => ({ checked: match[1]?.toLowerCase() === "x" }),
  });
  return new InputRule({
    find: rule.find,
    handler: (props) =>
      props.state.doc.resolve(props.range.from).depth === 1 ? rule.handler(props) : null,
  });
}

function hasAncestor($pos: ResolvedPos, name: string): boolean {
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    if ($pos.node(depth).type.name === name) return true;
  }
  return false;
}

const blockquoteInputRule = new InputRule({
  find: /^>(\s)$/,
  handler: ({ state, range, match, chain }) => {
    const $from = state.doc.resolve(range.from);
    if ($from.parent.type.name !== "paragraph" || $from.depth !== 1) return null;
    chain()
      .deleteRange(range)
      .wrapIn("blockquote", { prefix: `>${match[1] ?? " "}` })
      .run();
    return undefined;
  },
});

/** Require a space after *** or ___ to preserve bold typing. Lists and quotes cannot serialize rules. */
const horizontalRuleInputRule = new InputRule({
  find: /^(---|\*\*\*|___)\s?$/,
  handler: ({ state, range, match, chain }) => {
    const source = match[0] ?? "---";
    if (!source.startsWith("---") && !/\s$/.test(source)) return null;
    const $from = state.doc.resolve(range.from);
    if ($from.parent.type.name !== "paragraph" || $from.depth !== 1) return null;
    chain()
      .deleteRange(range)
      .setHorizontalRule()
      .command(({ tr }) => {
        const $pos = tr.selection.$from;
        const index = $pos.index(0) - 1;
        if (index < 0) return true;
        const rulePos = $pos.posAtIndex(index, 0);
        const rule = tr.doc.nodeAt(rulePos);
        if (rule?.type.name === "horizontalRule") {
          tr.setNodeMarkup(rulePos, undefined, { ...rule.attrs, source });
        }
        return true;
      })
      .run();
    return undefined;
  },
});

/** Require a space to preserve PR references; lists and quotes cannot serialize headings. */
const headingInputRule = new InputRule({
  find: /^(#{1,6})(\s)$/,
  handler: ({ state, range, match, chain }) => {
    const $from = state.doc.resolve(range.from);
    if ($from.parent.type.name !== "paragraph" || $from.depth !== 1) return null;
    chain()
      .deleteRange(range)
      .setNode("heading", { level: match[1]?.length ?? 1, space: match[2] ?? " " })
      .run();
    return undefined;
  },
});

function isInCodeBlock(view: EditorView): boolean {
  return view.state.selection.$from.parent.type.spec.code === true;
}

/** Pasted links stay literal in code, including inline code shown as its Markdown source. */
function isInCode(view: EditorView): boolean {
  if (isInCodeBlock(view)) return true;
  const {
    selection: { $from },
    schema,
  } = view.state;
  if (schema.marks.code?.isInSet($from.marks())) return true;
  const at = $from.parentOffset;
  const units = shownCodeUnits($from.parent, at, at);
  return Boolean(units[at - 1] || units[at]);
}

/**
 * Like `isInCode`, but a selection counts only when all of it is text of one code span. Dragging
 * with the mouse leaves the span styled; selecting with the keyboard shows its source.
 */
function isSelectionInInlineCode(view: EditorView): boolean {
  const { empty, $from, $to } = view.state.selection;
  if (empty) return isInCode(view);
  if (!$from.sameParent($to)) return false;
  const { parent, parentOffset: from } = $from;
  const to = $to.parentOffset;
  const marks = $from.nodeAfter?.marks ?? [];
  if (marks.some((mark) => mark.type.name === "code")) {
    // Touching spans that differ in styling are separate pieces of code.
    let sameSpan = true;
    parent.nodesBetween(from, to, (node) => {
      sameSpan &&= Mark.sameSet(node.marks, marks);
    });
    return sameSpan;
  }
  const units = shownCodeUnits(parent, from, to);
  for (let at = from; at < to; at += 1) if (!units[at]) return false;
  return true;
}

/** `isInCode` reads only the start of a selection, which at a styled span's edge is outside it. */
function pastesIntoCode(view: EditorView): boolean {
  return isInCode(view) || isSelectionInInlineCode(view);
}

/**
 * Which characters are code in the shown source that touches `start` to `end`. Shown source keeps
 * its delimiters as text, so it has to be parsed.
 */
function shownCodeUnits(parent: ProseMirrorNode, start: number, end: number): boolean[] {
  const regions: { from: number; to: number }[] = [];
  parent.forEach((child, offset) => {
    if (!child.marks.some((mark) => mark.type.name === MARKDOWN_SOURCE_MARK)) return;
    const last = regions.at(-1);
    if (last?.to === offset) last.to += child.nodeSize;
    else regions.push({ from: offset, to: offset + child.nodeSize });
  });
  const units: boolean[] = [];
  for (const { from, to } of regions) {
    if (to < start || from > end) continue;
    inlineMarkdownUnitMarks(parent.textBetween(from, to, undefined, "\uFFFC")).forEach(
      (marks, index) => (units[from + index] = marks?.includes("code") ?? false),
    );
  }
  return units;
}

const ChipSelectionPluginKey = new PluginKey<DecorationSet>("composer-chip-range-selection");

function chipSelectionDecorations({ doc, selection }: EditorState): DecorationSet {
  if (selection.empty) return DecorationSet.empty;
  const decorations: Decoration[] = [];
  doc.nodesBetween(selection.from, selection.to, (node, pos) => {
    if (!node.type.name.startsWith("composer-")) return true;
    decorations.push(
      Decoration.node(pos, pos + node.nodeSize, { class: "composer-chip-range-selected" }),
    );
    return false;
  });
  return DecorationSet.create(doc, decorations);
}

/** Highlights chips inside a text selection; their node views draw no native highlight. */
/**
 * apps/web's Mod+B exception: the composer takes the chord only to bold selected text. With
 * nothing selected it lets the key through, so an app binding on it (the sidebar toggle by
 * default) runs from the composer too.
 */
const ComposerSelectionBoldExtension = ComposerBoldExtension.extend({
  addKeyboardShortcuts() {
    return {
      "Mod-b": () => !this.editor.state.selection.empty && this.editor.commands.toggleBold(),
      "Mod-B": () => !this.editor.state.selection.empty && this.editor.commands.toggleBold(),
    };
  },
});

function isComposingSelectAll(view: EditorView, event: KeyboardEvent) {
  if (!view.editable || !view.composing || event.defaultPrevented || event.repeat) return false;
  if (!event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
  const key = event.key.toLowerCase();
  if (key === "a") return true;
  if (event.code !== "KeyA") return false;
  return event.key === "Process" || (event.key.length === 1 && !/^[a-z]$/.test(key));
}

// macOS can consume Cmd+A to commit marked text while ProseMirror skips its keymap.
/** apps/web's ComposerForwardDelete: Delete at the very end keeps the last blank line. */
const ComposerForwardDelete = Extension.create({
  name: "composer-forward-delete",
  addCommands() {
    return {
      // Tiptap removes the empty block itself, even when there is nothing after the caret.
      deleteCurrentNode: () => (props) => {
        const { doc, selection } = props.tr;
        return !selection.eq(Selection.atEnd(doc)) && commands.deleteCurrentNode()(props);
      },
    };
  },
});

const ComposerImeSelectAll = Extension.create({
  name: "composer-ime-select-all",
  addProseMirrorPlugins() {
    if (!isMacPlatform(navigator.platform)) return [];
    let preserveAllSelection = false;
    return [
      new Plugin({
        appendTransaction(transactions, { selection: before }, state) {
          if (!preserveAllSelection) return null;
          if (
            !(before instanceof AllSelection) ||
            transactions.some((tr) => tr.docChanged || tr.getMeta("pointer"))
          ) {
            preserveAllSelection = false;
            return null;
          }
          const { selection: next } = state;
          if (!(next instanceof TextSelection)) return null;
          preserveAllSelection = false;
          // Delayed IME cleanup reads back only text, omitting leading rules included by atStart.
          const range = TextSelection.between(before.$from, before.$to);
          if (next.empty || next.from !== range.from || next.to !== range.to) return null;
          return state.tr.setSelection(new AllSelection(state.doc));
        },
        view(view) {
          const controller = new AbortController();
          const { signal } = controller;
          let generation = 0;
          let pending = false;
          const cancel = ({ type }: Event) => {
            generation++;
            pending = false;
            if (type !== "keyup") preserveAllSelection = false;
          };
          const onKeyDown = (event: KeyboardEvent) => {
            cancel(event);
            pending = isComposingSelectAll(view, event);
          };
          const onCompositionEnd = () => {
            if (!pending) return;
            pending = false;
            const current = generation;
            // ProseMirror queues the final DOM flush in its own compositionend listener.
            queueMicrotask(() => {
              if (current !== generation || signal.aborted || view.isDestroyed) return;
              if (!view.editable || view.composing || !view.hasFocus()) return;
              view.dispatch(view.state.tr.setSelection(new AllSelection(view.state.doc)));
              preserveAllSelection = view.state.selection instanceof AllSelection;
            });
          };
          for (const type of ["keyup", "blur", "pointerdown", "mousedown", "compositionstart"]) {
            view.dom.addEventListener(type, cancel, { signal });
          }
          view.dom.addEventListener("keydown", onKeyDown, { signal });
          view.dom.addEventListener("compositionend", onCompositionEnd, { signal });
          return { destroy: () => controller.abort() };
        },
      }),
    ];
  },
});

const ComposerChipSelectionExtension = Extension.create({
  name: "composer-chip-range-selection",
  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: ChipSelectionPluginKey,
        state: {
          init: (_, state) => chipSelectionDecorations(state),
          apply: (tr, old, _, state) =>
            tr.docChanged || tr.selectionSet ? chipSelectionDecorations(state) : old,
        },
        props: {
          decorations: (state) => ChipSelectionPluginKey.getState(state),
          handleDOMEvents: {
            // Chrome's IME skips deleting a range bounded by a user-select: none chip.
            compositionstart: (view) => {
              if (ChipSelectionPluginKey.getState(view.state)?.find().length) {
                view.dispatch(markAsCompositionReplace(view.state.tr.deleteSelection()));
              }
              return false;
            },
          },
        },
      }),
    ];
  },
});

/** Decide grouping in dispatch middleware before the history plugin applies the transaction. */
const ComposerUndoGroupingExtension = Extension.create<
  Record<string, never>,
  { previous: ComposerChangeKind | null }
>({
  name: "composer-undo-grouping",
  addStorage() {
    return { previous: null };
  },
  dispatchTransaction({ transaction, next }) {
    this.storage.previous = groupUndoByChangeKind(transaction, this.storage.previous);
    next(transaction);
  },
});

/** What a code block's language button needs from its editor. */
interface CodeBlockContext {
  readonly chips: ChipContext;
  readonly emit: (event: PromptEditorEvent) => void;
  readonly disabled: () => boolean;
  /** Each code block's position, by its language button's id. */
  readonly blocks: Map<string, () => number | undefined>;
}

let codeBlockAnchors = 0;

/**
 * The code block's frame: apps/web's ComposerCodeBlockNodeView, a header whose button opens the
 * language picker over the editable code.
 */
const codeBlockView =
  (context: CodeBlockContext) =>
  ({ node, getPos }: NodeViewRendererProps): NodeView => {
    const dom = document.createElement("div");
    dom.className = "t3-chat-codeblock composer-codeblock";
    const header = document.createElement("div");
    header.className = "t3-chat-codeblock-header";
    header.contentEditable = "false";
    const anchorId = `composer-code-language-${++codeBlockAnchors}`;
    const button = document.createElement("button");
    button.type = "button";
    button.id = anchorId;
    button.className =
      "-ml-1.5 inline-flex h-6 min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64";
    const icon = document.createElement("span");
    icon.className = "inline-block shrink-0";
    icon.setAttribute("aria-hidden", "true");
    const label = document.createElement("span");
    label.className = "max-w-40 truncate";
    const chevron = createElement(ChevronDown, {
      "aria-hidden": "true",
      width: "14",
      height: "14",
      class: "shrink-0 opacity-60",
    });
    button.append(icon, label, chevron);
    header.append(button);
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    pre.append(code);
    dom.append(header, pre);
    let current = node;
    const languageOf = () =>
      languageOfInfoString(
        typeof current.attrs.language === "string" ? current.attrs.language : "",
      );
    const paint = () => {
      const m = messagesFor(context.chips.state().locale);
      const language = languageOf();
      const name = codeLanguageLabel(language, m);
      label.textContent = name;
      button.setAttribute("aria-label", m(msg`Code language: ${{ language: name }}`));
      button.disabled = context.disabled();
      icon.setAttribute(
        "style",
        (language ? languageIconStyle(codeLanguageEntry(language)?.id ?? language) : null) ??
          fileTypeIconStyle("file.txt") ??
          "",
      );
    };
    // The editor keeps its selection while the button takes the press.
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => {
      if (!context.chips.isEditable()) return;
      context.emit({ _tag: "PressedCodeLanguage", anchorId, language: languageOf() });
    });
    const view = { refresh: paint };
    context.chips.views.add(view);
    context.blocks.set(anchorId, () => (typeof getPos === "function" ? getPos() : undefined));
    paint();
    return {
      dom,
      contentDOM: code,
      update: (next) => {
        if (next.type !== node.type) return false;
        current = next;
        paint();
        return true;
      },
      stopEvent: (event) =>
        event.target instanceof globalThis.Node && header.contains(event.target),
      ignoreMutation: (mutation) => !code.contains(mutation.target),
      destroy: () => {
        context.chips.views.delete(view);
        context.blocks.delete(anchorId);
      },
    };
  };

/** apps/web: Select All, or a text selection over all of the editable text. */
const selectsWholeDoc = (state: EditorState) => {
  const { doc, selection } = state;
  if (selection instanceof AllSelection) return true;
  if (!(selection instanceof TextSelection) || selection.empty) return false;
  const range = TextSelection.between(doc.resolve(0), doc.resolve(doc.content.size));
  return selection.from === range.from && selection.to === range.to;
};

function createExtensions(richText: boolean, context: ChipContext, codeBlocks: CodeBlockContext) {
  return [
    StarterKit.configure({
      blockquote: false,
      bulletList: false,
      codeBlock: false,
      heading: false,
      horizontalRule: false,
      listItem: false,
      link: false,
      orderedList: false,
      underline: false,
      dropcursor: false,
      gapcursor: false,
      trailingNode: false,
      code: false,
      listKeymap: false,
      undoRedo: { newGroupDelay: COMPOSER_UNDO_GROUP_DELAY },
      italic: false,
      bold: false,
      strike: false,
      paragraph: false,
    }),
    // Ctrl/Cmd+click would node-select and outline the whole line (Wispr Flow holds Ctrl to dictate).
    Paragraph.extend({ selectable: false }),
    ComposerForwardDelete,
    ComposerUndoGroupingExtension,
    ComposerTextDirectionExtension,
    ...chipNodes(context),
    ComposerChipSelectionExtension,
    ComposerImeSelectAll,
    ...(richText
      ? [
          ComposerMarkdownSourceExtension,
          ComposerItalicExtension,
          ComposerSelectionBoldExtension,
          ComposerStrikeExtension,
          ComposerCodeExtension,
          ComposerCodeBlockExtension.extend({
            addNodeView() {
              return codeBlockView(codeBlocks);
            },
            // Tiptap's fence rule allows unserializable lists/quotes; use top-level Enter instead.
            addInputRules() {
              return [];
            },
          }),
          ...ComposerBlockExtensions.map((extension) =>
            extension.name === "blockquote"
              ? extension.extend({ addInputRules: () => [blockquoteInputRule] })
              : extension.name === "horizontalRule"
                ? extension.extend({ addInputRules: () => [horizontalRuleInputRule] })
                : extension.name === "heading"
                  ? extension.extend({ addInputRules: () => [headingInputRule] })
                  : extension,
          ),
          ...ComposerListExtensions.map((extension) =>
            extension.name === "listItem"
              ? extension
              : extension.extend({
                  addInputRules() {
                    return this.name === "bulletList"
                      ? [
                          listMarkerInputRule(/^(?<marker>[*+])(?<space>\s)$/, "bulletList"),
                          listMarkerInputRule(
                            /^(?<marker>-)(?<space>[ \t]+)(?<carried>[^\s[])$/,
                            "bulletList",
                          ),
                        ]
                      : [
                          listMarkerInputRule(
                            /^(?<marker>\d{1,9}[.)])(?<space>\s)$/,
                            "orderedList",
                          ),
                        ];
                  },
                }),
          ),
          ComposerTaskListExtension,
          ComposerTaskItemExtension.extend({
            addInputRules() {
              return [taskInputRule(this.type), bulletToTaskInputRule];
            },
          }),
        ]
      : []),
  ];
}

/** Split newlines into paragraphs; trailing hard breaks render no visible line. */
function markdownContent(
  value: string,
  skillLabelFor: (name: string) => SkillMeta | null,
  options: {
    styling: boolean;
    blocks?: boolean;
    literalLength?: number;
    isKnownModel: IsKnownModel;
  },
): JSONContent[] | JSONContent | null {
  const blocks = buildTiptapContent(value, skillLabelFor, options);
  if (blocks.length === 1 && blocks[0]?.type === "paragraph") {
    const inline = (blocks[0]?.content ?? []) as JSONContent[];
    return inline.length === 0 ? null : inline;
  }
  return blocks as JSONContent[];
}

const markdownOffsetOf = (editor: Editor, pmPos: number) => {
  const map = serializeEditorDoc(editor.state.doc);
  return Math.max(0, Math.min(map.value.length, flatToMarkdown(map, pmToFlat(map, pmPos))));
};

/** Placing the caret can show Markdown markers, so place it again in the shown source. */
function selectMarkdownOffset(editor: Editor, source: string, offset: number, end = offset): void {
  for (let pass = 0; pass < 2; pass += 1) {
    const map = serializeEditorDoc(editor.state.doc);
    const toPm = (at: number) =>
      flatToPm(map, markdownToFlat(map, serializedMarkdownOffset(source, map.value, at)));
    const pos = toPm(offset);
    const head = end === offset ? pos : toPm(end);
    const { selection } = editor.state;
    if (pass > 0 && selection.from === pos && selection.to === head) return;
    editor.view.dispatch(
      editor.state.tr
        .setSelection(TextSelection.create(editor.state.doc, pos, head))
        .setMeta(SILENT_SELECTION_META, true),
    );
  }
}

/** Scrolls only the editor's own box: a mounting composer must not move the timeline or page. */
function revealCaretInEditor(editor: Editor): void {
  const scroller = editor.view.dom;
  const caret = editor.view.coordsAtPos(editor.state.selection.head);
  const box = scroller.getBoundingClientRect();
  const style = getComputedStyle(scroller);
  const bottom = box.bottom - parseFloat(style.paddingBottom);
  const top = box.top + parseFloat(style.paddingTop);
  if (caret.bottom > bottom) scroller.scrollTop += caret.bottom - bottom;
  else if (caret.top < top) scroller.scrollTop -= top - caret.top;
}

let lastEditSeq = 0;

/**
 * apps/web's ComposerPromptEditorTiptap without React: a Tiptap editor whose document is the
 * draft's Markdown. It reports each edit as the draft text and caret, and takes the draft back
 * from `update`, ignoring renders older than its latest report.
 */
export function createPromptEditor(
  host: HTMLElement,
  initial: PromptEditorState,
  emit: (event: PromptEditorEvent) => void,
): PromptEditorController {
  let state = initial;
  const skillLabelFor = (name: string): SkillMeta | null => {
    const skill = state.skills.find((candidate) => candidate.name === name);
    return skill ? { label: skill.label, description: skill.description } : null;
  };
  const isKnownModel: IsKnownModel = (instanceId, model) =>
    state.models.some((entry) => entry.instanceId === instanceId && entry.model === model);
  const docJson = (value: string) =>
    buildDocJson(value, skillLabelFor, { styling: state.richText, isKnownModel });

  const chipContext: ChipContext = {
    state: () => state,
    emit,
    citationStart: (pos) => {
      const map = serializeEditorDoc(editor.state.doc);
      const run = map.runs.find(
        (entry) =>
          entry.kind === "token" && entry.nodeName === "composer-citation" && entry.pmPos === pos,
      );
      return run?.mdStart ?? null;
    },
    removeChip: (pos, size) => {
      editor.commands.deleteRange({ from: pos, to: pos + size });
    },
    isEditable: () => editor.isEditable,
    views: new Set(),
  };

  const codeBlockContext: CodeBlockContext = {
    chips: chipContext,
    emit,
    disabled: () => state.disabled,
    blocks: new Map(),
  };
  let appliedCodeLanguage = initial.codeLanguage?.seq ?? 0;

  let latestReport = 0;
  let snapshot: {
    value: string;
    cursor: number;
    selectionEnd: number;
    selectsAll?: boolean;
  } = {
    value: initial.value,
    cursor: initial.cursor ?? initial.value.length,
    selectionEnd: initial.cursor ?? initial.value.length,
  };
  let applying = false;
  let draftKey = initial.draftKey;
  // Rich text changes the schema, so the view mounts a new editor when it changes.
  const richText = initial.richText;
  let pasteAsTextUntil = 0;
  let destroyed = false;
  const compositionWaits = new Set<() => void>();
  /**
   * Runs `run` once an open composition ends, as inserting a chip into it duplicates its text.
   * The limit is for Android, which can keep a word composing while idle. A switched draft or a
   * closed editor ends the wait at once, so the files still reach the draft they were pasted in.
   */
  const afterComposition = (run: () => void) => {
    if (!editor.view.composing) return run();
    const { dom } = editor.view;
    const finish = () => {
      dom.removeEventListener("compositionend", ended);
      clearTimeout(timer);
      if (compositionWaits.delete(finish)) run();
    };
    // ProseMirror flushes the composed text in a microtask from its own compositionend listener.
    const ended = () => queueMicrotask(finish);
    const timer = setTimeout(finish, 10_000);
    compositionWaits.add(finish);
    dom.addEventListener("compositionend", ended);
  };
  const finishCompositionWaits = () => {
    for (const finish of compositionWaits) finish();
  };

  let lastReportedTransaction: Transaction | null = null;

  const emitEdited = (textChanged: boolean) => {
    latestReport = ++lastEditSeq;
    emit({ _tag: "Edited", seq: latestReport, ...snapshot, textChanged });
  };

  const report = (current: Editor, transaction: Transaction) => {
    if (applying || transaction.getMeta(SILENT_SELECTION_META)) return;
    // Tiptap fires both onUpdate and onSelectionUpdate for one typing transaction.
    if (transaction === lastReportedTransaction) return;
    lastReportedTransaction = transaction;
    const map = serializeEditorDoc(current.state.doc);
    const offset = (position: number) =>
      Math.max(0, Math.min(map.value.length, flatToMarkdown(map, pmToFlat(map, position))));
    const cursor = offset(current.state.selection.from);
    const selectionEnd = Math.max(cursor, offset(current.state.selection.to));
    const selectsAll = richText && selectsWholeDoc(current.state);
    if (
      map.value === snapshot.value &&
      cursor === snapshot.cursor &&
      selectionEnd === snapshot.selectionEnd &&
      selectsAll === (snapshot.selectsAll === true)
    ) {
      return;
    }
    const textChanged = map.value !== snapshot.value;
    snapshot = { value: map.value, cursor, selectionEnd, ...(selectsAll ? { selectsAll } : {}) };
    // As apps/web, the draft keeps where its caret or selection was for when it opens again.
    if (draftKey !== null)
      saveDraftSelection(draftKey, map.value, { start: cursor, end: selectionEnd });
    emitEdited(textChanged);
  };

  /** `newLineAt` inserts on a fresh line created at that block boundary, in the same undo step. */
  const insertClipboardText = (view: EditorView, text: string, newLineAt?: number): boolean => {
    if (!text) return false;
    const onNewLine = newLineAt !== undefined;
    // Paste verbatim inside code; markdown parsing would split code spans or blocks and create chips.
    if (!onNewLine && isInCodeBlock(view)) {
      const { from, to } = view.state.selection;
      view.dispatch(
        markAsClipboardEdit(view.state.tr.insertText(text, from, to), "paste").scrollIntoView(),
      );
      return true;
    }
    if (!onNewLine && !text.includes("`") && isSelectionInInlineCode(view)) {
      const { from, to } = view.state.selection;
      view.dispatch(
        markAsClipboardEdit(
          view.state.tr.insertText(text.replace(/\r\n?|\n/g, " "), from, to),
          "paste",
        ).scrollIntoView(),
      );
      return true;
    }
    // Shown Markdown source is parsed when the caret leaves, so paste one line into it as text.
    const sourceType = view.state.schema.marks[MARKDOWN_SOURCE_MARK];
    const { from: pasteFrom, to: pasteTo, $from: $pasteFrom } = view.state.selection;
    if (
      !onNewLine &&
      sourceType?.isInSet($pasteFrom.marks()) &&
      !text.includes("\n") &&
      collectComposerPromptInlineTokens(`${text}\n`).length === 0
    ) {
      view.dispatch(
        markAsClipboardEdit(
          view.state.tr.insertText(text, pasteFrom, pasteTo),
          "paste",
        ).scrollIntoView(),
      );
      return true;
    }
    const tokens = collectComposerPromptInlineTokens(`${text}\n`);
    const isChip = (token: (typeof tokens)[number] | undefined) =>
      token?.type === "secret" ||
      token?.type === "mention" ||
      (token?.type === "skill" && skillLabelFor(token.value) !== null) ||
      (token?.type === "model" && isKnownModel(token.instanceId, token.model));
    const lastToken = tokens.at(-1);
    if (isChip(lastToken) && lastToken?.end === text.length) text += " ";
    if (!onNewLine && isChip(tokens[0]) && tokens[0]?.start === 0) {
      const map = serializeEditorDoc(view.state.doc);
      const offset = flatToMarkdown(map, pmToFlat(map, view.state.selection.from));
      if (offset > 0 && !/\s/.test(map.value[offset - 1]!)) text = ` ${text}`;
    }
    const $paste = onNewLine ? view.state.doc.resolve(newLineAt) : view.state.selection.$from;
    const nested = ["listItem", "taskItem", "blockquote"].some((name) => hasAncestor($paste, name));
    const content = markdownContent(text, skillLabelFor, {
      styling: richText,
      blocks: !nested,
      isKnownModel,
    });
    const pastedList =
      !onNewLine &&
      $paste.parentOffset === 0 &&
      $paste.depth >= 3 &&
      ["listItem", "taskItem"].includes($paste.node(-1).type.name)
        ? listToPaste(
            buildTiptapContent(text, skillLabelFor, {
              styling: richText,
              isKnownModel,
            }) as Array<JSONContent>,
            $paste.node(-2),
            $paste.node(-1),
          )
        : undefined;
    // A list or quote cannot hold a code block, so a paste of exactly one closed block ends it.
    const pastedCode = nested && !onNewLine ? closedCodeBlockNode(view.state.schema, text) : null;
    if (content === null && pastedList === undefined && pastedCode === null) return true;
    editor
      .chain()
      .command(({ tr }) => {
        markAsClipboardEdit(tr, "paste");
        if (onNewLine) {
          tr.insert(newLineAt, tr.doc.type.schema.nodes.paragraph!.create());
          tr.setSelection(TextSelection.create(tr.doc, newLineAt + 1));
        }
        return true;
      })
      // Pasted chips and lines would split shown Markdown, so parse it first.
      .command(collapseShownMarkdownSource)
      .command(({ tr, commands }) => {
        if (pastedList !== undefined) {
          pasteList(tr, pastedList);
          return true;
        }
        if (pastedCode !== null) {
          tr.delete(tr.selection.from, tr.selection.to);
          const { $from, from } = tr.selection;
          if ($from.depth < 4 && $from.parentOffset === 0 && $from.parent.content.size > 0) {
            // Before the first character it goes above the item, which keeps its marker.
            tr.insert($from.before($from.index(1) === 0 ? 1 : 2), pastedCode);
            return true;
          }
          // The rest of the caret's line goes on a new line below. Unlike replaceSelection, this
          // keeps a list whose only item is empty.
          const line = tr.doc.type.schema.nodes.paragraph!.create();
          tr.replace(from, from, new Slice(Fragment.from([pastedCode, line]), 0, 1));
          const below = from + $from.depth + pastedCode.nodeSize + 1;
          tr.setSelection(TextSelection.create(tr.doc, below));
          return true;
        }
        if (content === null) return true;
        const nodes = Array.isArray(content)
          ? content.map((json) => tr.doc.type.schema.nodeFromJSON(json))
          : [];
        if (nodes.length < 2 || !nodes.every((node) => node.isBlock)) {
          return commands.insertContent(content);
        }
        // Open paragraph edges join the caret's line and the text after it, as typed lines do.
        const open = (node: ProseMirrorNode) => (node.type.name === "paragraph" ? 1 : 0);
        tr.replaceSelection(new Slice(Fragment.from(nodes), open(nodes[0]!), open(nodes.at(-1)!)));
        return true;
      })
      .command(({ tr }) => {
        // Move after a pasted rule so the next keystroke cannot replace it.
        const { selection } = tr;
        if (!(selection instanceof NodeSelection) || !selection.node.isBlock) return true;
        if (!tr.doc.resolve(selection.to).nodeAfter?.isTextblock) {
          tr.insert(selection.to, tr.doc.type.schema.nodes.paragraph!.create());
        }
        tr.setSelection(TextSelection.create(tr.doc, selection.to + 1));
        return true;
      })
      .scrollIntoView()
      .run();
    return true;
  };

  /**
   * apps/web's offerToStorePastedSecret: a key pasted alone fills the thread's open secret
   * request; otherwise the keys leave the paste as chips and the rest is inserted. False when the
   * paste holds no key, or keys cannot be kept here, so it pastes as it is.
   */
  const takePastedSecrets = (
    view: EditorView,
    paste: { readonly text: string; readonly context: ComposerContextClipboardFragment | null },
    plain: string,
    selection: { readonly start: number; readonly end: number },
  ): boolean => {
    const detected = detectPastedSecrets(plain, paste.text);
    if (detected === null) return false;
    const { requestScope, store } = state.secretPaste;
    const [first] = detected.secrets;
    if (
      requestScope !== null &&
      first !== undefined &&
      detected.secrets.length === 1 &&
      !detected.text &&
      fillPendingSecretRequest(requestScope, first.value)
    ) {
      return true;
    }
    if (!store) return false;
    emit({
      _tag: "PastedSecrets",
      keys: detected.secrets.map((key) => ({
        name: key.name,
        value: Redacted.make(key.value),
        text: Redacted.make(key.text),
      })),
    });
    const rest = detected.text;
    if (rest && paste.context !== null && paste.context.records.length > 0) {
      emit({ _tag: "PastedContext", text: rest, context: paste.context, selection });
    } else if (rest) {
      insertClipboardText(view, rest);
    } else if (!view.state.selection.empty) {
      view.dispatch(markAsClipboardEdit(view.state.tr.deleteSelection(), "paste"));
    }
    return true;
  };

  const pastedText = (data: DataTransfer, plainTextOnly: boolean) => {
    const plain = data.getData("text/plain").replace(/^﻿/, "").replace(/\r\n?/g, "\n");
    return plainTextOnly || !plain
      ? plain
      : restorePastedMarkdownLinks(plain, data.getData("text/html"));
  };

  const editorAttributes = (): Record<string, string> => ({
    ...state.attributes,
    class:
      "composer-tiptap -m-1 block max-h-52 min-h-[calc(2lh+--spacing(2))] overflow-y-auto p-1 whitespace-pre-wrap wrap-break-word bg-transparent leading-relaxed text-foreground focus:outline-none",
    "data-testid": "composer-editor",
    "data-composer-rich-text": richText ? "true" : "false",
    role: "textbox",
    "aria-multiline": "true",
    ...(state.disabled ? { "aria-readonly": "true" } : {}),
  });

  const editor: Editor = new Editor({
    element: host,
    extensions: createExtensions(richText, chipContext, codeBlockContext),
    content: docJson(initial.value),
    editable: !initial.disabled,
    // The composer parses pasted and dropped text itself; paste rules would restyle literal `*`.
    enablePasteRules: false,
    editorProps: {
      attributes: editorAttributes(),
      handleDOMEvents: {
        // Chromium shares one document undo stack across inputs, so undoing past another field's
        // edits can fire historyUndo/historyRedo on an unfocused composer.
        beforeinput: (view, event) => {
          if (
            (event.inputType === "historyUndo" || event.inputType === "historyRedo") &&
            !view.hasFocus()
          ) {
            event.preventDefault();
            return true;
          }
          // Chromium leaves the caret one character early per newline when a dictation tool inserts
          // several lines at once, so insert them one by one. ProseMirror still reads a single edit.
          // It reads a lone newline as Enter, so that stays native.
          const { data } = event;
          if (
            event.inputType === "insertText" &&
            data?.includes("\n") &&
            /\S/.test(data) &&
            !view.composing
          ) {
            const { ownerDocument } = view.dom;
            let replayed = false;
            data.split(/\r\n?|\n/).forEach((line, index) => {
              if (index > 0) replayed = ownerDocument.execCommand("insertParagraph") || replayed;
              if (line) replayed = ownerDocument.execCommand("insertText", false, line) || replayed;
            });
            // Firefox refuses these while a script's own execCommand runs; its native edit goes ahead.
            if (!replayed) return false;
            event.preventDefault();
            return true;
          }
          return false;
        },
        // The composer's own key handling runs first, on the document; a key it used is done.
        keydown: (view, event) => {
          if (isPasteAsTextShortcut(event, isMacPlatform(navigator.platform))) {
            pasteAsTextUntil = Date.now() + 1_000;
          }
          if (event.defaultPrevented) return true;
          // An app command bound to a mark chord wins: true skips the editor's keymaps without
          // preventDefault, so the page's keydown listener still runs it.
          const chord = richTextFormattingChord({
            key: event.key,
            code: event.code,
            meta: event.metaKey,
            ctrl: event.ctrlKey,
            alt: event.altKey,
            shift: event.shiftKey,
          });
          if (chord !== null && state.appFormattingChords.includes(chord)) return true;
          // With Caps Lock on, Shift+Z arrives as a lowercase z. ProseMirror retries a redo with
          // nothing left to redo without Shift, which would undo.
          if (
            event.shiftKey &&
            (event.ctrlKey || event.metaKey) &&
            (event.key === "z" || event.key === "я") &&
            redoDepth(view.state) === 0
          ) {
            return true;
          }
          // ProseMirror claims every Escape, which hid it from app commands such as stopping a turn.
          if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
            // Some browsers drop isComposing mid-composition; keep that Escape from app commands.
            if (view.composing) {
              event.stopPropagation();
              return true;
            }
            if (view.someProp("handleKeyDown", (handler) => handler(view, event))) {
              event.preventDefault();
            }
            return true;
          }
          return false;
        },
        copy: (view, event) => copyOrCut(view, event, false),
        cut: (view, event) => copyOrCut(view, event, true),
      },
      handleKeyDown: (view, event) => handleKeyDown(view, event),
      handleTextInput: (view, inputFrom, inputTo, text) => {
        if (!richText || view.composing || text.length !== 1) return false;
        const closer = SURROUND_CLOSE[text];
        const { selection } = view.state;
        const textSelection =
          selection instanceof AllSelection
            ? TextSelection.between(selection.$from, selection.$to)
            : selection;
        // After Select All, a key press reports the document's range and a DOM edit the text's.
        if (
          !closer ||
          !(textSelection instanceof TextSelection) ||
          textSelection.empty ||
          ![selection, textSelection].some(
            (range) => range.from === inputFrom && range.to === inputTo,
          )
        ) {
          return false;
        }
        const { from, to } = textSelection;
        // Do not wrap chips, atoms, or styled text; shown Markdown source is plain text.
        let touchesSpecial = false;
        view.state.doc.nodesBetween(from, to, (node) => {
          if (
            (node.isAtom && node.isInline && !node.isText) ||
            (node.isText && node.marks.some((mark) => mark.type.name !== MARKDOWN_SOURCE_MARK))
          ) {
            touchesSpecial = true;
            return false;
          }
          return true;
        });
        if (touchesSpecial) return false;
        if (!selectionInOneCodeBlock({ selection: textSelection })) {
          const map = serializeEditorDoc(view.state.doc);
          const startMd = flatToMarkdown(map, pmToFlat(map, from));
          const endMd = flatToMarkdown(map, pmToFlat(map, to));
          if (selectionTouchesMentionBoundary(map.value, startMd, endMd)) return false;
        }
        const markTr = surroundSelectionWithMark(view.state, from, to, text);
        if (markTr) {
          view.dispatch(markTr);
          return true;
        }
        const tr = view.state.tr.insertText(closer, to).insertText(text, from);
        tr.setSelection(TextSelection.create(tr.doc, from + text.length, to + text.length));
        view.dispatch(tr);
        return true;
      },
      handlePaste: (view, event) => {
        const data = event.clipboardData;
        if (!data) return false;
        // Folders come as files too; the composer turns them into `@path` mentions.
        const files: File[] = [];
        const folders: File[] = [];
        let unreadyImages = 0;
        for (const item of data.items) {
          if (item.kind !== "file") continue;
          const file = item.getAsFile();
          if (file === null) {
            if (item.type.toLowerCase().startsWith("image/")) unreadyImages += 1;
            continue;
          }
          files.push(file);
          if (item.webkitGetAsEntry()?.isDirectory === true) folders.push(file);
        }
        const asText = Date.now() <= pasteAsTextUntil;
        pasteAsTextUntil = 0;
        const takeImage = asText ? undefined : wslImagePasteReader(data, event.isTrusted);
        if (takeImage) {
          event.preventDefault();
          const map = serializeEditorDoc(view.state.doc);
          const selection = {
            start: flatToMarkdown(map, pmToFlat(map, view.state.selection.from)),
            end: flatToMarkdown(map, pmToFlat(map, view.state.selection.to)),
          };
          // An empty clipboard is a no-op.
          void takeImage().then(
            (png) => {
              if (png !== null && !destroyed) {
                emit({ _tag: "PastedFiles", files: [wslPastedImage(png)], selection });
              }
            },
            () => undefined,
          );
          return true;
        }
        if (clipboardImageNotReady({ types: data.types, files, folders, unreadyImages })) {
          event.preventDefault();
          emit({ _tag: "PastedUnreadyImage" });
          return true;
        }
        // apps/web's onComposerPaste: Word adds a picture of its text, Copy Image adds the image's
        // URL, and a chat message adds its pictures beside its text.
        const { paste, attachFiles, besideText } = planComposerPaste({
          data,
          files,
          asText,
          plainTextOnly: asText || pastesIntoCode(view),
        });
        const map = serializeEditorDoc(view.state.doc);
        const selection = {
          start: flatToMarkdown(map, pmToFlat(map, view.state.selection.from)),
          end: flatToMarkdown(map, pmToFlat(map, view.state.selection.to)),
        };
        if (attachFiles) {
          event.preventDefault();
          afterComposition(() => {
            const now = serializeEditorDoc(view.state.doc);
            emit({
              _tag: "PastedFiles",
              files,
              selection: {
                start: flatToMarkdown(now, pmToFlat(now, view.state.selection.from)),
                end: flatToMarkdown(now, pmToFlat(now, view.state.selection.to)),
              },
            });
          });
          return true;
        }
        if (!asText && takePastedSecrets(view, paste, pastedText(data, true), selection)) {
          event.preventDefault();
          if (besideText.length > 0) emit({ _tag: "PastedFiles", files: besideText });
          return true;
        }
        if (besideText.length > 0) emit({ _tag: "PastedFiles", files: besideText });
        const text = paste.text;
        const pasteContext = (context: ComposerContextClipboardFragment) => {
          // The composer brings the records into the draft, so it places the text that names them.
          event.preventDefault();
          emit({ _tag: "PastedContext", text, context, selection });
          return true;
        };
        // Copied chips stay chips; a long paste that only links threads still folds, as apps/web.
        if (paste.hasCopiedContext && paste.context !== null) return pasteContext(paste.context);
        const decision = pasteDecision({
          text,
          asText,
          valueLength: map.value.length,
          selection,
          attachLimit: state.pasteAttachLimit,
        });
        if (decision === "inline" && paste.context !== null && paste.context.records.length > 0) {
          return pasteContext(paste.context);
        }
        if (decision === "attach") {
          event.preventDefault();
          // The folded file is a chip too. The commit moves the text, so it goes to the caret then.
          afterComposition(() => {
            const now = serializeEditorDoc(view.state.doc);
            emit({
              _tag: "PastedLongText",
              text,
              selection: {
                start: flatToMarkdown(now, pmToFlat(now, view.state.selection.from)),
                end: flatToMarkdown(now, pmToFlat(now, view.state.selection.to)),
              },
            });
          });
          return true;
        }
        if (decision !== "inline") {
          event.preventDefault();
          emit({
            _tag: "PastedTooLarge",
            reason: decision === "too-large-for-message" ? "message" : "attachment",
          });
          return true;
        }
        if (!insertClipboardText(view, text)) return false;
        event.preventDefault();
        return true;
      },
      handleDrop: (view, event, _slice, moved) => {
        const data = event.dataTransfer;
        // Files and drags that start inside the editor keep ProseMirror's own drop.
        if (moved || view.dragging || !data || data.files.length > 0) return false;
        const target = view.posAtCoords({ left: event.clientX, top: event.clientY });
        if (!target || !pastedText(data, true)) return false;
        let pos = target.pos;
        const $target = view.state.doc.resolve(pos);
        if (!$target.parent.inlineContent) {
          const isEmptyParagraph = (node: typeof $target.nodeAfter) =>
            node?.type.name === "paragraph" && node.content.size === 0;
          if (isEmptyParagraph($target.nodeAfter)) pos += 1;
          else if (isEmptyParagraph($target.nodeBefore)) pos -= 1;
          else {
            const index = $target.index();
            const paragraph = view.state.schema.nodes.paragraph!;
            if (!$target.parent.canReplaceWith(index, index, paragraph)) return false;
            view.focus();
            return insertClipboardText(view, pastedText(data, false), pos);
          }
        }
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
        view.focus();
        return insertClipboardText(view, pastedText(data, isInCode(view)));
      },
    },
    onUpdate: ({ editor: updated, transaction }) => {
      // Undo can restore a chip for a skill or model the environment no longer offers.
      if (isHistoryTransaction(transaction)) {
        const stale = skillChipReplacements(updated.state.doc, skillLabelFor, isKnownModel).filter(
          ({ node }) => node.isText,
        );
        if (stale.length > 0) {
          replaceChips(stale);
          return;
        }
      }
      report(updated, transaction);
    },
    onSelectionUpdate: ({ editor: updated, transaction }) => report(updated, transaction),
  });
  // apps/web: the visible text, or the caret, stays put while the composer's width changes.
  const stopPreservingReadingPosition = preserveReadingPosition(editor.view.dom).stop;

  const replaceChips = (replacements: ReturnType<typeof skillChipReplacements>) => {
    const transaction = editor.state.tr.setMeta("addToHistory", false);
    for (const { from, to, node } of replacements) transaction.replaceWith(from, to, node);
    editor.view.dispatch(transaction);
  };

  function copyOrCut(view: EditorView, event: ClipboardEvent, cut: boolean): boolean {
    if (!event.clipboardData || (cut && !editor.isEditable)) return false;
    const { from, to } = view.state.selection;
    if (from === to) return false;
    event.preventDefault();
    // Chips copy as the Markdown they stand for, so a paste here or in apps/web rebuilds them,
    // with the records they name beside them.
    const text = serializeSelection(view.state.doc, from, to);
    const fragment = copiedContextFragment(text, state.copyContext);
    event.clipboardData.setData("text/plain", text);
    if (fragment !== null) {
      event.clipboardData.setData(COMPOSER_CONTEXT_CLIPBOARD_MIME, fragment);
      event.clipboardData.setData("text/html", encodeComposerContextClipboardHtml(text, fragment));
    }
    if (cut) {
      editor
        .chain()
        .focus()
        .command(({ tr }) => {
          markAsClipboardEdit(tr, "cut");
          return true;
        })
        .deleteSelection()
        .run();
    }
    return true;
  }

  function handleKeyDown(view: EditorView, event: KeyboardEvent): boolean {
    // In a right-to-left line the start is on the right.
    const backArrow = caretLineDirection(view.state) === "rtl" ? "ArrowRight" : "ArrowLeft";
    const boundary = event.metaKey
      ? event.key === "ArrowLeft" || event.key === "ArrowRight"
        ? "lineboundary"
        : event.key === "ArrowUp" || event.key === "ArrowDown"
          ? "documentboundary"
          : null
      : event.key === "Home" || event.key === "End"
        ? "lineboundary"
        : null;
    if (
      isMacPlatform(navigator.platform) &&
      boundary &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.isComposing
    ) {
      const selection = view.dom.ownerDocument.getSelection();
      if (
        selection?.anchorNode &&
        view.dom.contains(selection.anchorNode) &&
        typeof selection.modify === "function"
      ) {
        event.preventDefault();
        const backward = event.key === "Home" || event.key === "ArrowUp" || event.key === backArrow;
        selection.modify(
          event.shiftKey ? "extend" : "move",
          backward ? "backward" : "forward",
          boundary,
        );
        if (selection.anchorNode && selection.focusNode) {
          const tr = view.state.tr.setSelection(
            TextSelection.create(
              view.state.doc,
              view.posAtDOM(selection.anchorNode, selection.anchorOffset),
              view.posAtDOM(selection.focusNode, selection.focusOffset),
            ),
          );
          // A marker has two caret stops at one document position; keep the outer one.
          if (richText && tr.selection.empty) {
            const { $head } = tr.selection;
            tr.setStoredMarks((backward ? $head.nodeBefore : $head.nodeAfter)?.marks ?? []);
          }
          view.dispatch(tr.scrollIntoView());
        }
        return true;
      }
    }
    if (
      ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key) &&
      !event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.isComposing &&
      view.state.selection.empty
    ) {
      const { $from } = view.state.selection;
      const direction = event.key === "ArrowUp" || event.key === backArrow ? -1 : 1;
      const horizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
      const atDocumentEdge =
        $from.pos ===
        (direction === -1
          ? TextSelection.atStart(view.state.doc).from
          : TextSelection.atEnd(view.state.doc).to);
      // Visit the styled edge's other stop before a chip so the plain stop stays reachable.
      const step =
        horizontal || atDocumentEdge ? stepCaretAcrossStyledEdge(view.state, direction) : null;
      if (step) {
        event.preventDefault();
        view.dispatch(step);
        return true;
      }
      const adjacent = direction === -1 ? $from.nodeBefore : $from.nodeAfter;
      if (horizontal && adjacent?.type.name.startsWith("composer-")) {
        event.preventDefault();
        view.dispatch(
          view.state.tr
            .setSelection(
              TextSelection.create(view.state.doc, $from.pos + direction * adjacent.nodeSize),
            )
            .scrollIntoView(),
        );
        return true;
      }
    }
    // Native tab order skips citation comment buttons inside the editor.
    if (
      event.key === "Tab" &&
      event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      view.state.selection.empty
    ) {
      const citationStart = citationBeforeCaret(view.state.selection.$from);
      if (citationStart !== null) {
        const chip = view.nodeDOM(citationStart);
        const commentButton =
          chip instanceof HTMLElement
            ? chip.querySelector<HTMLElement>("[data-citation-comment-trigger]")
            : null;
        if (commentButton) {
          event.preventDefault();
          commentButton.focus();
          return true;
        }
      }
    }
    if (event.key === "Enter" && (event.isComposing || event.keyCode === 229)) return true;
    if (
      event.key === "Tab" &&
      !event.metaKey &&
      !event.ctrlKey &&
      selectionInOneCodeBlock(view.state)
    ) {
      event.preventDefault();
      return indentCodeBlock(view.state, event.shiftKey ? "out" : "in", (tr) => view.dispatch(tr));
    }
    if (
      event.key === "Enter" &&
      richText &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.isComposing
    ) {
      if (selectionInOneCodeBlock(view.state)) {
        event.preventDefault();
        const dispatch = (tr: Transaction) => view.dispatch(tr.scrollIntoView());
        return (
          exitCodeBlockOnClosingFence(view.state, dispatch) ||
          exitCodeBlockOnTrailingBlankLines(view) ||
          indentedNewlineInCodeBlock(view.state, dispatch) ||
          newlineInCode(view.state, dispatch)
        );
      }
      if (convertCodeFenceOnEnter(view.state, (tr) => view.dispatch(tr))) {
        event.preventDefault();
        return true;
      }
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const inList = richText && (editor.isActive("taskItem") || editor.isActive("listItem"));
      if (inList && splitOrLiftListItem(editor, collapseShownMarkdownSource)) return true;
      if (
        richText &&
        hasAncestor(view.state.selection.$from, "blockquote") &&
        view.state.selection.$from.parent.content.size === 0 &&
        editor.commands.lift("blockquote")
      ) {
        return true;
      }
      // Parse shown Markdown first, or the split leaves each half with one delimiter.
      return (
        editor
          .chain()
          .command(collapseShownMarkdownSource)
          .command(({ state: current, dispatch }) => splitBlockKeepMarks(current, dispatch))
          .scrollIntoView()
          .run() ||
        // An empty bullet under a checkbox can do neither. Leave the list here, or the keymap
        // does it for Enter only and adds a line break for Shift+Enter.
        editor.chain().liftEmptyBlock().scrollIntoView().run()
      );
    }
    return false;
  }

  const onDesktopPasteAsText = () => {
    pasteAsTextUntil = Date.now() + 1_000;
  };
  host.addEventListener(DESKTOP_PASTE_AS_TEXT_EVENT, onDesktopPasteAsText);

  const editorMode = richText ? "rich" : "plain";
  /** Sets the draft's state aside with its undo history, as apps/web's composerDraftHistory. */
  const saveHistory = () => {
    if (draftKey !== null) saveComposerDraftEditorState(draftKey, editor.state, editorMode);
  };
  /** The draft's state with its undo history, when it was set aside showing `value`. */
  const restoredHistory = (value: string) =>
    draftKey === null
      ? null
      : restoreComposerDraftEditorState({
          draftKey,
          mode: editorMode,
          expectedValue: value,
          serialize: (saved) => serializeEditorDoc(saved.doc).value,
          targetSchema: editor.schema,
          targetPlugins: editor.state.plugins,
        });

  /** Where the draft's saved selection from `at` ends, or `at` when none starts there. */
  const savedEnd = (value: string, at: number) => {
    const saved = draftKey === null ? null : readDraftSelection(draftKey, value);
    return saved !== null && saved.start === at ? saved.end : at;
  };

  /** Shows `value` with the caret at `cursor`, as apps/web's controlled-value effect. */
  const show = (
    value: string,
    cursor: number,
    fresh: boolean,
    restored = fresh ? restoredHistory(value) : null,
  ) => {
    applying = true;
    try {
      if (restored !== null) {
        editor.view.updateState(restored);
        // Edits elsewhere were grouped last, so the draft's next edit starts its own step.
        editor.view.dispatch(closeHistory(editor.state.tr));
        const replacements = skillChipReplacements(editor.state.doc, skillLabelFor, isKnownModel);
        if (replacements.length > 0) replaceChips(replacements);
      } else if (fresh) {
        editor.view.updateState(
          EditorState.create({
            doc: editor.schema.nodeFromJSON(docJson(value)),
            plugins: editor.state.plugins,
          }),
        );
      } else if (serializeEditorDoc(editor.state.doc).value !== value) {
        editor.commands.setContent(docJson(value), { emitUpdate: false });
      }
      // A draft opening again gets back the selection it had, when its caret is where it was.
      selectMarkdownOffset(editor, value, cursor, fresh ? savedEnd(value, cursor) : cursor);
      snapshot = {
        value,
        cursor: markdownOffsetOf(editor, editor.state.selection.from),
        selectionEnd: markdownOffsetOf(editor, editor.state.selection.to),
      };
    } finally {
      applying = false;
    }
    if (editor.view.hasFocus()) editor.view.dispatch(editor.state.tr.scrollIntoView());
    else if (fresh) requestAnimationFrame(() => !editor.isDestroyed && revealCaretInEditor(editor));
  };

  let anchoredStart: number | null = null;
  const markOpenCitation = () => {
    const id = citationCommentAnchorId(state.draftKey);
    const run =
      state.openCitationStart === null
        ? undefined
        : serializeEditorDoc(editor.state.doc).runs.find(
            (entry) =>
              entry.kind === "token" &&
              entry.nodeName === "composer-citation" &&
              entry.mdStart === state.openCitationStart,
          );
    const chip = run ? editor.view.nodeDOM(run.pmPos) : null;
    for (const element of host.querySelectorAll("[data-citation-comment-anchor]")) {
      if (element === chip) continue;
      element.removeAttribute("id");
      element.removeAttribute("data-citation-comment-anchor");
    }
    const anchored = chip instanceof HTMLElement ? state.openCitationStart : null;
    if (chip instanceof HTMLElement) {
      chip.id = id;
      chip.dataset.citationCommentAnchor = "";
    }
    if (anchored !== anchoredStart) {
      anchoredStart = anchored;
      emit({ _tag: "AnchoredCitation", start: anchored });
    }
  };

  /** apps/web's changeLanguage: rewrites the fence's language, then puts the caret after the code. */
  const applyCodeLanguage = (change: PromptEditorState["codeLanguage"]) => {
    if (change === null || change.seq <= appliedCodeLanguage) return;
    appliedCodeLanguage = change.seq;
    const pos = codeBlockContext.blocks.get(change.anchorId)?.();
    const block = pos === undefined ? null : editor.state.doc.nodeAt(pos);
    if (pos === undefined || block === null || block.type.spec.code !== true) return;
    if (!editor.isEditable) return;
    const info = typeof block.attrs.language === "string" ? block.attrs.language : "";
    editor
      .chain()
      .command(({ tr }) => {
        tr.setNodeMarkup(pos, undefined, {
          ...block.attrs,
          language: withInfoStringLanguage(info, change.language),
        });
        return true;
      })
      .focus(pos + 1 + block.content.size)
      .run();
  };

  const update = (next: PromptEditorState) => {
    const previous = state;
    state = next;
    if (next.disabled === editor.isEditable) editor.setEditable(!next.disabled, false);
    if (
      previous.disabled !== next.disabled ||
      JSON.stringify(previous.attributes) !== JSON.stringify(next.attributes)
    ) {
      editor.view.setProps({ attributes: editorAttributes() });
    }
    const cursor = Math.max(0, Math.min(next.value.length, next.cursor ?? next.value.length));
    if (next.draftKey !== draftKey) {
      finishCompositionWaits();
      // Each draft keeps its own undo, so it neither reaches into nor loses another's.
      saveHistory();
      draftKey = next.draftKey;
      show(next.value, cursor, true);
    } else if (
      showsControlledValue(latestReport, snapshot, {
        value: next.value,
        cursor,
        editSeq: next.editSeq,
      })
    ) {
      show(next.value, cursor, false);
    }
    const chipInputs = (value: PromptEditorState) =>
      JSON.stringify([value.skills, value.models, value.records, value.locale]);
    if (chipInputs(previous) !== chipInputs(next)) {
      // Reconcile loaded or switched provider skills and models without rebuilding citations.
      const replacements = skillChipReplacements(editor.state.doc, skillLabelFor, isKnownModel);
      if (replacements.length > 0) replaceChips(replacements);
      for (const view of chipContext.views) view.refresh();
    } else if (previous.disabled !== next.disabled) {
      for (const view of chipContext.views) view.refresh();
    }
    applyCodeLanguage(next.codeLanguage);
    markOpenCitation();
  };

  const restoredAtStart = restoredHistory(initial.value);
  if (initial.cursor !== null || initial.value.length > 0 || restoredAtStart !== null) {
    show(
      initial.value,
      Math.min(initial.value.length, initial.cursor ?? initial.value.length),
      true,
      restoredAtStart,
    );
  }
  markOpenCitation();

  return {
    update,
    current: () => snapshot,
    reportShown: () => emitEdited(true),
    focusAt: (cursor) => {
      // view.focus() writes the selection at once; bare DOM focus waits and can misplace a caret.
      editor.view.focus();
      if (cursor === null) return;
      const at = Math.max(0, Math.min(snapshot.value.length, cursor));
      const end = savedEnd(snapshot.value, at);
      if (at === snapshot.cursor && end === snapshot.selectionEnd) return;
      selectMarkdownOffset(editor, snapshot.value, at, end);
      snapshot = {
        value: snapshot.value,
        cursor: markdownOffsetOf(editor, editor.state.selection.from),
        selectionEnd: markdownOffsetOf(editor, editor.state.selection.to),
      };
      editor.view.dispatch(editor.state.tr.scrollIntoView());
    },
    destroy: () => {
      finishCompositionWaits();
      destroyed = true;
      host.removeEventListener(DESKTOP_PASTE_AS_TEXT_EVENT, onDesktopPasteAsText);
      saveHistory();
      stopPreservingReadingPosition();
      editor.destroy();
    },
  };
}
