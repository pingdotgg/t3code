import { useNativeFileDrag } from "../useNativeFileDrag";
import { noteComposerKeystroke } from "~/lib/composerTypingPriority";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { useAtomValue } from "@effect/atom-react";
import { documentChipKindForFileName } from "~/pierre-icons";
import { isProviderSkillUserInvocable } from "@t3tools/client-runtime/providerSkills";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import {
  Extension,
  findChildren,
  InputRule,
  Node,
  wrappingInputRule,
  type JSONContent,
  type TiptapEditorHTMLElement,
} from "@tiptap/core";
import { ReactNodeViewRenderer, NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { Paragraph } from "@tiptap/extension-paragraph";
import StarterKit from "@tiptap/starter-kit";
import { useGT } from "gt-react";
import { newlineInCode, splitBlockKeepMarks } from "@tiptap/pm/commands";
import { closeHistory, isHistoryTransaction, redoDepth, undoDepth } from "@tiptap/pm/history";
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
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import {
  Fragment,
  Slice,
  type Node as ProseMirrorNode,
  type NodeType,
  type ResolvedPos,
} from "@tiptap/pm/model";
import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  type AssistantCitation,
  type ComposerContextClipboardFragment,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextClipboardHtml,
} from "@t3tools/shared/composerContextClipboard";
import {
  createContext,
  use,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { EditorContent, useEditor } from "@tiptap/react";

import {
  clampCollapsedComposerCursor,
  collapseExpandedComposerCursor,
  expandCollapsedComposerCursor,
  pastedPathQueryLength,
} from "~/composer-logic";
import { useStableCallback } from "~/hooks/useStableCallback";
import { preserveReadingPosition } from "~/lib/preserveReadingPosition";
import { caretLineDirection, ComposerTextDirectionExtension } from "~/composer-text-direction";
import {
  collapseShownMarkdownSource,
  ComposerMarkdownSourceExtension,
} from "~/composer-markdown-source";
import { inlineMarkdownUnitMarks, MARKDOWN_SOURCE_MARK } from "~/composer-rich-text";
import {
  collectComposerPromptInlineTokens,
  selectionTouchesMentionBoundary,
} from "~/composer-editor-mentions";
import {
  buildDocJson,
  ComposerBlockExtensions,
  ComposerCodeBlockExtension,
  ComposerListExtensions,
  buildTiptapContent,
  convertBulletItemToTask,
  ComposerCodeExtension,
  ComposerBoldExtension,
  ComposerItalicExtension,
  ComposerStrikeExtension,
  ComposerTaskItemExtension,
  ComposerTaskListExtension,
  flatToMarkdown,
  flatToPm,
  markdownToFlat,
  pmToFlat,
  serializeEditorDoc,
  serializedMarkdownOffset,
  serializeSelection,
  skillChipReplacements,
  splitOrLiftListItem,
  surroundSelectionWithMark,
  stepCaretAcrossStyledEdge,
  type IsKnownModel,
  type RichDocMap,
  type RichRun,
  type SkillMeta,
} from "~/composer-rich-text-doc";
import {
  convertCodeFenceOnEnter,
  exitCodeBlockOnClosingFence,
  exitCodeBlockOnTrailingBlankLines,
  indentCodeBlock,
  indentedNewlineInCodeBlock,
  selectionInOneCodeBlock,
} from "~/composer-code-block";
import {
  COMPOSER_UNDO_GROUP_DELAY,
  type ComposerChangeKind,
  groupUndoByChangeKind,
  markAsClipboardEdit,
  markAsCompositionReplace,
} from "~/composer-undo-grouping";
import { collectInlineContextIds } from "~/lib/composerContextReferences";
import { resolveDiffThemeName } from "~/lib/diffThemeName";
import { isRichTextFormattingShortcut } from "~/keybindings";
import { cn, isMacPlatform } from "~/lib/utils";
import { isThreadNavigationShortcut } from "~/keybindings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { hasCommandForKeyDown } from "~/shortcuts/dispatcher";
import { fileDisplayName } from "@t3tools/shared/path";
import { WorkspaceEntryTooltip } from "./chat/WorkspaceEntryIcon";
import { FileTagChipContent } from "./chat/FileTagChip";
import { SkillChipPopover, skillPopoverDescription } from "./chat/SkillInlineText";
import { AssistantCitationChip } from "./chat/AssistantCitationChip";
import type { AssistantCitationSpeechTarget } from "./chat/AssistantCitationCommentEditor";
import { HiddenThreadContext } from "./chat/backgroundThread";
import { ModelMentionChip, modelMentionKey, modelMentionKeysAtom } from "./chat/ModelMentionChip";
import { getTimelinePageScrollKey } from "./chat/pageScrollController";
import { ContextChip } from "./ContextChip";
import {
  ComposerContextActionsContext,
  ComposerContextReferenceChip,
  ComposerContextRecordsContext,
} from "./composerContextPresentation";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { ComposerCodeBlockNodeView } from "./chat/ComposerCodeBlockNodeView";
import {
  findAssistantCitationOccurrence,
  readStoredAssistantCitationComment,
  resolveAssistantCitationCommentDismissal,
  writeStoredAssistantCitationComment,
  type AssistantCitationOccurrence,
} from "./chat/assistantCitationCommentDismissal";
import { composerCodeBlockHighlight } from "./composerCodeBlockHighlight";
import {
  importPastedComposerText,
  type PastedComposerClipboard,
  readPastedPlainText,
  readPastedComposerClipboard,
} from "./composerInlineTokenPaste";
import { didComposerSelectionChangeVisibly } from "./composerSelection";
import {
  captureComposerAttachmentInsertion,
  type ComposerAttachmentInsertion,
} from "./composerAttachmentInsertion";
import type { ComposerDraftContextRecords } from "./composerContextPresentation";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export interface ComposerPromptEditorHandle {
  focus: () => void;
  focusAt: (cursor: number) => void;
  focusAtEnd: () => void;
  pasteAtCodeBlockEnd: (clipboardData: DataTransfer) => boolean;
  readSelectionRange: () => { start: number; end: number };
  captureAttachmentInsertion: () => ComposerAttachmentInsertion | undefined;
  requestCitationComment: (request: ComposerCitationCommentRequest) => void;
  readSnapshot: () => {
    value: string;
    cursor: number;
    expandedCursor: number;
    contextIds: string[];
  };
  isCaretOnVisualEdge: (edge: "start" | "end") => boolean;
}

export interface ComposerPromptEditorProps {
  draftKey?: string;
  /** The value is a question answer that temporarily replaces the draft. */
  answeringQuestion?: boolean;
  value: string;
  cursor: number;
  /** Incremented by the host when an external rewrite must override any pending local typing. */
  externalSyncNonce?: number;
  richTextEnabled?: boolean;
  literalText?: boolean;
  contextRecords: ComposerDraftContextRecords;
  buildContextClipboardFragment?:
    | ((contextIds: ReadonlyArray<string>) => string | null)
    | undefined;
  importContextFragment?:
    | ((fragment: ComposerContextClipboardFragment) => ReadonlyMap<string, string>)
    | undefined;
  skills: ReadonlyArray<ServerProviderSkill>;
  disabled: boolean;
  workspaceUnavailable?: boolean;
  placeholder: string;
  /** Rendered after the placeholder text, such as a key hint. */
  placeholderSuffix?: ReactNode;
  ariaLabel?: string | undefined;
  suggestionListId?: string | undefined;
  activeSuggestionId?: string | undefined;
  isPathQueryActive?: () => boolean;
  containerClassName?: string;
  className?: string;
  placeholderClassName?: string;
  onChange: (
    nextValue: string,
    nextCursor: number,
    expandedCursor: number,
    cursorAdjacentToMention: boolean,
    contextIds: string[],
    /** False when only the caret or selection moved. */
    textChanged: boolean,
    /** True when the change came from undo or redo. */
    fromHistory?: boolean,
  ) => void;
  onVisibleSelectionChange?: () => void;
  onCommandKeyDown?: (key: string, event: KeyboardEvent, isTaskItem?: boolean) => boolean;
  onPageScrollKeyDown?: (key: "PageUp" | "PageDown") => void;
  onPageScrollKeyUp?: (key: string) => void;
  onPageScrollRelease?: () => void;
  onCitationSubmitAndSend?: () => boolean;
  /** Saves unsaved citation text into draftKey's replacedValue when a rewrite or draft switch replaces the document. */
  onCitationDraftSave?: (replacedValue: string, savedValue: string, draftKey: string) => void;
  /** Stored draft accessors so citation-comment dictation survives switching threads. */
  citationVoiceDraft?: ComposerCitationVoiceDraft | undefined;
  onPaste: (
    event: React.ClipboardEvent<HTMLElement>,
    readClipboard: (plainTextOnly: boolean) => PastedComposerClipboard,
  ) => void;
  editorRef: React.RefObject<ComposerPromptEditorHandle | null>;
}

export type ComposerCitationCommentRequest = {
  previousValue: string;
  value: string;
  citationStart: number;
  sourceAnchor: AssistantCitationSourceAnchor;
  insertedSpaces: CitationInsertedSpaces;
};

type ComposerCitationVoiceDraft = {
  readonly ownerScope?: string | undefined;
  readonly label: string | null;
  readonly readPrompt: () => string | null;
  readonly commitPrompt: (nextPrompt: string) => void;
  readonly open: () => void;
};

type CitationInsertedSpaces = { before: boolean; after: boolean };

type OpenCitationComment = {
  key: string;
  sourceAnchor?: AssistantCitationSourceAnchor;
  removeOnCancel?: CitationInsertedSpaces;
  voiceIdentity?: AssistantCitationOccurrence | undefined;
};

const ComposerCitationCommentContext = createContext<{
  draftKey: string;
  citationVoiceDraft?: ComposerCitationVoiceDraft | undefined;
  openComment: OpenCitationComment | null;
  onOpenChange: (
    citeKey: string,
    open: boolean,
    voiceIdentity?: AssistantCitationOccurrence | undefined,
  ) => void;
  onDraftChange: (citeKey: string, comment: string) => void;
  onSubmitAndSend: () => boolean;
}>({
  draftKey: "",
  openComment: null,
  onOpenChange: () => {},
  onDraftChange: () => {},
  onSubmitAndSend: () => false,
});

// A run's mdStart includes any formatting delimiters opened before the citation.
function resolveCitationVoiceIdentityAtRun(
  map: RichDocMap,
  run: Readonly<RichRun>,
  citation: AssistantCitation | undefined,
): AssistantCitationOccurrence | undefined {
  if (!citation) return undefined;
  return (
    findAssistantCitationOccurrence(map.value, run.mdStart + run.openLen, citation) ?? undefined
  );
}

function resolveAssistantCitationOccurrence(
  doc: ProseMirrorNode,
  citeKey: string,
): AssistantCitationOccurrence | undefined {
  const [target] = findChildren(
    doc,
    (candidate) =>
      candidate.type.name === "composer-citation" && candidate.attrs.citeKey === citeKey,
  );
  if (!target) return undefined;
  const map = serializeEditorDoc(doc);
  const run = map.runs.find(
    (entry) =>
      entry.kind === "token" &&
      entry.nodeName === "composer-citation" &&
      entry.pmPos === target.pos,
  );
  if (!run) return undefined;
  return resolveCitationVoiceIdentityAtRun(
    map,
    run,
    target.node.attrs.citation as AssistantCitation,
  );
}

const RichComposerSkillsContext = createContext<ReadonlyArray<ServerProviderSkill>>([]);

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

function resolvedThemeFromDocument(): "light" | "dark" {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

const CHIP_NODE_SELECTION_CLASS_NAME =
  "relative inline-flex min-w-0 max-w-full select-none items-baseline data-[composer-chip-selected]:after:pointer-events-none data-[composer-chip-selected]:after:absolute data-[composer-chip-selected]:after:inset-0 data-[composer-chip-selected]:after:rounded-sm data-[composer-chip-selected]:after:bg-[Highlight] data-[composer-chip-selected]:after:opacity-30 data-[composer-chip-selected]:after:content-['']";

const ComposerMentionExtension = Node.create({
  name: "composer-mention",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      path: { default: "" },
      source: { default: "" },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-composer-mention]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { "data-composer-mention": "", ...HTMLAttributes }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerMentionNodeView);
  },
});

function ComposerMentionNodeView({ node }: NodeViewProps) {
  const gt = useGT();
  const actions = use(ComposerContextActionsContext);
  const path = (node.attrs.path as string) ?? "";
  const nativeDrag = useNativeFileDrag(actions.environmentId, () =>
    resolvePathLinkTarget(path, actions.cwd ?? ""),
  );
  const chip = (
    <ContextChip
      {...nativeDrag}
      kind={documentChipKindForFileName(path) ?? "mention"}
      dir="ltr"
      render={<button type="button" />}
      onClick={() => actions.openMention(path)}
      aria-label={gt`Preview ${{ path }}`}
      contentEditable={false}
      spellCheck={false}
      data-composer-mention-chip="true"
    >
      <FileTagChipContent
        path={path}
        environmentId={actions.environmentId}
        cwd={actions.cwd}
        label={fileDisplayName(path)}
        theme={resolvedThemeFromDocument()}
      />
    </ContextChip>
  );
  return (
    <NodeViewWrapper as="span" className={CHIP_NODE_SELECTION_CLASS_NAME}>
      <SharedTooltipTrigger
        render={chip}
        label={
          <>
            <WorkspaceEntryTooltip
              path={path}
              environmentId={actions.environmentId}
              cwd={actions.cwd}
            />
          </>
        }
        className="pointer-events-auto"
      />
    </NodeViewWrapper>
  );
}

const ComposerSkillExtension = Node.create({
  name: "composer-skill",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      skillName: { default: "" },
      skillLabel: { default: "" },
      skillDescription: { default: null },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-composer-skill]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { "data-composer-skill": "", ...HTMLAttributes }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerSkillNodeView);
  },
});

function ComposerModelNodeView({ node }: NodeViewProps) {
  const actions = use(ComposerContextActionsContext);
  return (
    <NodeViewWrapper as="span" className={CHIP_NODE_SELECTION_CLASS_NAME}>
      <ModelMentionChip
        environmentId={actions.environmentId}
        instanceId={String(node.attrs.instanceId)}
        model={String(node.attrs.model)}
        source={String(node.attrs.source)}
      />
    </NodeViewWrapper>
  );
}

/** `model:<instance>/<model>` from the `@` menu; `source` is the exact prompt text. */
const ComposerModelExtension = Node.create({
  name: "composer-model",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      instanceId: { default: "" },
      model: { default: "" },
      source: { default: "" },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-composer-model]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { "data-composer-model": "", ...HTMLAttributes }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerModelNodeView);
  },
});

/** Chip presentation for `$name`, or null when the provider does not offer it to users. */
function composerSkillMeta(
  skills: ReadonlyArray<ServerProviderSkill>,
  name: string,
): SkillMeta | null {
  const skill = skills.find(
    (candidate) => candidate.name === name && isProviderSkillUserInvocable(candidate),
  );
  if (!skill) return null;
  const shortDescription = skill.shortDescription?.trim();
  return {
    label: formatProviderSkillDisplayName(skill),
    description: shortDescription || skill.description?.trim() || null,
  };
}

function ComposerSkillNodeView({ node }: NodeViewProps) {
  const actions = use(ComposerContextActionsContext);
  const skills = use(RichComposerSkillsContext);
  const skillName = (node.attrs.skillName as string) ?? "";
  const skillDescription = (node.attrs.skillDescription as string | null) ?? null;
  const skill = skills.find(
    (candidate) => candidate.name === skillName && isProviderSkillUserInvocable(candidate),
  );
  // The node outlives a provider switch, so its stored label can be another provider's.
  const skillLabel = skill
    ? formatProviderSkillDisplayName(skill)
    : (node.attrs.skillLabel as string) || skillName;
  return (
    <NodeViewWrapper as="span" className={CHIP_NODE_SELECTION_CLASS_NAME}>
      <SkillChipPopover
        label={skillLabel}
        description={skill ? skillPopoverDescription(skill) : skillDescription}
        onViewInstructions={
          skill?.path && actions.environmentId ? () => actions.openMention(skill.path) : undefined
        }
      />
    </NodeViewWrapper>
  );
}

const ComposerCitationExtension = Node.create({
  name: "composer-citation",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      citation: { default: null },
      source: { default: "" },
      citeKey: { default: "" },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-composer-citation]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { "data-composer-citation": "", ...HTMLAttributes }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerCitationNodeView);
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            // Tiptap hands a mousedown on the source link to ProseMirror, which would select the
            // chip, so the next keystroke would replace the citation.
            mousedown: (_view, event) =>
              event.target instanceof Element &&
              event.target.closest("[data-composer-citation-chip] a[href]") !== null,
          },
        },
      }),
    ];
  },
});

function ComposerCitationNodeView({ node, editor, getPos }: NodeViewProps) {
  const commentContext = use(ComposerCitationCommentContext);
  const citation = node.attrs.citation as AssistantCitation;
  const citeKey = node.attrs.citeKey as string;
  const commentTarget =
    commentContext.openComment?.key === citeKey ? commentContext.openComment : null;
  const citationVoiceDraft = commentContext.citationVoiceDraft;
  const voiceIdentity = commentTarget?.voiceIdentity;
  const speechTarget: AssistantCitationSpeechTarget | undefined =
    voiceIdentity && citationVoiceDraft
      ? {
          ownerKey: JSON.stringify([
            "citation",
            citationVoiceDraft.ownerScope ?? commentContext.draftKey,
            voiceIdentity.baseHref,
            voiceIdentity.index,
          ]),
          label: citationVoiceDraft.label,
          persistentDraft: {
            readStoredText: () => {
              const storedPrompt = citationVoiceDraft.readPrompt();
              return storedPrompt === null
                ? null
                : readStoredAssistantCitationComment(storedPrompt, voiceIdentity);
            },
            commitStoredText: (text) => {
              const storedPrompt = citationVoiceDraft.readPrompt();
              if (storedPrompt === null) return;
              const nextPrompt = writeStoredAssistantCitationComment(
                storedPrompt,
                voiceIdentity,
                text,
              );
              if (nextPrompt === null) {
                if (text.trim().length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH) {
                  // Surface a finish error on the voice controller instead of silently dropping an over-limit comment.
                  throw new Error("Citation comment exceeds maximum length.");
                }
                return;
              }
              if (nextPrompt !== storedPrompt) {
                citationVoiceDraft.commitPrompt(nextPrompt);
              }
            },
            open: citationVoiceDraft.open,
          },
        }
      : undefined;

  const nodePos = () => {
    const pos = typeof getPos === "function" ? getPos() : null;
    return typeof pos === "number" ? pos : null;
  };

  const onSaveComment = (comment: string): boolean => {
    if (!editor.isEditable) return false;
    const pos = nodePos();
    if (pos === null) return false;
    const current = editor.state.doc.nodeAt(pos);
    if (!current || current.type.name !== "composer-citation") return false;
    const currentCitation = current.attrs.citation as AssistantCitation;
    const next = withAssistantCitationComment(currentCitation, comment);
    // An unchanged comment would still record an undo step that does nothing.
    if (next.comment === currentCitation.comment) return true;
    const tr = editor.state.tr.setNodeMarkup(pos, undefined, {
      ...current.attrs,
      citation: next,
      source: serializeAssistantCitation(next),
    });
    editor.view.dispatch(tr);
    return true;
  };

  const removeOnCancel = commentTarget?.removeOnCancel;
  const onRemove = () => {
    if (!removeOnCancel) return;
    const pos = nodePos();
    if (pos === null) return;
    const { doc } = editor.state;
    const current = doc.nodeAt(pos);
    if (!current) return;
    const end = pos + current.nodeSize;
    const from = removeOnCancel.before && doc.textBetween(pos - 1, pos) === " " ? pos - 1 : pos;
    const to = removeOnCancel.after && doc.textBetween(end, end + 1) === " " ? end + 1 : end;
    // A read-only composer (dictation) can still receive a new citation, so Cancel must undo it.
    const chain = editor.chain();
    (editor.isEditable ? chain.focus() : chain).deleteRange({ from, to }).run();
  };

  const sentRef = useRef(false);
  const onRestoreFocus = () => {
    const sent = sentRef.current;
    sentRef.current = false;
    if (!editor.isEditable) return;
    const pos = nodePos();
    const current = pos === null ? null : editor.state.doc.nodeAt(pos);
    if (pos === null || current?.type.name !== "composer-citation") {
      if (sent) editor.view.focus();
      return;
    }
    // Cite ends the text with a space after the chip; typing before it glues the words to the citation.
    // Mid-text, skipping the space would glue them to the next word instead.
    const end = pos + current.nodeSize;
    const { doc } = editor.state;
    const trailingSpace =
      doc.textBetween(end, end + 1) === " " && doc.resolve(end).end() === end + 1;
    const caret = trailingSpace ? end + 1 : end;
    // The send's controlled rewrite may still be pending; emitting this caret move would restore the old prompt.
    editor.chain().setMeta(SILENT_SELECTION_META, sent).focus(caret).run();
  };

  return (
    <NodeViewWrapper
      as="span"
      className={CHIP_NODE_SELECTION_CLASS_NAME}
      contentEditable={false}
      spellCheck={false}
      data-composer-citation-chip="true"
      onKeyDown={(event: ReactKeyboardEvent<HTMLElement>) => {
        if (
          !editor.isEditable ||
          event.key !== "Tab" ||
          event.shiftKey ||
          event.altKey ||
          event.metaKey ||
          event.ctrlKey ||
          !(event.target instanceof HTMLElement) ||
          event.target.dataset.citationCommentTrigger === undefined
        ) {
          return;
        }
        event.preventDefault();
        onRestoreFocus();
      }}
    >
      <AssistantCitationChip
        citation={citation}
        commentEditor={{
          open: commentTarget !== null,
          sourceAnchor: commentTarget?.sourceAnchor,
          speechTarget,
          onOpenChange: (open) => {
            if (open && !editor.isEditable) return;
            commentContext.onOpenChange(
              citeKey,
              open,
              open ? resolveAssistantCitationOccurrence(editor.state.doc, citeKey) : undefined,
            );
          },
          ...(removeOnCancel ? { onCancel: onRemove } : {}),
          onSave: onSaveComment,
          onDraftChange: (comment) => commentContext.onDraftChange(citeKey, comment),
          onSaveAndSend: (comment) => {
            if (!onSaveComment(comment)) return false;
            sentRef.current = commentContext.onSubmitAndSend();
            return true;
          },
          onRestoreFocus,
        }}
      />
    </NodeViewWrapper>
  );
}

const ComposerContextReferenceExtension = Node.create({
  name: "composer-context-reference",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      kind: { default: "" },
      contextId: { default: "" },
      label: { default: "" },
      source: { default: "" },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-composer-context-reference]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { "data-composer-context-reference": "", ...HTMLAttributes }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerContextReferenceNodeView);
  },
});

function ComposerContextReferenceNodeView({ node, editor, getPos }: NodeViewProps) {
  return (
    <NodeViewWrapper
      as="span"
      className={CHIP_NODE_SELECTION_CLASS_NAME}
      onKeyDown={(event: ReactKeyboardEvent<HTMLElement>) => {
        // Paste and drop still add chips while dictation makes the editor read-only; a focused chip removes itself.
        if (
          editor.isEditable ||
          (event.key !== "Backspace" && event.key !== "Delete") ||
          !(event.target instanceof globalThis.Node) ||
          !event.currentTarget.contains(event.target)
        ) {
          return;
        }
        const pos = typeof getPos === "function" ? getPos() : null;
        if (typeof pos !== "number") return;
        event.preventDefault();
        editor.commands.deleteRange({ from: pos, to: pos + node.nodeSize });
      }}
    >
      <ComposerContextReferenceChip
        kind={(node.attrs.kind as string) ?? ""}
        contextId={(node.attrs.contextId as string) ?? ""}
        label={(node.attrs.label as string) ?? ""}
      />
    </NodeViewWrapper>
  );
}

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

/** Pasted links and completion triggers stay literal in code, including inline code shown as its Markdown source. */
function isInCode(view: EditorView): boolean {
  if (isInCodeBlock(view)) return true;
  const {
    selection: { $from },
    schema,
  } = view.state;
  if (schema.marks.code?.isInSet($from.marks())) return true;
  const sourceType = schema.marks[MARKDOWN_SOURCE_MARK];
  if (!sourceType) return false;
  const regions: { from: number; to: number }[] = [];
  $from.parent.forEach((child, offset) => {
    if (!sourceType.isInSet(child.marks)) return;
    const last = regions.at(-1);
    if (last?.to === offset) last.to += child.nodeSize;
    else regions.push({ from: offset, to: offset + child.nodeSize });
  });
  const caret = $from.parentOffset;
  const region = regions.find(({ from, to }) => from <= caret && caret <= to);
  if (!region) return false;
  // Shown source keeps its delimiters as text, so parse it to see whether the caret sits in a code span.
  const units = inlineMarkdownUnitMarks(
    $from.parent.textBetween(region.from, region.to, undefined, "￼"),
  );
  const at = caret - region.from;
  return Boolean(units[at - 1]?.includes("code") || units[at]?.includes("code"));
}

const ChipSelectionPluginKey = new PluginKey<DecorationSet>("composer-chip-range-selection");

/** Highlights chips inside a text selection; their node views draw no native highlight. */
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

type TiptapEditor = NonNullable<ReturnType<typeof useEditor>>;

// Pausing native caret blink after 15s of rest keeps Chromium's compositor idle when nothing changes.
function installSteadyIdleCaret(editor: TiptapEditor) {
  if (typeof CSS === "undefined" || !CSS.supports?.("caret-animation", "manual")) return;
  const { view } = editor;
  const controller = new AbortController();
  const idleDelayMs = 15_000;
  let timer: number | undefined;
  let activeUntil = 0;

  const clearIdle = () => {
    window.clearTimeout(timer);
    timer = undefined;
    view.dom.removeAttribute("data-idle-caret");
  };

  const settle = () => {
    const remaining = activeUntil - performance.now();
    if (remaining > 0) {
      timer = window.setTimeout(settle, remaining);
      return;
    }
    timer = undefined;
    if (view.hasFocus() && !view.composing) {
      view.dom.setAttribute("data-idle-caret", "");
    }
  };

  const wake = () => {
    activeUntil = performance.now() + idleDelayMs;
    if (timer !== undefined) return;
    view.dom.removeAttribute("data-idle-caret");
    timer = window.setTimeout(settle, idleDelayMs);
  };

  const onSelectionUpdate = () => {
    if (view.hasFocus()) wake();
  };

  for (const eventType of [
    "focus",
    "keydown",
    "pointerdown",
    "beforeinput",
    "compositionstart",
    "compositionend",
  ]) {
    view.dom.addEventListener(eventType, wake, { signal: controller.signal });
  }
  view.dom.addEventListener("blur", clearIdle, { signal: controller.signal });
  editor.on("selectionUpdate", onSelectionUpdate);
  if (view.hasFocus()) wake();

  return () => {
    controller.abort();
    editor.off("selectionUpdate", onSelectionUpdate);
    clearIdle();
  };
}

const SILENT_SELECTION_META = "composerSilentSelection";

const questionAnswerKey = (draftKey: string) => `${draftKey}\u0000answer`;

function replaceSkillChips(
  editor: TiptapEditor,
  replacements: ReturnType<typeof skillChipReplacements>,
): void {
  const transaction = editor.state.tr.setMeta("addToHistory", false);
  for (const { from, to, node } of replacements) transaction.replaceWith(from, to, node);
  editor.view.dispatch(transaction);
}

type ComposerSelectionSnapshot = {
  readonly value: string;
  readonly cursor: number;
  readonly expandedCursor: number;
  readonly literalText: boolean;
};

export function ComposerPromptEditorTiptap(props: ComposerPromptEditorProps) {
  const restoreFocusRef = useRef(false);
  const literalText = props.literalText ?? false;
  const selectionRef = useRef<ComposerSelectionSnapshot | null>(null);
  // Changing text mode remounts the editor; switching drafts reuses it (see the controlled-value
  // effect). Its collapsed cursor cannot represent a caret inside unknown `$name` text, so retain
  // the exact Markdown offset here.
  return (
    <ComposerPromptEditorTiptapInner
      key={literalText ? "literal" : props.richTextEnabled ? "rich" : "plain"}
      {...props}
      restoreFocusRef={restoreFocusRef}
      selectionRef={selectionRef}
    />
  );
}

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

// Module scope keeps extension identity stable; Tiptap hooks read config through this.
function createComposerExtensions(richText: boolean) {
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
    ComposerUndoGroupingExtension,
    ComposerTextDirectionExtension,
    ComposerMentionExtension,
    ComposerSkillExtension,
    ComposerModelExtension,
    ComposerCitationExtension,
    ComposerContextReferenceExtension,
    ComposerChipSelectionExtension,
    ...(richText
      ? [
          ComposerMarkdownSourceExtension,
          ComposerItalicExtension,
          ComposerBoldExtension,
          ComposerStrikeExtension,
          ComposerCodeExtension,
          ComposerCodeBlockExtension.extend({
            addNodeView() {
              return ReactNodeViewRenderer(ComposerCodeBlockNodeView, {
                // Tiptap shields only the button; header clicks would move ProseMirror's selection.
                stopEvent: ({ event }) =>
                  event.target instanceof Element &&
                  event.target.closest(".chat-markdown-codeblock-header") !== null,
              });
            },
            // Tiptap's fence rule allows unserializable lists/quotes; use top-level Enter instead.
            addInputRules() {
              return [];
            },
          }),
          composerCodeBlockHighlight({
            resolveTheme: () =>
              resolveDiffThemeName(
                document.documentElement.classList.contains("dark") ? "dark" : "light",
              ),
          }),
          ...ComposerBlockExtensions.map((extension) =>
            extension.name === "blockquote"
              ? extension.extend({
                  addInputRules() {
                    return [blockquoteInputRule];
                  },
                })
              : extension.name === "horizontalRule"
                ? extension.extend({
                    addInputRules() {
                      return [horizontalRuleInputRule];
                    },
                  })
                : extension.name === "heading"
                  ? extension.extend({
                      addInputRules() {
                        return [headingInputRule];
                      },
                    })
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

const RICH_TEXT_EXTENSIONS = createComposerExtensions(true);
const PLAIN_TEXT_EXTENSIONS = createComposerExtensions(false);

function buildComposerEditorAttributes(input: {
  readonly className: string | undefined;
  readonly richText: boolean;
  readonly ariaLabel: string | undefined;
  readonly disabled: boolean;
  readonly workspaceUnavailable: boolean;
  readonly suggestionListId: string | undefined;
  readonly activeSuggestionId: string | undefined;
  readonly placeholder: string;
}): Record<string, string> {
  const attrs: Record<string, string> = {
    // Two relaxed lines are a fractional height; rounded up so the composer, and the banners
    // stacked above it, sit on whole pixels where icons and text render crisp and aligned.
    class: cn(
      "composer-tiptap -m-1 block max-h-52 min-h-[round(up,calc(2lh+--spacing(2)),1px)] overflow-y-auto p-1 whitespace-pre-wrap wrap-break-word bg-transparent leading-relaxed text-foreground focus:outline-none data-idle-caret:[caret-animation:manual]",
      input.className,
    ),
    "data-testid": "composer-editor",
    "data-composer-rich-text": input.richText ? "true" : "false",
    role: "textbox",
    "aria-multiline": "true",
    "aria-placeholder": input.placeholder,
  };
  if (input.ariaLabel) attrs["aria-label"] = input.ariaLabel;
  if (input.disabled) attrs["aria-readonly"] = "true";
  if (input.workspaceUnavailable) attrs["data-workspace-unavailable"] = "true";
  if (!input.disabled && input.suggestionListId) {
    attrs["aria-autocomplete"] = "list";
    attrs["aria-haspopup"] = "listbox";
    if (input.activeSuggestionId) {
      attrs["aria-controls"] = input.suggestionListId;
      attrs["aria-activedescendant"] = input.activeSuggestionId;
    }
  }
  return attrs;
}

function ComposerPromptEditorTiptapInner(
  props: ComposerPromptEditorProps & {
    restoreFocusRef: RefObject<boolean>;
    selectionRef: RefObject<ComposerSelectionSnapshot | null>;
  },
) {
  const {
    value,
    cursor,
    externalSyncNonce = 0,
    richTextEnabled,
    literalText = false,
    contextRecords,
    buildContextClipboardFragment,
    importContextFragment,
    skills,
    disabled,
    workspaceUnavailable = false,
    placeholder,
    ariaLabel,
    suggestionListId,
    activeSuggestionId,
    isPathQueryActive,
    containerClassName,
    className,
    placeholderClassName,
    placeholderSuffix,
    onChange,
    onVisibleSelectionChange,
    onCommandKeyDown,
    onPageScrollKeyDown,
    onPageScrollKeyUp,
    onPageScrollRelease,
    onCitationSubmitAndSend,
    onCitationDraftSave,
    citationVoiceDraft,
    onPaste,
    editorRef,
    restoreFocusRef,
    selectionRef,
  } = props;
  const richText = !literalText && (richTextEnabled ?? false);
  const expandEditorCursor = (text: string, position: number) =>
    literalText ? position : expandCollapsedComposerCursor(text, position);

  const latestValueRef = useRef(value);
  // The editor config is built once, so its handlers reach the current callbacks through here.
  const lastKeydownCodeRef = useRef("");
  const readCallbacks = useStableCallback(() => ({
    onChange,
    onVisibleSelectionChange,
    onCommandKeyDown,
    isPathQueryActive,
    importContextFragment,
  }));

  const { environmentId } = use(ComposerContextActionsContext);
  const modelKeys = useAtomValue(modelMentionKeysAtom(environmentId ?? ""));
  // Stable so a skills or models refresh does not rerun the controlled-value effect.
  const skillLabelFor = useStableCallback((name: string) => composerSkillMeta(skills, name));
  const isKnownModel = useStableCallback((instanceId: string, model: string) =>
    modelKeys.has(modelMentionKey(instanceId, model)),
  );

  const [initialSnapshot] = useState(() => {
    const initialCursor = clampCollapsedComposerCursor(value, cursor, literalText);
    const initialExpandedCursor = expandEditorCursor(value, initialCursor);
    return {
      value,
      cursor: initialCursor,
      expandedCursor: initialExpandedCursor,
      contextIds: literalText || value.length === 0 ? [] : collectInlineContextIds(value),
    };
  });
  const snapshotRef = useRef(initialSnapshot);
  const selectionRangeRef = useRef({
    start: initialSnapshot.expandedCursor,
    end: initialSnapshot.expandedCursor,
  });
  const pendingLocalValuesRef = useRef<Set<string>>(new Set());
  const appliedExternalSyncNonceRef = useRef(externalSyncNonce);
  const isApplyingControlledUpdateRef = useRef(false);
  const hasAppliedControlledSelectionRef = useRef(false);
  const lastHandledTransactionRef = useRef<Transaction | null>(null);
  const citationRequestRef = useRef<ComposerCitationCommentRequest | null>(null);
  const draftKey = props.answeringQuestion
    ? questionAnswerKey(props.draftKey ?? "")
    : (props.draftKey ?? "");
  const [openCitationRecord, setOpenCitationRecord] = useState<{
    readonly draftKey: string;
    readonly comment: OpenCitationComment;
  } | null>(null);
  const openCitation =
    openCitationRecord?.draftKey === draftKey ? openCitationRecord.comment : null;
  const citationDraftRef = useRef<{ key: string; comment: string } | null>(null);
  const [emptyOverride, setEmptyOverride] = useState<{
    readonly draftKey: string;
    readonly value: string;
    readonly isEmpty: boolean;
  } | null>(null);
  const placeholderRef = useRef<HTMLDivElement | null>(null);
  const isEmpty =
    emptyOverride !== null && emptyOverride.draftKey === draftKey && emptyOverride.value === value
      ? emptyOverride.isEmpty
      : value.length === 0;
  const hiddenThread = use(HiddenThreadContext);
  const appliedDraftKeyRef = useRef(draftKey);
  const draftSetAsideRef = useRef<{ key: string; state: EditorState } | null>(null);

  const citationCommentActions = {
    draftKey,
    citationVoiceDraft,
    openComment: openCitation,
    onOpenChange: (
      nodeKey: string,
      open: boolean,
      voiceIdentity?: AssistantCitationOccurrence | undefined,
    ) => {
      if (!open && citationDraftRef.current?.key === nodeKey) citationDraftRef.current = null;
      setOpenCitationRecord((current) => {
        const active = current?.draftKey === draftKey ? current.comment : null;
        if (open) {
          if (active?.key === nodeKey) return current;
          return { draftKey, comment: { key: nodeKey, voiceIdentity } };
        }
        return active?.key === nodeKey ? null : current;
      });
    },
    onDraftChange: (nodeKey: string, comment: string) => {
      citationDraftRef.current = { key: nodeKey, comment };
    },
    onSubmitAndSend: onCitationSubmitAndSend ?? (() => false),
  };

  const handleEditorChange = (updated: TiptapEditor, transaction: Transaction) => {
    const map = serializeEditorDoc(updated.state.doc);
    const contextIds = literalText ? [] : [...map.contextIds];
    const { from, to } = updated.state.selection;
    const fromFlat = pmToFlat(map, from);
    const toFlat = pmToFlat(map, to);
    const nextValue = map.value;
    const nextExpandedCursor = Math.max(
      0,
      Math.min(map.value.length, flatToMarkdown(map, fromFlat)),
    );
    const nextSelectionRange = {
      start: Math.min(nextExpandedCursor, flatToMarkdown(map, toFlat)),
      end: Math.max(nextExpandedCursor, flatToMarkdown(map, toFlat)),
    };
    const previousSelectionRange = selectionRangeRef.current;
    selectionRangeRef.current = nextSelectionRange;
    const nextIsEmpty = nextValue.length === 0;
    const currentDraftKey = appliedDraftKeyRef.current;
    const currentPropValue = latestValueRef.current;
    const placeholderElement = placeholderRef.current;
    if (placeholderElement !== null) {
      // Toggle the mounted placeholder directly on the DOM to avoid a synchronous React re-render on char 0.
      const shouldHide = !nextIsEmpty;
      if (placeholderElement.hidden !== shouldHide) {
        placeholderElement.hidden = shouldHide;
      }
    } else if (nextIsEmpty && currentPropValue.length > 0) {
      setEmptyOverride((current) => {
        if (
          current !== null &&
          current.draftKey === currentDraftKey &&
          current.value === currentPropValue &&
          current.isEmpty === nextIsEmpty
        ) {
          return current;
        }
        return { draftKey: currentDraftKey, value: currentPropValue, isEmpty: nextIsEmpty };
      });
    }
    const previousSnapshot = snapshotRef.current;
    const snapshotChanged = !(
      previousSnapshot.value === nextValue &&
      previousSnapshot.expandedCursor === nextExpandedCursor &&
      previousSnapshot.contextIds.length === contextIds.length &&
      previousSnapshot.contextIds.every((id, index) => id === contextIds[index])
    );
    if (isApplyingControlledUpdateRef.current || transaction.getMeta(SILENT_SELECTION_META)) return;
    if (!snapshotChanged) {
      if (didComposerSelectionChangeVisibly(previousSelectionRange, nextSelectionRange)) {
        readCallbacks().onVisibleSelectionChange?.();
      }
      return;
    }
    // Ignore selection-only updates while a controlled rewrite is pending to avoid overwriting the new
    // prompt.
    if (
      previousSnapshot.value === nextValue &&
      nextValue !== latestValueRef.current &&
      !pendingLocalValuesRef.current.has(nextValue)
    ) {
      return;
    }
    if (previousSnapshot.value !== nextValue) {
      pendingLocalValuesRef.current.add(nextValue);
    }
    // Tiptap fires both onUpdate and onSelectionUpdate for one edit; collapse after deduping.
    const nextCursor = collapseExpandedComposerCursor(nextValue, nextExpandedCursor, literalText);
    snapshotRef.current = {
      value: nextValue,
      cursor: nextCursor,
      expandedCursor: nextExpandedCursor,
      contextIds,
    };
    selectionRef.current = {
      value: nextValue,
      cursor: nextCursor,
      expandedCursor: nextExpandedCursor,
      literalText,
    };
    const suppressTrigger =
      literalText ||
      isInCode(updated.view) ||
      [updated.state.selection.$from.nodeBefore, updated.state.selection.$from.nodeAfter].some(
        (node) => node?.isInline && node.isAtom && !node.isText && node.type.name !== "hardBreak",
      );
    readCallbacks().onChange(
      nextValue,
      nextCursor,
      nextExpandedCursor,
      suppressTrigger,
      contextIds,
      previousSnapshot.value !== nextValue,
      isHistoryTransaction(transaction),
    );
  };

  const editorAttributes = buildComposerEditorAttributes({
    className,
    richText,
    ariaLabel,
    disabled,
    workspaceUnavailable,
    suggestionListId,
    activeSuggestionId,
    placeholder,
  });
  const readEditorAttributes = useStableCallback(
    (_state?: EditorState): Record<string, string> => editorAttributes,
  );

  const capturedPastes = useRef(new WeakMap<ClipboardEvent, PastedComposerClipboard>());

  /** `newLineAt` inserts on a fresh line created at that block boundary, in the same undo step. */
  const insertClipboardText = (
    view: EditorView,
    paste: PastedComposerClipboard,
    newLineAt?: number,
  ): boolean => {
    const { text: pastedText } = paste;
    if (!pastedText) return false;
    const onNewLine = newLineAt !== undefined;
    // Paste verbatim inside fences; markdown parsing would split blocks and create unsupported chips.
    if (!onNewLine && isInCodeBlock(view)) {
      const { from, to } = view.state.selection;
      view.dispatch(
        markAsClipboardEdit(
          view.state.tr.insertText(pastedText, from, to),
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
      !paste.context?.records.length &&
      !pastedText.includes("\n") &&
      collectComposerPromptInlineTokens(`${pastedText}\n`).length === 0
    ) {
      view.dispatch(
        markAsClipboardEdit(
          view.state.tr.insertText(pastedText, pasteFrom, pasteTo),
          "paste",
        ).scrollIntoView(),
      );
      return true;
    }
    let text = importPastedComposerText(paste, readCallbacks().importContextFragment);
    const tokens = literalText ? [] : collectComposerPromptInlineTokens(`${text}\n`);
    const isChip = (token: (typeof tokens)[number] | undefined) =>
      token?.type === "mention" ||
      (token?.type === "skill" && skillLabelFor(token.value) !== null) ||
      (token?.type === "model" && isKnownModel(token.instanceId, token.model));
    const lastToken = tokens.at(-1);
    if (isChip(lastToken) && lastToken?.end === text.length) {
      text += " ";
    }
    if (!onNewLine && isChip(tokens[0]) && tokens[0]?.start === 0) {
      const map = serializeEditorDoc(view.state.doc);
      const offset = flatToMarkdown(map, pmToFlat(map, view.state.selection.from));
      if (offset > 0 && !/\s/.test(map.value[offset - 1]!)) text = ` ${text}`;
    }
    const { $from } = view.state.selection;
    const lineBefore = onNewLine
      ? ""
      : $from.parent.textBetween(0, $from.parentOffset, undefined, "\uFFFC");
    const literalLength = literalText
      ? 0
      : pastedPathQueryLength(lineBefore, text, readCallbacks().isPathQueryActive?.());
    const editorInstance = (view.dom as TiptapEditorHTMLElement).editor;
    if (editorInstance) {
      const $paste = onNewLine ? view.state.doc.resolve(newLineAt) : view.state.selection.$from;
      const nested = ["listItem", "taskItem", "blockquote"].some((name) =>
        hasAncestor($paste, name),
      );
      insertMarkdownParagraphs(
        text,
        skillLabelFor,
        { styling: richText, blocks: !nested, literalText, literalLength, isKnownModel },
        (content) => {
          editorInstance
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
              const nodes = Array.isArray(content)
                ? content.map((json) => tr.doc.type.schema.nodeFromJSON(json))
                : [];
              if (nodes.length < 2 || !nodes.every((node) => node.isBlock)) {
                return commands.insertContent(content);
              }
              // Open paragraph edges join the caret's line and the text after it, as typed lines do.
              const open = (node: ProseMirrorNode) => (node.type.name === "paragraph" ? 1 : 0);
              tr.replaceSelection(
                new Slice(Fragment.from(nodes), open(nodes[0]!), open(nodes.at(-1)!)),
              );
              return true;
            })
            .command(({ tr }) => {
              // Move after a pasted rule so the next keystroke cannot replace it; add a trailing line
              // if needed.
              const { selection } = tr;
              if (!(selection instanceof NodeSelection) || !selection.node.isBlock) {
                return true;
              }
              if (!tr.doc.resolve(selection.to).nodeAfter?.isTextblock) {
                tr.insert(selection.to, tr.doc.type.schema.nodes.paragraph!.create());
              }
              tr.setSelection(TextSelection.create(tr.doc, selection.to + 1));
              return true;
            })
            .run();
        },
      );
      scrollTiptapCaretIntoView(editorInstance);
    }
    return true;
  };

  const editor = useEditor(
    {
      extensions: richText ? RICH_TEXT_EXTENSIONS : PLAIN_TEXT_EXTENSIONS,
      editable: !disabled,
      // The composer parses pasted and dropped text itself; paste rules would restyle literal `*`.
      enablePasteRules: false,
      editorProps: {
        attributes: readEditorAttributes,
        handleDOMEvents: {
          // Composer commands keep precedence; otherwise true skips the editor's keymaps without
          // preventDefault, so a bound app command still runs.
          keydown: (_view, event) => {
            if (
              !event.ctrlKey &&
              !event.metaKey &&
              !event.altKey &&
              (event.key.length === 1 || event.key === "Backspace" || event.key === "Delete")
            ) {
              noteComposerKeystroke();
            }
            lastKeydownCodeRef.current = event.code;
            if (!isRichTextFormattingShortcut(event)) return false;
            if (readCallbacks().onCommandKeyDown?.(event.key, event)) {
              event.preventDefault();
              event.stopPropagation();
              return true;
            }
            return hasCommandForKeyDown(event);
          },
          beforeinput: () => {
            noteComposerKeystroke();
            return false;
          },
        },
        handleKeyDown: (view, event) => {
          // Select all directly in ProseMirror so Ctrl+A / Cmd+A always selects the full prompt
          // even before native Electron Edit menus initialize or under synthetic key dispatch.
          if (
            !event.altKey &&
            !event.shiftKey &&
            !event.isComposing &&
            event.key.toLowerCase() === "a" &&
            (isMacPlatform(navigator.platform)
              ? event.metaKey && !event.ctrlKey
              : event.ctrlKey && !event.metaKey) &&
            !(
              event.target instanceof HTMLInputElement ||
              event.target instanceof HTMLTextAreaElement
            ) &&
            !hasCommandForKeyDown(event)
          ) {
            event.preventDefault();
            event.stopPropagation();
            view.dispatch(view.state.tr.setSelection(new AllSelection(view.state.doc)));
            return true;
          }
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
            if (
              isThreadNavigationShortcut(event, appAtomRegistry.get(primaryServerKeybindingsAtom), {
                context: { editableFocus: true },
              })
            ) {
              return false;
            }
            const selection = window.getSelection();
            if (
              selection?.anchorNode &&
              view.dom.contains(selection.anchorNode) &&
              typeof selection.modify === "function"
            ) {
              event.preventDefault();
              event.stopPropagation();
              // In a right-to-left line the start is on the right.
              const backArrow =
                event.key === "ArrowLeft" || event.key === "ArrowRight"
                  ? caretLineDirection(view.state) === "rtl"
                    ? "ArrowRight"
                    : "ArrowLeft"
                  : "ArrowLeft";
              const backward =
                event.key === "Home" || event.key === "ArrowUp" || event.key === backArrow;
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
                // A marker has two caret stops at one document position. Keep
                // the outer stop when native navigation reaches a boundary.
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
            const horizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
            const backArrow = horizontal
              ? caretLineDirection(view.state) === "rtl"
                ? "ArrowRight"
                : "ArrowLeft"
              : "ArrowLeft";
            const direction = event.key === "ArrowUp" || event.key === backArrow ? -1 : 1;
            // At document edges, Up/Down may cross markers without changing position; record the stop to
            // preserve the caret.
            const atDocumentEdge =
              $from.pos ===
              (direction === -1
                ? TextSelection.atStart(view.state.doc).from
                : TextSelection.atEnd(view.state.doc).to);
            // Visit the styled edge's other stop before a chip so the plain stop stays reachable.
            const step =
              horizontal || atDocumentEdge
                ? stepCaretAcrossStyledEdge(view.state, direction)
                : null;
            if (step) {
              event.preventDefault();
              event.stopPropagation();
              view.dispatch(step);
              return true;
            }
            const adjacent = direction === -1 ? $from.nodeBefore : $from.nodeAfter;
            if (horizontal && adjacent?.type.name.startsWith("composer-")) {
              event.preventDefault();
              event.stopPropagation();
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
            const { $from } = view.state.selection;
            const $citationEnd =
              $from.pos === $from.end() && $from.nodeBefore?.text === " "
                ? view.state.doc.resolve($from.pos - 1)
                : $from;
            const citation = $citationEnd.nodeBefore;
            if (citation?.type.name === "composer-citation") {
              const chip = view.nodeDOM($citationEnd.pos - citation.nodeSize);
              const commentButton =
                chip instanceof HTMLElement
                  ? chip.querySelector<HTMLElement>("[data-citation-comment-trigger]")
                  : null;
              if (commentButton) {
                event.preventDefault();
                event.stopPropagation();
                commentButton.focus();
                return true;
              }
            }
          }
          if (event.key === "Enter" && (event.isComposing || event.keyCode === 229)) {
            event.stopPropagation();
            return true;
          }
          if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
            event.preventDefault();
            return true;
          }
          if (
            event.key === "Tab" &&
            !event.metaKey &&
            !event.ctrlKey &&
            selectionInOneCodeBlock(view.state)
          ) {
            event.preventDefault();
            event.stopPropagation();
            return indentCodeBlock(view.state, event.shiftKey ? "out" : "in", (tr) =>
              view.dispatch(tr),
            );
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
              event.stopPropagation();
              const dispatch = (tr: typeof view.state.tr) => view.dispatch(tr.scrollIntoView());
              return (
                exitCodeBlockOnClosingFence(view.state, dispatch) ||
                exitCodeBlockOnTrailingBlankLines(view) ||
                indentedNewlineInCodeBlock(view.state, dispatch) ||
                newlineInCode(view.state, dispatch)
              );
            }
            if (convertCodeFenceOnEnter(view.state, (tr) => view.dispatch(tr))) {
              event.preventDefault();
              event.stopPropagation();
              return true;
            }
          }
          const handler = readCallbacks().onCommandKeyDown;
          if (event.key === "Enter") {
            // On Android and iOS ProseMirror replays Enter as a made-up event whose `code` is
            // always "Enter". Restore the real keydown's code: empty for a software keyboard.
            // A thread pop-out's keys are `KeyboardEvent`s of its own window.
            const editorWindow = view.dom.ownerDocument.defaultView ?? window;
            if (!(event instanceof editorWindow.KeyboardEvent)) {
              Object.assign(event, { code: lastKeydownCodeRef.current });
            }
            const instance = (view.dom as TiptapEditorHTMLElement).editor;
            const isTaskItem = richText && (instance?.isActive("taskItem") ?? false);
            const isListItem = richText && (instance?.isActive("listItem") ?? false);
            const handled = handler?.("Enter", event, isTaskItem || isListItem) ?? false;
            if (handled) {
              event.preventDefault();
              event.stopPropagation();
              return true;
            }
            event.preventDefault();
            if (
              (isTaskItem || isListItem) &&
              instance &&
              splitOrLiftListItem(instance, collapseShownMarkdownSource)
            ) {
              return true;
            }
            if (
              richText &&
              instance &&
              hasAncestor(view.state.selection.$from, "blockquote") &&
              view.state.selection.$from.parent.content.size === 0 &&
              instance.commands.lift("blockquote")
            ) {
              return true;
            }
            // Parse shown Markdown first, or the split leaves each half with one delimiter.
            if (instance) {
              return instance
                .chain()
                .command(collapseShownMarkdownSource)
                .command(({ state, dispatch }) => splitBlockKeepMarks(state, dispatch))
                .scrollIntoView()
                .run();
            }
            return splitBlockKeepMarks(view.state, (tr) => {
              view.dispatch(tr.scrollIntoView());
            });
          }
          if (!handler) return false;
          const handled = handler(event.key, event);
          if (handled) {
            event.preventDefault();
            event.stopPropagation();
          }
          return handled;
        },
        handleTextInput: (view, from, to, text) => {
          if (!richText || view.composing || text.length !== 1) return false;
          const closer = SURROUND_CLOSE[text];
          const { selection } = view.state;
          // Compose preedit updates replace a range even without a user selection.
          if (
            !closer ||
            !(selection instanceof TextSelection) ||
            selection.empty ||
            selection.from !== from ||
            selection.to !== to
          ) {
            return false;
          }
          // Do not wrap chips, atoms, or styled text; default replacement preserves marks.
          // Shown Markdown source is plain text, so typed delimiters wrap it.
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
          if (!selectionInOneCodeBlock(view.state)) {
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
          const clipboardData = event.clipboardData;
          if (!clipboardData) return false;
          const captured = capturedPastes.current.get(event);
          capturedPastes.current.delete(event);
          const paste =
            captured ?? readPastedComposerClipboard(clipboardData, literalText || isInCode(view));
          if (!captured && clipboardData.files.length > 0 && !paste.context?.records.length)
            return false;
          if (!insertClipboardText(view, paste)) return false;
          event.preventDefault();
          return true;
        },
        handleDrop: (view, event, _slice, moved) => {
          const data = event.dataTransfer;
          // Files and drags that start inside the editor keep ProseMirror's own drop.
          if (moved || view.dragging || !data || data.files.length > 0) return false;
          const target = view.posAtCoords({ left: event.clientX, top: event.clientY });
          if (!target || !readPastedPlainText(data)) return false;
          let pos = target.pos;
          const $target = view.state.doc.resolve(pos);
          if (!$target.parent.inlineContent) {
            // Between blocks, fill an adjacent empty paragraph (the padding of an empty composer) or start
            // a new line at the drop point; a nearby selection would replace or join a block.
            const isEmptyParagraph = (node: typeof $target.nodeAfter) =>
              node?.type.name === "paragraph" && node.content.size === 0;
            if (isEmptyParagraph($target.nodeAfter)) pos += 1;
            else if (isEmptyParagraph($target.nodeBefore)) pos -= 1;
            else {
              const index = $target.index();
              const paragraph = view.state.schema.nodes.paragraph!;
              // Between list items a paragraph does not fit; ProseMirror's drop adds an item there.
              if (!$target.parent.canReplaceWith(index, index, paragraph)) return false;
              view.focus();
              return insertClipboardText(view, readPastedComposerClipboard(data, literalText), pos);
            }
          }
          view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
          // Handling the drop skips ProseMirror's own focus call.
          view.focus();
          return insertClipboardText(
            view,
            readPastedComposerClipboard(data, literalText || isInCode(view)),
          );
        },
      },
      onUpdate: ({ editor: updated, transaction }) => {
        // Undo can restore a chip for a skill or model the environment no longer offers.
        if (!literalText && isHistoryTransaction(transaction)) {
          const stale = skillChipReplacements(
            updated.state.doc,
            skillLabelFor,
            isKnownModel,
          ).filter(({ node }) => node.isText);
          if (stale.length > 0) {
            replaceSkillChips(updated, stale);
            return;
          }
        }
        lastHandledTransactionRef.current = transaction;
        handleEditorChange(updated, transaction);
      },
      onSelectionUpdate: ({ editor: updated, transaction }) => {
        if (lastHandledTransactionRef.current === transaction) return;
        lastHandledTransactionRef.current = transaction;
        handleEditorChange(updated, transaction);
      },
    },
    [],
  );

  const onClipboardPasteCapture = (event: React.ClipboardEvent<HTMLElement>) => {
    onPaste(event, (plainTextOnly) => {
      const paste = readPastedComposerClipboard(
        event.clipboardData,
        plainTextOnly || literalText || (editor !== null && isInCode(editor.view)),
      );
      capturedPastes.current.set(event.nativeEvent, paste);
      return paste;
    });
  };
  const onClipboardPasteCaptureStable = useStableCallback(onClipboardPasteCapture);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pauses native caret blinking after 15s idle in the focused editor DOM
  useEffect(() => {
    if (editor) return installSteadyIdleCaret(editor);
  }, [editor]);

  const resumeEditingFocusRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- preserves native selection focus across temporarily making the editor read-only for dictation
  useEffect(() => {
    if (!editor) return;
    if (disabled && editor.isEditable) resumeEditingFocusRef.current = editor.view.hasFocus();
    editor.setEditable(!disabled);
    if (!resumeEditingFocusRef.current) return;

    const editorDom = editor.view.dom;
    const ownerDocument = editorDom.ownerDocument;
    if (disabled) {
      const cancelFocusRestore = (event: FocusEvent) => {
        if (!event.composedPath().includes(editorDom)) {
          resumeEditingFocusRef.current = false;
        }
      };
      ownerDocument.addEventListener("focusin", cancelFocusRestore, true);
      return () => ownerDocument.removeEventListener("focusin", cancelFocusRestore, true);
    }

    resumeEditingFocusRef.current = false;
    if (
      ownerDocument.activeElement === ownerDocument.body ||
      ownerDocument.activeElement === editorDom
    ) {
      editor.view.focus();
    }
  }, [disabled, editor]);

  const lastAppliedEditorAttributesRef = useRef<Record<string, string> | null>(
    editor?.isInitialized ? editorAttributes : null,
  );
  // Push attributes before layout measurements; Tiptap updates them later in a passive effect.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes DOM attributes into the ProseMirror view before layout measurements read them
  useLayoutEffect(() => {
    if (!editor?.isInitialized) return;
    const nextAttributes = editorAttributes;
    const prev = lastAppliedEditorAttributesRef.current;
    if (prev !== null) {
      const prevKeys = Object.keys(prev);
      const nextKeys = Object.keys(nextAttributes);
      if (
        prevKeys.length === nextKeys.length &&
        nextKeys.every((key) => prev[key] === nextAttributes[key])
      ) {
        return;
      }
      if (prev.class === nextAttributes.class) {
        // Patch non-class attributes directly on view.dom so thread switches (aria-label/placeholder)
        // skip ProseMirror's heavy view.setProps -> updateStateInner pass.
        const dom = editor.view.dom;
        for (const key of prevKeys) {
          if (key !== "class" && !(key in nextAttributes)) {
            dom.removeAttribute(key);
          }
        }
        for (const key of nextKeys) {
          if (key !== "class" && prev[key] !== nextAttributes[key]) {
            const attrValue = nextAttributes[key];
            if (attrValue !== undefined) dom.setAttribute(key, attrValue);
          }
        }
        lastAppliedEditorAttributesRef.current = nextAttributes;
        return;
      }
    }
    lastAppliedEditorAttributesRef.current = nextAttributes;
    editor.view.setProps({ attributes: readEditorAttributes });
  }, [editor, editorAttributes, readEditorAttributes]);

  const readSnapshot = () => {
    const snapshot = snapshotRef.current;
    if (!editor) return snapshot;
    const map = serializeEditorDoc(editor.state.doc);
    const { from, to } = editor.state.selection;
    const fromFlat = pmToFlat(map, from);
    const expandedCursor = Math.max(0, Math.min(map.value.length, flatToMarkdown(map, fromFlat)));
    const next: typeof snapshot = {
      value: map.value,
      cursor: collapseExpandedComposerCursor(map.value, expandedCursor, literalText),
      expandedCursor,
      contextIds: literalText ? [] : [...map.contextIds],
    };
    const toFlat = pmToFlat(map, to);
    selectionRangeRef.current = {
      start: Math.min(next.expandedCursor, flatToMarkdown(map, toFlat)),
      end: Math.max(next.expandedCursor, flatToMarkdown(map, toFlat)),
    };
    snapshotRef.current = next;
    return next;
  };

  // Save citation drafts before controlled rewrites unmount their node views.
  const saveCitationDraft = useEffectEvent(
    (current: TiptapEditor, replaced: string, key: string, keepsState = false) => {
      const draft = citationDraftRef.current;
      citationDraftRef.current = null;
      if (!draft || !onCitationDraftSave) return;
      const [target] = findChildren(
        current.state.doc,
        (node) => node.type.name === "composer-citation" && node.attrs.citeKey === draft.key,
      );
      if (!target) return;
      const { node, pos } = target;
      const citation = node.attrs.citation as AssistantCitation;
      const dismissal = resolveAssistantCitationCommentDismissal({
        reason: "none",
        draft: draft.comment,
        savedComment: citation.comment,
      });
      if (dismissal.kind !== "commit") return;
      const next = withAssistantCitationComment(citation, dismissal.comment);
      const tr = current.state.tr
        .setNodeMarkup(pos, undefined, {
          ...node.attrs,
          citation: next,
          source: serializeAssistantCitation(next),
        })
        .setMeta("addToHistory", false);
      // Only a state set aside for later needs the comment applied. Otherwise the document is
      // replaced next, and dispatching would run the update handlers against the outgoing one.
      if (keepsState) current.view.dispatch(tr);
      onCitationDraftSave(replaced, serializeEditorDoc(tr.doc).value, key);
    },
  );

  // The one place the controlled value reaches the editor. Imperative handlers compare against
  // the committed value, so it is recorded here even before the editor exists.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes the controlled value and cursor into the Tiptap document before paint
  useLayoutEffect(() => {
    const previousPropValue = latestValueRef.current;
    latestValueRef.current = value;
    if (!editor) return;
    const externalSyncForced = appliedExternalSyncNonceRef.current !== externalSyncNonce;
    appliedExternalSyncNonceRef.current = externalSyncNonce;
    if (externalSyncForced) {
      pendingLocalValuesRef.current.clear();
    }
    // Switching threads swaps the draft in this same editor, which is far cheaper than rebuilding
    // it. A fresh state keeps undo from reaching back into the previous thread's draft.
    const previousDraftKey = appliedDraftKeyRef.current;
    const draftChanged = previousDraftKey !== draftKey;
    appliedDraftKeyRef.current = draftKey;
    if (draftChanged) {
      pendingLocalValuesRef.current.clear();
    }
    const initialSelection = !hasAppliedControlledSelectionRef.current || draftChanged;
    hasAppliedControlledSelectionRef.current = true;
    const previousSnapshot = snapshotRef.current;
    if (
      !initialSelection &&
      !externalSyncForced &&
      previousSnapshot.value === value &&
      previousSnapshot.cursor === cursor
    ) {
      pendingLocalValuesRef.current.clear();
      return;
    }
    const savedSelection = selectionRef.current;
    const echoedSelection =
      savedSelection !== null &&
      savedSelection.value === value &&
      savedSelection.cursor === cursor &&
      savedSelection.literalText === literalText
        ? savedSelection
        : null;
    const normalizedCursor = echoedSelection
      ? echoedSelection.cursor
      : clampCollapsedComposerCursor(value, cursor, literalText);
    // Preserve an active live selection (e.g. Ctrl+A) when a lagging deferred prompt sync commits
    // the same text with an older caret offset.
    if (
      !initialSelection &&
      !draftChanged &&
      !externalSyncForced &&
      previousSnapshot.value === value &&
      value !== previousPropValue &&
      pendingLocalValuesRef.current.has(value)
    ) {
      pendingLocalValuesRef.current.clear();
      return;
    }
    // Do not overwrite newer local typing when the controlled value prop lags during deferred sync.
    if (
      !initialSelection &&
      !draftChanged &&
      !externalSyncForced &&
      previousSnapshot.value !== value &&
      pendingLocalValuesRef.current.size > 0 &&
      (value === previousPropValue || pendingLocalValuesRef.current.has(value))
    ) {
      return;
    }
    pendingLocalValuesRef.current.clear();
    const normalizedExpandedCursor =
      initialSelection && echoedSelection !== null
        ? Math.max(0, Math.min(value.length, echoedSelection.expandedCursor))
        : expandEditorCursor(value, normalizedCursor);
    snapshotRef.current = {
      value,
      cursor,
      expandedCursor: normalizedExpandedCursor,
      contextIds: value.length === 0 ? [] : collectInlineContextIds(value),
    };
    selectionRef.current = {
      value,
      cursor: normalizedCursor,
      expandedCursor: normalizedExpandedCursor,
      literalText,
    };
    selectionRangeRef.current = {
      start: normalizedExpandedCursor,
      end: normalizedExpandedCursor,
    };
    if (placeholderRef.current !== null) {
      const shouldHide = value.length > 0;
      if (placeholderRef.current.hidden !== shouldHide) {
        placeholderRef.current.hidden = shouldHide;
      }
    }
    if (previousSnapshot.value !== value) {
      setEmptyOverride((current) => (current === null ? current : null));
    }
    const rootElement = editor.view.dom;
    const isFocused = Boolean(rootElement && document.activeElement === rootElement);
    if (!initialSelection && previousSnapshot.value === value && !isFocused) return;

    // Initial mount of an empty draft already starts with a single empty paragraph and caret at 1.
    if (
      !draftChanged &&
      initialSelection &&
      previousSnapshot.value === "" &&
      value === "" &&
      citationRequestRef.current === null &&
      editor.state.selection.empty &&
      editor.state.selection.from === 1 &&
      editor.state.doc.childCount === 1 &&
      editor.state.doc.firstChild?.type.name === "paragraph" &&
      editor.state.doc.firstChild.content.size === 0
    ) {
      return;
    }

    // Switching between two clean empty drafts reuses the existing empty EditorState directly.
    if (
      draftChanged &&
      previousSnapshot.value === "" &&
      value === "" &&
      draftKey !== questionAnswerKey(previousDraftKey) &&
      draftSetAsideRef.current === null &&
      citationDraftRef.current === null &&
      citationRequestRef.current === null &&
      undoDepth(editor.state) === 0 &&
      redoDepth(editor.state) === 0 &&
      (editor.state.storedMarks?.length ?? 0) === 0 &&
      editor.state.selection.empty &&
      editor.state.doc.childCount === 1 &&
      editor.state.doc.firstChild?.type.name === "paragraph" &&
      editor.state.doc.firstChild.content.size === 0
    ) {
      if (isFocused) {
        const domSelection = document.getSelection();
        const hasValidCaret = Boolean(
          domSelection &&
          domSelection.isCollapsed &&
          domSelection.anchorNode !== null &&
          rootElement.contains(domSelection.anchorNode),
        );
        if (!hasValidCaret) {
          editor.view.focus();
        }
      }
      return;
    }

    isApplyingControlledUpdateRef.current = true;
    const pendingCitation =
      !draftChanged && citationRequestRef.current?.value === value
        ? citationRequestRef.current
        : null;
    let builtEmptyDraftState = false;
    if (draftChanged) {
      // A question answer borrows the editor, so the draft's state, with its undo history, returns
      // after it.
      const setAside = draftSetAsideRef.current;
      draftSetAsideRef.current = null;
      if (draftKey === questionAnswerKey(previousDraftKey)) {
        saveCitationDraft(editor, previousSnapshot.value, previousDraftKey, true);
        draftSetAsideRef.current = { key: previousDraftKey, state: editor.state };
      }
      citationRequestRef.current = null;
      saveCitationDraft(editor, previousSnapshot.value, previousDraftKey);
      const restoresDraft =
        setAside?.key === draftKey && serializeEditorDoc(setAside.state.doc).value === value;
      builtEmptyDraftState = !restoresDraft && value === "";
      editor.view.updateState(
        restoresDraft
          ? setAside.state.reconfigure({ plugins: editor.state.plugins })
          : EditorState.create({
              doc: builtEmptyDraftState
                ? (editor.schema.topNodeType.createAndFill() ??
                  editor.schema.nodeFromJSON(
                    buildDocJson(value, skillLabelFor, {
                      styling: richText,
                      literalText,
                      isKnownModel,
                    }),
                  ))
                : editor.schema.nodeFromJSON(
                    buildDocJson(value, skillLabelFor, {
                      styling: richText,
                      literalText,
                      isKnownModel,
                    }),
                  ),
              plugins: editor.state.plugins,
            }),
      );
      if (restoresDraft) {
        // Answer edits were the last ones grouped, so the draft's next edit must start its own step.
        editor.view.dispatch(closeHistory(editor.state.tr));
        const replacements = skillChipReplacements(editor.state.doc, skillLabelFor, isKnownModel);
        if (replacements.length > 0) replaceSkillChips(editor, replacements);
      }
    } else if (initialSelection && value.length > 0) {
      // Hydrate initial drafts here instead of passing content to useEditor, which would rebuild doc JSON on every render.
      editor.view.updateState(
        EditorState.create({
          doc: editor.schema.nodeFromJSON(
            buildDocJson(value, skillLabelFor, {
              styling: richText,
              literalText,
              isKnownModel,
            }),
          ),
          plugins: editor.state.plugins,
        }),
      );
    } else if (previousSnapshot.value !== value) {
      saveCitationDraft(editor, previousSnapshot.value, draftKey);
      if (externalSyncForced && value === "") {
        // Explicit clears (such as sending a prompt) reset to a clean empty EditorState so
        // undoDepth is 0 and a subsequent Ctrl+N hits the zero-cost empty-draft reuse path.
        builtEmptyDraftState = true;
        editor.view.updateState(
          EditorState.create({
            doc:
              editor.schema.topNodeType.createAndFill() ??
              editor.schema.nodeFromJSON(
                buildDocJson(value, skillLabelFor, {
                  styling: richText,
                  literalText,
                  isKnownModel,
                }),
              ),
            plugins: editor.state.plugins,
          }),
        );
      } else {
        editor.commands.setContent(
          buildDocJson(value, skillLabelFor, { styling: richText, literalText, isKnownModel }),
          {
            emitUpdate: false,
          },
        );
      }
    }
    if (!builtEmptyDraftState) {
      selectMarkdownOffset(editor, value, normalizedExpandedCursor);
    }
    if (isFocused) {
      if (builtEmptyDraftState) {
        editor.view.focus();
      } else if (value.length > 0) {
        scrollTiptapCaretIntoView(editor);
      }
    }
    // A redraw later in this commit drops the editor's scroll offset, so reveal on the next frame.
    else if (initialSelection && value.length > 0) {
      window.requestAnimationFrame(() => {
        if (!editor.isDestroyed) revealCaretInEditor(editor);
      });
    }
    if (pendingCitation) {
      citationRequestRef.current = null;
      const map = serializeEditorDoc(editor.state.doc);
      const target = map.runs.find(
        (run) =>
          run.kind === "token" &&
          run.nodeName === "composer-citation" &&
          run.mdStart === pendingCitation.citationStart,
      );
      if (target) {
        const node = editor.state.doc.nodeAt(target.pmPos);
        const citeKey = (node?.attrs as { citeKey?: string } | undefined)?.citeKey;
        const citation = (node?.attrs as { citation?: AssistantCitation } | undefined)?.citation;
        if (citeKey) {
          setOpenCitationRecord({
            draftKey,
            comment: {
              key: citeKey,
              sourceAnchor: pendingCitation.sourceAnchor,
              removeOnCancel: pendingCitation.insertedSpaces,
              voiceIdentity: resolveCitationVoiceIdentityAtRun(map, target, citation),
            },
          });
        }
      }
    }
    isApplyingControlledUpdateRef.current = false;
  }, [
    cursor,
    draftKey,
    editor,
    expandEditorCursor,
    externalSyncNonce,
    literalText,
    richText,
    selectionRef,
    skillLabelFor,
    isKnownModel,
    value,
  ]);

  // KeepAlive threads stay mounted out of sight; save and close any open citation comment before
  // another thread takes the viewport so its portal popover does not float over the active thread.
  const closeCitationForHiddenThread = useEffectEvent((current: TiptapEditor) => {
    // An over-limit comment cannot be saved, so it stays open rather than lose the user's text.
    const draft = citationDraftRef.current;
    if (draft && draft.comment.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH) return;
    saveCitationDraft(current, snapshotRef.current.value, appliedDraftKeyRef.current, true);
    setOpenCitationRecord(null);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves and closes an open citation comment when its thread moves to the background
  useLayoutEffect(() => {
    if (hiddenThread && editor && !editor.isDestroyed) closeCitationForHiddenThread(editor);
  }, [editor, hiddenThread]);

  // Moving between a new-thread draft and a thread remounts the composer, so an open comment is
  // saved into the draft it leaves before this editor goes.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves an open citation comment into the outgoing draft when the editor unmounts
  useLayoutEffect(
    () => () => {
      if (editor && !editor.isDestroyed) {
        saveCitationDraft(editor, snapshotRef.current.value, appliedDraftKeyRef.current);
      }
    },
    [editor],
  );

  // Reconcile loaded or switched provider skills and models without rebuilding citation node views.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- replaces skill and model chip nodes in the Tiptap document when the provider skill or model list loads or changes
  useEffect(() => {
    if (!editor || literalText) return;
    const replacements = skillChipReplacements(
      editor.state.doc,
      (name) => composerSkillMeta(skills, name),
      (instanceId, model) => modelKeys.has(modelMentionKey(instanceId, model)),
    );
    if (replacements.length > 0) replaceSkillChips(editor, replacements);
  }, [editor, literalText, modelKeys, skills]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the mounted editor's visible text anchored while its DOM width changes
  useLayoutEffect(() => {
    if (editor) return preserveReadingPosition(editor.view.dom);
  }, [editor]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores ProseMirror focus and caret scroll when the keyed editor remounts, capturing focus on teardown
  useLayoutEffect(() => {
    if (!editor) return;
    if (restoreFocusRef.current) {
      restoreFocusRef.current = false;
      editor.view.focus();
      scrollTiptapCaretIntoView(editor);
    }
    return () => {
      // Capture focus before the keyed editor's DOM is removed.
      restoreFocusRef.current = editor.view.hasFocus();
    };
  }, [editor, restoreFocusRef]);

  const focusAt = (nextCursor: number, exactExpandedCursor?: number) => {
    if (!editor) return;
    const alreadyFocusedAtCleanEmptyCaret =
      editor.view.hasFocus() &&
      snapshotRef.current.value.length === 0 &&
      latestValueRef.current.length === 0 &&
      editor.state.selection.empty &&
      editor.state.selection.from === 1 &&
      (() => {
        const domSelection = document.getSelection();
        return Boolean(
          domSelection &&
          domSelection.isCollapsed &&
          domSelection.anchorNode !== null &&
          editor.view.dom.contains(domSelection.anchorNode),
        );
      })();
    if (!alreadyFocusedAtCleanEmptyCaret) {
      // view.focus() writes selection immediately; bare DOM focus waits 20ms and can misplace fast dictation.
      editor.view.focus();
    }
    if (
      snapshotRef.current.value !== latestValueRef.current &&
      !pendingLocalValuesRef.current.has(snapshotRef.current.value)
    ) {
      return;
    }
    const boundedCursor = clampCollapsedComposerCursor(
      snapshotRef.current.value,
      nextCursor,
      literalText,
    );
    const expandedCursor =
      exactExpandedCursor ?? expandEditorCursor(snapshotRef.current.value, boundedCursor);
    if (
      snapshotRef.current.value.length > 0 ||
      !editor.state.selection.empty ||
      editor.state.selection.from !== 1
    ) {
      selectMarkdownOffset(editor, snapshotRef.current.value, expandedCursor);
    }
    if (snapshotRef.current.value.length > 0) {
      scrollTiptapCaretIntoView(editor);
    }
    if (boundedCursor === snapshotRef.current.cursor) return;
    snapshotRef.current = {
      value: snapshotRef.current.value,
      cursor: boundedCursor,
      expandedCursor,
      contextIds: snapshotRef.current.contextIds,
    };
    selectionRef.current = {
      value: snapshotRef.current.value,
      cursor: boundedCursor,
      expandedCursor,
      literalText,
    };
    selectionRangeRef.current = {
      start: snapshotRef.current.expandedCursor,
      end: snapshotRef.current.expandedCursor,
    };
    readCallbacks().onChange(
      snapshotRef.current.value,
      boundedCursor,
      snapshotRef.current.expandedCursor,
      literalText,
      snapshotRef.current.contextIds,
      false,
    );
  };

  useImperativeHandle(
    editorRef,
    () => ({
      focus: () => {
        // The collapsed cursor cannot say where inside `$name` text a caret
        // sits, so restoring the caret passes along its exact offset.
        focusAt(snapshotRef.current.cursor, snapshotRef.current.expandedCursor);
      },
      focusAt: (cursor) => focusAt(cursor),
      focusAtEnd: () => {
        focusAt(
          literalText
            ? snapshotRef.current.value.length
            : collapseExpandedComposerCursor(
                snapshotRef.current.value,
                snapshotRef.current.value.length,
              ),
        );
      },
      pasteAtCodeBlockEnd: (clipboardData) => {
        if (!editor?.isEditable) return false;
        const { view } = editor;
        const end = Selection.atEnd(view.state.doc);
        if (!end.$from.parent.type.spec.code) return false;
        const text = readPastedPlainText(clipboardData);
        if (!text) return false;
        view.focus();
        view.dispatch(
          markAsClipboardEdit(
            view.state.tr.setSelection(end).insertText(text),
            "paste",
          ).scrollIntoView(),
        );
        return true;
      },
      readSelectionRange: () => {
        readSnapshot();
        return selectionRangeRef.current;
      },
      captureAttachmentInsertion: () =>
        editor
          ? captureComposerAttachmentInsertion(editor, () => appliedDraftKeyRef.current)
          : undefined,
      requestCitationComment: (request) => {
        citationRequestRef.current = request;
        if (!editor) return;
        const map = serializeEditorDoc(editor.state.doc);
        if (map.value !== request.value) return;
        const target = map.runs.find(
          (run) =>
            run.kind === "token" &&
            run.nodeName === "composer-citation" &&
            run.mdStart === request.citationStart,
        );
        if (!target) return;
        const node = editor.state.doc.nodeAt(target.pmPos);
        const citeKey = (node?.attrs as { citeKey?: string } | undefined)?.citeKey;
        const citation = (node?.attrs as { citation?: AssistantCitation } | undefined)?.citation;
        if (citeKey) {
          citationRequestRef.current = null;
          setOpenCitationRecord({
            draftKey: appliedDraftKeyRef.current,
            comment: {
              key: citeKey,
              sourceAnchor: request.sourceAnchor,
              removeOnCancel: request.insertedSpaces,
              voiceIdentity: resolveCitationVoiceIdentityAtRun(map, target, citation),
            },
          });
        }
      },
      readSnapshot,
      isCaretOnVisualEdge: (edge) => {
        const snapshot = readSnapshot();
        if (snapshot.value.length === 0) return true;
        const beforeCaret = snapshot.value.slice(0, snapshot.expandedCursor);
        const afterCaret = snapshot.value.slice(snapshot.expandedCursor);
        if (edge === "start" ? beforeCaret.includes("\n") : afterCaret.includes("\n")) {
          return false;
        }
        const rootElement = editor?.view.dom;
        const selection = window.getSelection();
        if (
          !rootElement ||
          !selection ||
          !selection.isCollapsed ||
          selection.rangeCount === 0 ||
          !selection.anchorNode ||
          !rootElement.contains(selection.anchorNode)
        ) {
          return false;
        }
        const caretRect = caretLineRect(selection.getRangeAt(0), edge);
        if (!caretRect) return false;
        const edgeElement =
          edge === "start" ? rootElement.firstElementChild : rootElement.lastElementChild;
        const edgeRect = (edgeElement ?? rootElement).getBoundingClientRect();
        const threshold = caretRect.height / 2;
        return edge === "start"
          ? caretRect.top - edgeRect.top < threshold
          : edgeRect.bottom - caretRect.bottom < threshold;
      },
    }),
    [editor, focusAt, literalText, readSnapshot],
  );

  const handleCopyCut = (event: React.ClipboardEvent, cut: boolean) => {
    const build = buildContextClipboardFragment;
    if (!editor || (cut && !editor.isEditable)) return;
    const clipboardData = event.clipboardData;
    const { from, to } = editor.state.selection;
    if (from === to) return;
    const text = serializeSelection(editor.state.doc, from, to);
    const contextIds = literalText ? [] : Array.from(new Set(collectInlineContextIds(text)));
    const fragment = contextIds.length > 0 ? build?.(contextIds) : null;
    event.preventDefault();
    clipboardData.setData("text/plain", text);
    if (fragment) {
      clipboardData.setData(COMPOSER_CONTEXT_CLIPBOARD_MIME, fragment);
      clipboardData.setData("text/html", encodeComposerContextClipboardHtml(text, fragment));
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
  };

  return (
    <RichComposerSkillsContext value={skills}>
      <ComposerContextRecordsContext value={contextRecords}>
        <ComposerCitationCommentContext value={citationCommentActions}>
          <div
            className={cn(
              "relative grid grid-cols-[minmax(0,1fr)] font-(family-name:--font-composer,var(--font-sans)) text-(length:--font-size-prompt,var(--text-sm)) max-sm:pointer-coarse:text-(length:--font-size-prompt-touch)",
              containerClassName,
            )}
          >
            <EditorContent
              editor={editor}
              className="col-start-1 row-start-1"
              onKeyDown={(event) => {
                if (
                  event.key === "Control" ||
                  event.key === "Meta" ||
                  event.key === "Alt" ||
                  event.key === "Shift"
                ) {
                  onPageScrollRelease?.();
                }
                if (event.key !== "PageUp" && event.key !== "PageDown") return;
                const target = event.currentTarget.querySelector(
                  '[data-testid="composer-editor"]',
                ) as HTMLElement | null;
                if (!target) return;
                const pageScrollKey = getTimelinePageScrollKey({
                  altKey: event.altKey,
                  clientHeight: target.clientHeight,
                  ctrlKey: event.ctrlKey,
                  defaultPrevented: event.defaultPrevented,
                  isComposing: event.nativeEvent.isComposing,
                  key: event.key,
                  keyCode: event.keyCode,
                  metaKey: event.metaKey,
                  scrollHeight: target.scrollHeight,
                  scrollTop: target.scrollTop,
                  shiftKey: event.shiftKey,
                });
                if (!pageScrollKey) {
                  onPageScrollRelease?.();
                  return;
                }
                if (!onPageScrollKeyDown) return;
                event.preventDefault();
                onPageScrollKeyDown(pageScrollKey);
              }}
              onKeyUp={(event) => onPageScrollKeyUp?.(event.key)}
              onBlur={onPageScrollRelease}
              onPasteCapture={onClipboardPasteCaptureStable}
              onCopyCapture={(event) => handleCopyCut(event, false)}
              onCutCapture={(event) => handleCopyCut(event, true)}
            />
            {isEmpty && contextRecords.size === 0 && placeholder ? (
              <div
                ref={placeholderRef}
                dir="auto"
                className={cn(
                  "pointer-events-none relative col-start-1 row-start-1 text-start leading-relaxed text-placeholder",
                  placeholderClassName,
                )}
              >
                {placeholder}
                {placeholderSuffix}
              </div>
            ) : null}
          </div>
        </ComposerCitationCommentContext>
      </ComposerContextRecordsContext>
    </RichComposerSkillsContext>
  );
}

/** Split newlines into paragraphs; trailing hard breaks render no visible line. */
function insertMarkdownParagraphs(
  value: string,
  skillLabelFor: (name: string) => SkillMeta | null,
  options: {
    styling: boolean;
    blocks?: boolean;
    literalText?: boolean;
    literalLength?: number;
    isKnownModel?: IsKnownModel;
  },
  insertContent: (content: JSONContent[] | JSONContent) => void,
): void {
  const blocks = buildTiptapContent(value, skillLabelFor, options);
  if (blocks.length === 1 && blocks[0]?.type === "paragraph") {
    const inline = (blocks[0]?.content ?? []) as JSONContent[];
    if (inline.length === 0) return;
    insertContent(inline);
    return;
  }
  insertContent(blocks as JSONContent[]);
}

/** Placing the caret can show Markdown markers, so place it again in the shown source. */
function selectMarkdownOffset(editor: TiptapEditor, source: string, offset: number): void {
  for (let pass = 0; pass < 2; pass += 1) {
    const map = serializeEditorDoc(editor.state.doc);
    const pos = flatToPm(
      map,
      markdownToFlat(map, serializedMarkdownOffset(source, map.value, offset)),
    );
    const { selection } = editor.state;
    if (pass > 0 && selection.empty && selection.from === pos) return;
    editor.commands.setTextSelection(pos);
  }
}

/** Native scrolling follows only real input; explicitly reveal programmatically placed carets. */
function scrollTiptapCaretIntoView(editor: TiptapEditor): void {
  editor.view.dispatch(editor.state.tr.scrollIntoView());
}

/** Scrolls only the editor's own box: a mounting composer must not move the timeline or page. */
function revealCaretInEditor(editor: TiptapEditor): void {
  const scroller = editor.view.dom;
  const caret = editor.view.coordsAtPos(editor.state.selection.head);
  const box = scroller.getBoundingClientRect();
  // Padding can be reserved for controls drawn over the box, such as mobile pending-answer actions.
  const style = getComputedStyle(scroller);
  const bottom = box.bottom - parseFloat(style.paddingBottom);
  const top = box.top + parseFloat(style.paddingTop);
  if (caret.bottom > bottom) scroller.scrollTop += caret.bottom - bottom;
  else if (caret.top < top) scroller.scrollTop -= top - caret.top;
}

function caretLineRect(range: Range, edge: "start" | "end"): DOMRect | null {
  const collapsedRects = Array.from(range.getClientRects()).filter((rect) => rect.height > 0);
  const collapsedRect = edge === "start" ? collapsedRects.at(-1) : collapsedRects[0];
  if (collapsedRect) return collapsedRect;

  const container = range.startContainer;
  if (container.nodeType === 3) {
    const textNode = container as Text;
    if (textNode.data.length === 0) return null;
    const probeStart = Math.max(
      0,
      Math.min(
        edge === "start" ? range.startOffset : range.startOffset - 1,
        textNode.data.length - 1,
      ),
    );
    const probeRange = document.createRange();
    probeRange.setStart(textNode, probeStart);
    probeRange.setEnd(textNode, probeStart + 1);
    const probeRect = Array.from(probeRange.getClientRects()).find((rect) => rect.height > 0);
    if (probeRect) return probeRect;
    const boundingRect = probeRange.getBoundingClientRect();
    return boundingRect.height > 0 ? boundingRect : null;
  }

  if (!(container instanceof HTMLElement)) return null;
  const neighbour =
    container.childNodes[Math.max(0, range.startOffset - 1)] ??
    container.childNodes[range.startOffset];
  if (neighbour instanceof HTMLElement) {
    const neighbourRect = neighbour.getBoundingClientRect();
    if (neighbourRect.height > 0) return neighbourRect;
  } else if (neighbour instanceof Text && neighbour.data.length > 0) {
    const isBeforeCaret = neighbour === container.childNodes[range.startOffset - 1];
    const probeStart = isBeforeCaret ? neighbour.data.length - 1 : 0;
    const probeRange = document.createRange();
    probeRange.setStart(neighbour, probeStart);
    probeRange.setEnd(neighbour, probeStart + 1);
    const probeRect = Array.from(probeRange.getClientRects()).find((rect) => rect.height > 0);
    if (probeRect) return probeRect;
  }
  const containerRect = container.getBoundingClientRect();
  return containerRect.height > 0 ? containerRect : null;
}
