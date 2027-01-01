import "../composer-markdown-math";
import { useNativeFileDrag } from "../useNativeFileDrag";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { useAtomValue } from "@effect/atom-react";
import { documentChipKindForFileName } from "~/pierre-icons";
import {
  isProviderSkillUserInvocable,
  providerSkillHasFile,
} from "@t3tools/client-runtime/providerSkills";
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
import { closeHistory, isHistoryTransaction, redoDepth } from "@tiptap/pm/history";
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
  Mark,
  Slice,
  type Node as ProseMirrorNode,
  type NodeType,
  type ResolvedPos,
} from "@tiptap/pm/model";
import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import type { ComposerContextClipboardFragment } from "@t3tools/contracts/composerContextClipboard";
import type { ServerProviderSkill } from "@t3tools/contracts/server";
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

import { voicePreviewText } from "../speech/voiceLivePreview";
import { readVoicePreview, subscribeVoicePreview } from "../speech/voiceInputSession";
import {
  clampCollapsedComposerCursor,
  collapseExpandedComposerCursor,
  expandCollapsedComposerCursor,
  pastedPathQueryLength,
} from "~/composer-logic";
import { useStableCallback } from "~/hooks/useStableCallback";
import { preserveReadingPosition } from "~/lib/preserveReadingPosition";
import {
  caretLineDirection,
  ComposerTextDirectionExtension,
} from "@t3tools/client-runtime/composer-editor/text-direction";
import { listToPaste, pasteList } from "@t3tools/client-runtime/composer-editor/list-paste";
import {
  collapseShownMarkdownSource,
  ComposerMarkdownSourceExtension,
} from "@t3tools/client-runtime/composer-editor/markdown-source";
import {
  inlineMarkdownUnitMarks,
  MARKDOWN_SOURCE_MARK,
} from "@t3tools/client-runtime/composer-editor/rich-text";
import {
  collectComposerPromptInlineTokens,
  selectionTouchesMentionBoundary,
} from "@t3tools/client-runtime/composer-editor/mentions";
import {
  resolveTranscriptRange,
  transcriptRanges,
  TRANSCRIPT_WORD_PATTERN,
} from "@t3tools/client-runtime/voice-input";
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
  COMPOSER_UNDO_GROUP_DELAY,
  type ComposerChangeKind,
  groupUndoByChangeKind,
  isPasteTransaction,
  markAsClipboardEdit,
  markAsCompositionReplace,
} from "@t3tools/client-runtime/composer-editor/undo-grouping";
import { collectInlineContextIds } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { resolveDiffThemeName } from "~/lib/diffRendering";
import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import { isRichTextFormattingShortcut } from "~/keybindings";
import { cn, isMacPlatform } from "~/lib/utils";
import { isThreadNavigationShortcut } from "~/keybindings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { hasCommandForKeyDown } from "~/shortcuts/dispatcher";
import { fileDisplayName } from "@t3tools/shared/path";
import { WorkspaceEntryTooltip } from "./chat/WorkspaceEntryIcon";
import { SavedSecretChip } from "./chat/SavedSecretChip";
import { FileTagChipContent } from "./chat/FileTagChip";
import { SkillChipPopover, skillPopoverDescription } from "./chat/SkillInlineText";
import { AssistantCitationChip } from "./chat/AssistantCitationChip";
import type { AssistantCitationSpeechTarget } from "./chat/AssistantCitationCommentEditor";
import { HiddenThreadContext } from "./chat/backgroundThread";
import {
  restoreComposerDraftEditorState,
  saveComposerDraftEditorState,
} from "@t3tools/client-runtime/composer-editor/draft-history";
import type { ComposerEditorMode } from "@t3tools/client-runtime/composer-editor/draft-history-cache";
import { ModelMentionChip, modelMentionKey, modelMentionKeysAtom } from "./chat/ModelMentionChip";
import {
  getTimelinePageScrollKey,
  isTimelineScrollKey,
  type TimelineScrollKey,
} from "./chat/pageScrollController";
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
import {
  didComposerSelectionChangeVisibly,
  readDraftSelection,
  saveDraftSelection,
} from "@t3tools/client-runtime/composer-editor/selection";
import {
  captureComposerAttachmentInsertion,
  type ComposerAttachmentInsertion,
} from "@t3tools/client-runtime/composer-editor/attachment-insertion";
import type { ComposerDraftContextRecords } from "./composerContextPresentation";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export interface ComposerPromptEditorHandle {
  focus: () => void;
  focusAt: (cursor: number) => void;
  focusAtEnd: () => void;
  /** Focuses where this draft's caret or selection was last, or its end. */
  focusWhereLeft: () => void;
  pasteAtCodeBlockEnd: (text: string) => boolean;
  readSelectionRange: (purpose?: "dictation") => { start: number; end: number };
  /** Removes provisional speech before the final text is applied. Returns whether everything was selected. */
  endLiveTranscript: () => boolean;
  captureAttachmentInsertion: () => ComposerAttachmentInsertion | undefined;
  /** Skips the wait when `draftKey` is given and the editor shows another draft. */
  waitForComposition: (signal: AbortSignal, draftKey?: string) => Promise<void> | undefined;
  requestSelectionRange: (value: string, range: { start: number; end: number }) => void;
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
  /** Set while the placeholder is an offer the user can take, and different for each offer. */
  offerId?: string | null;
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
  onPageScrollKeyDown?: (key: TimelineScrollKey, repeat: boolean) => boolean;
  onPageScrollKeyUp?: (key: string) => void;
  onPageScrollRelease?: () => void;
  onCitationSubmitAndSend?: () => boolean;
  /** Saves unsaved citation text into draftKey's replacedValue when a rewrite or draft switch replaces the document. */
  onCitationDraftSave?: (replacedValue: string, savedValue: string, draftKey: string) => void;
  /** Stored draft accessors so citation-comment dictation survives switching threads. */
  citationVoiceDraft?: ComposerCitationVoiceDraft | undefined;
  /** Active dictation owner whose streaming words preview inline in this editor. */
  voiceLivePreviewOwnerKey?: string | null | undefined;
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
  sourceAnchor: AssistantCitationSourceAnchor | undefined;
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
  sourceAnchor?: AssistantCitationSourceAnchor | undefined;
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

const ComposerSecretExtension = Node.create({
  name: "composer-secret",
  group: "inline",
  inline: true,
  atom: true,
  addAttributes() {
    return { name: { default: "" }, source: { default: "" } };
  },
  renderHTML({ node }) {
    return ["span", {}, node.attrs.source];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerSecretNodeView);
  },
});

function ComposerSecretNodeView({ node }: NodeViewProps) {
  return (
    <NodeViewWrapper as="span" className={CHIP_NODE_SELECTION_CLASS_NAME}>
      <SavedSecretChip name={node.attrs.name} />
    </NodeViewWrapper>
  );
}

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
          skill?.path && providerSkillHasFile(skill) && actions.environmentId
            ? () => actions.openMention(skill.path)
            : undefined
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

function ComposerContextReferenceNodeView({ node, editor, getPos, deleteNode }: NodeViewProps) {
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
        onRemove={deleteNode}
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

function isComposingSelectAll(view: EditorView, event: KeyboardEvent) {
  if (!view.editable || !view.composing || event.defaultPrevented || event.repeat) return false;
  if (!event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
  const key = event.key.toLowerCase();
  if (key === "a") return true;
  if (event.code !== "KeyA") return false;
  return event.key === "Process" || (event.key.length === 1 && !/^[a-z]$/.test(key));
}

// macOS can consume Cmd+A to commit marked text while ProseMirror skips its keymap.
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
// A question answer is temporary, and each request starts a fresh one.
const isPersistentDraftKey = (draftKey: string) =>
  draftKey.length > 0 && !draftKey.endsWith("\u0000answer");

function replaceSkillChips(
  editor: TiptapEditor,
  replacements: ReturnType<typeof skillChipReplacements>,
): void {
  const transaction = editor.state.tr.setMeta("addToHistory", false);
  for (const { from, to, node } of replacements) transaction.replaceWith(from, to, node);
  editor.view.dispatch(transaction);
}

export function ComposerPromptEditorTiptap(props: ComposerPromptEditorProps) {
  const restoreFocusRef = useRef(false);
  const { onChange: onPromptChange, literalText = false } = props;
  const [selection, setSelection] = useState<{
    value: string;
    cursor: number;
    expandedCursor: number;
    literalText: boolean;
  } | null>(null);
  const onChange: ComposerPromptEditorProps["onChange"] = (
    value,
    cursor,
    expandedCursor,
    ...rest
  ) => {
    setSelection({ value, cursor, expandedCursor, literalText });
    onPromptChange(value, cursor, expandedCursor, ...rest);
  };
  const echoedSelection =
    selection?.value === props.value &&
    selection.cursor === props.cursor &&
    selection.literalText === literalText
      ? selection
      : null;
  // Changing text mode remounts the editor; switching drafts reuses it (see the controlled-value
  // effect). Its collapsed cursor cannot represent a caret inside unknown `$name` text, so retain
  // the exact Markdown offset here.
  return (
    <ComposerPromptEditorTiptapInner
      key={literalText ? "literal" : props.richTextEnabled ? "rich" : "plain"}
      {...props}
      restoreFocusRef={restoreFocusRef}
      cursor={
        echoedSelection
          ? echoedSelection.cursor
          : clampCollapsedComposerCursor(props.value, props.cursor, literalText)
      }
      initialExpandedCursor={
        echoedSelection
          ? echoedSelection.expandedCursor
          : expandCollapsedComposerCursor(props.value, props.cursor, literalText)
      }
      onChange={onChange}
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
    ComposerSecretExtension,
    ComposerSkillExtension,
    ComposerModelExtension,
    ComposerCitationExtension,
    ComposerContextReferenceExtension,
    ComposerChipSelectionExtension,
    ComposerImeSelectAll,
    ComposerVoiceLivePreviewExtension,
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

type VoiceRange = {
  readonly from: number;
  readonly to: number;
  readonly replaced: Slice;
  readonly insertedTo: number | null;
  readonly edited: boolean;
  /** The first words below a closing code block brought this line with them. */
  readonly ownLine: boolean;
  readonly words: ReturnType<typeof voicePreviewText>["words"];
};

const voiceLivePreviewPluginKey = new PluginKey<readonly VoiceRange[] | null>(
  "composerVoiceLivePreview",
);

function clampInlinePos(doc: ProseMirrorNode, pos: number): number {
  const bounded = Math.max(0, Math.min(pos, doc.content.size));
  const $pos = doc.resolve(bounded);
  if ($pos.parent.isTextblock) return bounded;
  const near = Selection.near($pos, 1);
  return near.$from.parent.isTextblock ? near.from : TextSelection.atEnd(doc).to;
}

/** Native Select All spans editable text, skipping Markdown prefixes and leading rules. */
function selectsWholeDoc({ doc, selection }: EditorState): boolean {
  if (selection instanceof AllSelection) return true;
  const range = TextSelection.between(doc.resolve(0), doc.resolve(doc.content.size));
  return (
    selection instanceof TextSelection &&
    !selection.empty &&
    selection.from === range.from &&
    selection.to === range.to
  );
}

// The text belongs to the editor. Decorations supply only the word fades.
// Once the user edits a range, its contents belong to the draft and can no
// longer be overwritten by recognizer corrections or inserted again on stop.
const ComposerVoiceLivePreviewExtension = Extension.create({
  name: "composerVoiceLivePreview",
  addProseMirrorPlugins() {
    return [
      new Plugin<readonly VoiceRange[] | null>({
        key: voiceLivePreviewPluginKey,
        state: {
          init: () => null,
          apply(tr, ranges) {
            const meta = tr.getMeta(voiceLivePreviewPluginKey) as
              | readonly VoiceRange[]
              | null
              | undefined;
            if (meta !== undefined) return meta;
            if (!ranges || !tr.docChanged) return ranges;
            return ranges.map((range) => {
              const right = tr.mapping.map(range.to, 1);
              const to = tr.mapping.map(range.to, -1);
              const from = range.from === range.to ? to : tr.mapping.map(range.from, 1);
              if (
                to - from !== range.to - range.from ||
                !tr.before.slice(range.from, range.to).eq(tr.doc.slice(from, to))
              ) {
                return {
                  ...range,
                  from: right,
                  to: right,
                  replaced: Slice.empty,
                  insertedTo: null,
                  edited: true,
                  words: [],
                };
              }
              // During composition the caret can sit inside the input, and ProseMirror can
              // attribute an edit to an identical suffix. The suffix length stays constant.
              const insertedTo =
                range.insertedTo === null
                  ? right
                  : tr.getMeta("composition") == null
                    ? tr.mapping.map(range.insertedTo)
                    : range.insertedTo + tr.doc.content.size - tr.before.content.size;
              return { ...range, from, to, insertedTo: insertedTo > to ? insertedTo : null };
            });
          },
        },
        props: {
          decorations(state) {
            const ranges = voiceLivePreviewPluginKey.getState(state);
            if (!ranges) return DecorationSet.empty;
            return DecorationSet.create(
              state.doc,
              ranges.flatMap((range) =>
                range.words.map((word) =>
                  Decoration.inline(range.from + word.from, range.from + word.to, {
                    class: "composer-voice-live-word",
                    "data-voice-word": word.kind,
                    ...(word.animate ? { "data-voice-animate": "true" } : {}),
                  }),
                ),
              ),
            );
          },
        },
      }),
    ];
  },
});

// Project out only untouched speech for persistence, cancellation and the
// final transcript. Native selection, copy and cut use the full document.
function voiceDraft(state: EditorState) {
  const ranges = voiceLivePreviewPluginKey.getState(state);
  if (!ranges) return null;
  const tr = state.tr
    .setMeta(voiceLivePreviewPluginKey, null)
    .setMeta("addToHistory", false)
    .setMeta(SILENT_SELECTION_META, true);
  for (const range of ranges) {
    if (range.from !== range.to || range.replaced.size) {
      tr.replace(tr.mapping.map(range.from), tr.mapping.map(range.to), range.replaced);
    }
  }
  // Their own line goes with the words unless the user put something on, above or below it.
  for (const range of ranges) {
    const $line = tr.doc.resolve(tr.mapping.map(range.from));
    if (!range.ownLine || !$line.parent.isTextblock || $line.parent.content.size) continue;
    const [start, end] = [$line.before(), $line.after()];
    if (tr.doc.resolve(start).nodeBefore?.type.spec.code && !tr.doc.resolve(end).nodeAfter) {
      tr.delete(start, end);
    }
  }
  return tr;
}

/** The draft without live words, and where an editor position lands in its Markdown. */
function voiceDraftMap(state: EditorState) {
  const draft = voiceDraft(state);
  const { doc } = draft ?? state;
  const map = serializeEditorDoc(doc);
  const offsetAt = (pos: number) => {
    const at = draft?.mapping.map(pos) ?? pos;
    // A removed line below a code block leaves its caret past the closing fence, not in the code.
    if (draft && at === doc.content.size) return map.value.length;
    return flatToMarkdown(map, pmToFlat(map, at));
  };
  return { map, offsetAt };
}

function stripVoiceLivePreviewState(state: EditorState): EditorState {
  const draft = voiceDraft(state);
  return draft ? state.apply(draft) : state;
}

function attachVoiceLivePreview(
  editor: TiptapEditor,
  container: HTMLDivElement | null,
  ownerKey: string | null,
  applyingControlledUpdate: RefObject<boolean>,
): (() => void) | undefined {
  if (editor.isDestroyed || !ownerKey) return;
  const clear = () => {
    if (container) delete container.dataset.voiceLivePreview;
    if (editor.isDestroyed) return;
    const draft = voiceDraft(editor.state);
    if (draft) editor.view.dispatch(draft);
  };
  let renderedTranscript = "";

  const sync = (animate: boolean) => {
    if (editor.isDestroyed || editor.view.composing) return;
    const { preview, locale, anchors } = readVoicePreview(ownerKey);
    if (!preview || !(preview.committed + preview.tentative).trim() || !anchors.length) {
      clear();
      return;
    }
    const previous = voiceLivePreviewPluginKey.getState(editor.state);
    // A select-all from before the first words would grow over them, and the next key would erase both.
    if (!previous && selectsWholeDoc(editor.state)) {
      const { tr } = editor.state;
      tr.setSelection(TextSelection.atEnd(tr.doc)).setMeta(SILENT_SELECTION_META, true);
      editor.view.dispatch(tr);
    }
    const state = editor.state;
    const draft = voiceDraft(state);
    const map = serializeEditorDoc(draft?.doc ?? state.doc);
    const text = preview.committed + preview.tentative;
    const scroller = editor.view.dom;
    const box = scroller.getBoundingClientRect();
    const before = editor.view.coordsAtPos(state.selection.head);
    const wasVisible = before.bottom > box.top && before.top < box.bottom;
    const tr = state.tr.setMeta("addToHistory", false).setMeta(SILENT_SELECTION_META, true);
    const positions = draft?.mapping.invert();
    // An offset past the closing fence maps into the code, so point it at the words' line instead.
    const lineBelowCode =
      draft?.doc.lastChild?.type.spec.code && !state.doc.lastChild?.type.spec.code;
    const editorPos = (offset: number) => {
      if (lineBelowCode && offset === map.value.length) return TextSelection.atEnd(state.doc).to;
      const pos = flatToPm(map, markdownToFlat(map, offset));
      return clampInlinePos(state.doc, positions?.map(pos) ?? pos);
    };
    // Undo can reunite speech ranges. Keep their edit history but space the group as one insertion.
    const groups = new Map<number, { first: number; last: number; replaces: boolean }>();
    const parts = transcriptRanges(text, anchors).map((part, i) => {
      const { start: left, end: offset } = resolveTranscriptRange(part.anchor, map.value);
      if (!part.anchor.edited && part.start !== part.end) {
        const group = groups.get(offset);
        if (group) group.last = i;
        else groups.set(offset, { first: i, last: i, replaces: left !== offset });
      }
      return { ...part, left, offset };
    });
    const ranges = parts.map(({ anchor, start, end, left, offset }, i) => {
      const old = previous?.[i];
      const existing =
        old && (old.from !== old.to || old.replaced.size || old.ownLine) ? old : null;
      let from = tr.mapping.map(existing?.from ?? editorPos(left));
      let to = tr.mapping.map(existing?.to ?? editorPos(offset));
      const replaced = existing?.replaced ?? tr.doc.slice(from, to);
      const group = groups.get(offset);
      const shared = group && group.first !== i;
      const startsLine =
        !existing &&
        !replaced.size &&
        !shared &&
        start !== end &&
        offset === map.value.length &&
        tr.doc.resolve(from).parent.type.spec.code &&
        anchor.appendBoundary?.(map.value, text.slice(start, end)) === "line";
      if (startsLine) {
        const { head } = tr.selection;
        const line = tr.doc.resolve(from).after();
        tr.insert(line, state.schema.nodes.paragraph!.create());
        if (head === from) tr.setSelection(TextSelection.create(tr.doc, line + 1));
        from = to = line + 1;
      }
      const split = Math.max(start, Math.min(end, preview.committed.length));
      const next = voicePreviewText(
        anchor.edited
          ? null
          : { committed: text.slice(start, split), tentative: text.slice(split, end) },
        {
          before: group?.replaces
            ? ""
            : map.value.slice(anchor.appendBoundary ? 0 : Math.max(0, offset - 16), offset),
          after: group?.replaces ? "" : map.value.slice(offset, offset + 16),
          separator: shared && start !== end ? text.slice(0, start).match(/\s*$/u)?.[0] : undefined,
          typedAfterPreview: !!anchors[group?.first ?? i]?.typedAfterPreview,
          appendBoundary: anchor.appendBoundary,
          locale,
        },
        animate ? (old?.words.length ?? 0) : Infinity,
      );
      if (group && group.last !== i) next.text = next.text.trimEnd();
      // Keep the unmodified prefix in place. ProseMirror maps the real caret
      // and any selection through just the updated suffix.
      const current = tr.doc.textBetween(from, to);
      if (!existing && replaced.size) {
        tr.insertText(next.text, from, to);
        tr.setSelection(TextSelection.create(tr.doc, from + next.text.length));
      } else if (current !== next.text) {
        let prefix = 0;
        while (prefix < current.length && current[prefix] === next.text[prefix]) prefix++;
        if (prefix > 0 && /[\uD800-\uDBFF]/u.test(current[prefix - 1]!)) prefix--;
        tr.insertText(next.text.slice(prefix), from + prefix, to);
      }
      return {
        from,
        to: from + next.text.length,
        replaced,
        words: next.words,
        insertedTo: null,
        edited: !!anchor.edited,
        ownLine: startsLine || !!existing?.ownLine,
        step: tr.steps.length,
      };
    });
    // Later speech may be placed earlier in the same document.
    const mapped = ranges.map((range) => {
      const tail = tr.mapping.slice(range.step);
      const from = tail.map(range.from);
      return { ...range, from, to: from + range.to - range.from };
    });
    renderedTranscript = text;
    if (container) container.dataset.voiceLivePreview = "true";
    editor.view.dispatch(tr.setMeta(voiceLivePreviewPluginKey, mapped));
    const active = mapped.at(-1);
    if (
      active &&
      wasVisible &&
      editor.state.selection.empty &&
      editor.state.selection.head === active.to &&
      scroller.scrollHeight > scroller.clientHeight
    ) {
      const bottom =
        scroller.getBoundingClientRect().bottom -
        parseFloat(getComputedStyle(scroller).paddingBottom);
      const overflow = editor.view.coordsAtPos(active.to).bottom - bottom;
      if (overflow > 0) scroller.scrollTop += Math.ceil(overflow);
    }
  };

  const handleTransaction = ({ transaction }: { transaction: Transaction }) => {
    if (
      applyingControlledUpdate.current ||
      transaction.getMeta(SILENT_SELECTION_META) ||
      transaction.getMeta(voiceLivePreviewPluginKey) !== undefined
    )
      return;
    const { doc, selection } = editor.state;
    const ranges = voiceLivePreviewPluginKey.getState(editor.state);
    const last = ranges?.at(-1);
    const { anchors, recording, setAnchors } = readVoicePreview(ownerKey);
    // A composition can still change after Stop or blur. Keep updating its one pending split.
    const pendingSplit = ranges && anchors.length > ranges.length;
    const typed =
      transaction.docChanged &&
      !isPasteTransaction(transaction) &&
      !isHistoryTransaction(transaction);
    const newLine =
      typed &&
      last &&
      selection.$head.parentOffset === 0 &&
      !selection.$head.sameParent(doc.resolve(last.to));
    const inserted =
      typed &&
      !newLine &&
      last &&
      last.from !== last.to &&
      (pendingSplit || (recording && editor.view.hasFocus()))
        ? last.insertedTo
        : null;
    const moved =
      selection.empty &&
      selection.head !== (pendingSplit ? last?.insertedTo : last?.to) &&
      (newLine || (!transaction.docChanged && transaction.selectionSet)) &&
      editor.view.hasFocus() &&
      !editor.view.composing;
    if (!moved && (!transaction.docChanged || !ranges)) return;
    if (!anchors.length || !setAnchors) return;
    const { map, offsetAt } = voiceDraftMap(editor.state);
    const next = anchors.map((anchor, i) => {
      const range = ranges?.[i];
      const spoken = ranges?.[i - 1];
      if (!range || !transaction.docChanged) return anchor;
      const empty = range.from === range.to;
      const offset = offsetAt(empty ? (range.insertedTo ?? range.from) : range.from);
      return {
        ...anchor,
        text: map.value,
        selection: { start: offset, end: range.replaced.size ? offsetAt(range.to) : offset },
        typedAfterPreview: anchor.typedAfterPreview || (!empty && range.insertedTo !== null),
        edited: range.edited,
        // Typing behind the words also moves a caret that returned there.
        afterTyping:
          anchor.afterTyping ||
          (typed && empty && !!spoken && spoken.from !== spoken.to && spoken.insertedTo !== null),
      };
    });
    if (pendingSplit) next.pop();
    if (inserted !== null || moved || last?.edited) {
      const offset = offsetAt(inserted ?? selection.head);
      const words = ranges
        ? Array.from(renderedTranscript.matchAll(TRANSCRIPT_WORD_PATTERN)).length
        : 0;
      const active = next.at(-1)!;
      // Keep the end of typed text when the caret moves on, so Stop still knows what was typed.
      if (words <= active.firstWord && !active.edited && !active.afterTyping) next.pop();
      next.push({
        ownerKey,
        text: map.value,
        selection: { start: offset, end: offset },
        appendBoundary: active.appendBoundary,
        firstWord: Math.max(words, active.firstWord),
        afterTyping: inserted !== null,
      });
    }
    setAnchors(next);
    sync(false);
  };

  const unsubscribe = subscribeVoicePreview(ownerKey, () => sync(true));
  editor.on("transaction", handleTransaction);
  const composition = new AbortController();
  editor.view.dom.addEventListener(
    "compositionend",
    () => {
      // Let ProseMirror flush the committed input before applying speech received during composition.
      queueMicrotask(() => {
        if (!composition.signal.aborted) sync(true);
      });
    },
    { signal: composition.signal },
  );
  sync(false);
  return () => {
    composition.abort();
    unsubscribe();
    editor.off("transaction", handleTransaction);
    clear();
  };
}

const RICH_TEXT_EXTENSIONS = createComposerExtensions(true);
const PLAIN_TEXT_EXTENSIONS = createComposerExtensions(false);

function ComposerPromptEditorTiptapInner(
  props: ComposerPromptEditorProps & {
    initialExpandedCursor: number;
    restoreFocusRef: RefObject<boolean>;
  },
) {
  const {
    value,
    cursor,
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
    offerId = null,
    onChange,
    onVisibleSelectionChange,
    onCommandKeyDown,
    onPageScrollKeyDown,
    onPageScrollKeyUp,
    onPageScrollRelease,
    onCitationSubmitAndSend,
    onCitationDraftSave,
    citationVoiceDraft,
    voiceLivePreviewOwnerKey = null,
    onPaste,
    editorRef,
    restoreFocusRef,
  } = props;
  const richText = !literalText && (richTextEnabled ?? false);
  const editorMode: ComposerEditorMode = literalText ? "literal" : richText ? "rich" : "plain";
  const expandEditorCursor = (text: string, position: number) =>
    literalText ? position : expandCollapsedComposerCursor(text, position);

  const latestValueRef = useRef(value);
  // The editor config is built once, so its handlers reach the current callbacks through here.
  const lastKeydownRef = useRef({ code: "", shiftKey: false });
  const readCallbacks = useStableCallback(() => ({
    onChange,
    onVisibleSelectionChange,
    onCommandKeyDown,
    onPageScrollKeyDown,
    onPageScrollRelease,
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

  const initialExpandedCursor = Math.max(0, Math.min(value.length, props.initialExpandedCursor));
  // Lazy: an inline read would reparse the whole draft on every render.
  const [initialContextIds] = useState(() => (literalText ? [] : collectInlineContextIds(value)));
  const snapshotRef = useRef({
    value,
    cursor,
    expandedCursor: initialExpandedCursor,
    contextIds: initialContextIds,
  });
  const selectionRangeRef = useRef({ start: initialExpandedCursor, end: initialExpandedCursor });
  const isApplyingControlledUpdateRef = useRef(false);
  const hasAppliedControlledSelectionRef = useRef(false);
  const requestedRangeRef = useRef<{ value: string; start: number; end: number } | null>(null);
  const compositionWaits = useRef(new Set<() => void>());
  const citationRequestRef = useRef<ComposerCitationCommentRequest | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [openCitation, setOpenCitation] = useState<OpenCitationComment | null>(null);
  const citationDraftRef = useRef<{ key: string; comment: string } | null>(null);
  const [isEmpty, setIsEmpty] = useState(value.length === 0);
  const draftKey = props.answeringQuestion
    ? questionAnswerKey(props.draftKey ?? "")
    : (props.draftKey ?? "");
  const [replacedOfferId, setReplacedOfferId] = useState<string | null>(null);
  const [renderedDraftKey, setRenderedDraftKey] = useState(draftKey);
  if (renderedDraftKey !== draftKey) {
    setRenderedDraftKey(draftKey);
    setOpenCitation(null);
    setIsEmpty(value.length === 0);
    setReplacedOfferId(null);
  }
  // Typing over a wrapped offer keeps its space, so the composer does not shrink under the caret.
  const keepsOfferSpace = !isEmpty && offerId !== null && replacedOfferId === offerId;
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
      setOpenCitation((current) => {
        if (open) {
          if (current?.key === nodeKey) return current;
          return { key: nodeKey, voiceIdentity };
        }
        return current?.key === nodeKey ? null : current;
      });
    },
    onDraftChange: (nodeKey: string, comment: string) => {
      citationDraftRef.current = { key: nodeKey, comment };
    },
    onSubmitAndSend: onCitationSubmitAndSend ?? (() => false),
  };

  const handleEditorChange = (updated: TiptapEditor, transaction: Transaction) => {
    if (transaction.getMeta(voiceLivePreviewPluginKey) !== undefined) return;
    const { map, offsetAt } = voiceDraftMap(updated.state);
    const contextIds = literalText ? [] : [...map.contextIds];
    const { from, to } = updated.state.selection;
    const nextValue = map.value;
    const nextExpandedCursor = Math.max(0, Math.min(map.value.length, offsetAt(from)));
    const nextSelectionRange = {
      start: Math.min(nextExpandedCursor, offsetAt(to)),
      end: Math.max(nextExpandedCursor, offsetAt(to)),
    };
    const previousSelectionRange = selectionRangeRef.current;
    selectionRangeRef.current = nextSelectionRange;
    setIsEmpty(nextValue.length === 0);
    const previousSnapshot = snapshotRef.current;
    if (previousSnapshot.value.length === 0 && nextValue.length > 0) setReplacedOfferId(offerId);
    const snapshotChanged = !(
      previousSnapshot.value === nextValue &&
      previousSnapshot.expandedCursor === nextExpandedCursor &&
      previousSnapshot.contextIds.length === contextIds.length &&
      previousSnapshot.contextIds.every((id, index) => id === contextIds[index])
    );
    if (isApplyingControlledUpdateRef.current || transaction.getMeta(SILENT_SELECTION_META)) return;
    saveDraftSelection(appliedDraftKeyRef.current, nextValue, nextSelectionRange);
    if (!snapshotChanged) {
      if (didComposerSelectionChangeVisibly(previousSelectionRange, nextSelectionRange)) {
        readCallbacks().onVisibleSelectionChange?.();
      }
      return;
    }
    // Ignore selection-only updates while a controlled rewrite is pending to avoid overwriting the new
    // prompt.
    if (previousSnapshot.value === nextValue && nextValue !== latestValueRef.current) {
      return;
    }
    // Tiptap fires both onUpdate and onSelectionUpdate for one edit; collapse after deduping.
    const nextCursor = collapseExpandedComposerCursor(
      nextValue,
      nextExpandedCursor,
      literalText,
      map.contextReferences,
    );
    snapshotRef.current = {
      value: nextValue,
      cursor: nextCursor,
      expandedCursor: nextExpandedCursor,
      contextIds,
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

  const editorAttributes = {
    // Two relaxed lines are a fractional height; rounded up so the composer, and the banners
    // stacked above it, sit on whole pixels where icons and text render crisp and aligned.
    class: cn(
      "composer-tiptap -m-1 block max-h-52 min-h-[round(up,calc(2lh+--spacing(2)),1px)] overflow-y-auto p-1 whitespace-pre-wrap wrap-break-word bg-transparent leading-relaxed text-foreground focus:outline-none data-idle-caret:[caret-animation:manual]",
      className,
    ),
    "data-testid": "composer-editor",
    "data-composer-rich-text": richText ? "true" : "false",
    role: "textbox",
    "aria-multiline": "true",
    ...(ariaLabel ? { "aria-label": ariaLabel } : {}),
    ...(disabled ? { "aria-readonly": "true" } : {}),
    ...(workspaceUnavailable ? { "data-workspace-unavailable": "true" } : {}),
    ...(!disabled && suggestionListId
      ? {
          "aria-autocomplete": "list",
          "aria-haspopup": "listbox",
          ...(activeSuggestionId
            ? {
                "aria-controls": suggestionListId,
                "aria-activedescendant": activeSuggestionId,
              }
            : {}),
        }
      : {}),
    "aria-placeholder": placeholder,
  };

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
    // Paste verbatim inside code; markdown parsing would split code spans or blocks and create chips.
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
    if (!onNewLine && !pastedText.includes("`") && isSelectionInInlineCode(view)) {
      const text = pastedText.replace(/\r\n?|\n/g, " ");
      const { from, to } = view.state.selection;
      view.dispatch(
        markAsClipboardEdit(view.state.tr.insertText(text, from, to), "paste").scrollIntoView(),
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
      token?.type === "secret" ||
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
      const options = { styling: richText, literalText, literalLength, isKnownModel };
      const pastedList =
        !onNewLine &&
        $paste.parentOffset === 0 &&
        $paste.depth >= 3 &&
        ["listItem", "taskItem"].includes($paste.node(-1).type.name)
          ? listToPaste(
              buildTiptapContent(text, skillLabelFor, options) as JSONContent[],
              $paste.node(-2),
              $paste.node(-1),
            )
          : undefined;
      // A list or quote cannot hold a code block, so a paste of exactly one closed block ends it.
      const pastedCode =
        nested && !onNewLine && !literalLength
          ? closedCodeBlockNode(view.state.schema, text)
          : null;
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
              if (pastedList) {
                pasteList(tr, pastedList);
                return true;
              }
              if (pastedCode) {
                tr.delete(tr.selection.from, tr.selection.to);
                const { $from, from } = tr.selection;
                if ($from.depth < 4 && $from.parentOffset === 0 && $from.parent.content.size > 0) {
                  // Before the first character it goes above the item, which keeps its marker.
                  tr.insert($from.before($from.index(1) === 0 ? 1 : 2), pastedCode);
                  return true;
                }
                // The rest of the caret's line goes on a new line below. Unlike replaceSelection,
                // this keeps a list whose only item is empty.
                const line = tr.doc.type.schema.nodes.paragraph!.create();
                tr.replace(from, from, new Slice(Fragment.from([pastedCode, line]), 0, 1));
                const below = from + $from.depth + pastedCode.nodeSize + 1;
                tr.setSelection(TextSelection.create(tr.doc, below));
                return true;
              }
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
        attributes: editorAttributes,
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
                if (line)
                  replayed = ownerDocument.execCommand("insertText", false, line) || replayed;
              });
              // Firefox refuses these while a script's own execCommand runs; its native edit goes ahead.
              if (!replayed) return false;
              event.preventDefault();
              return true;
            }
            return false;
          },
          // Composer commands keep precedence; otherwise true skips the editor's keymaps without
          // preventDefault, so a bound app command still runs.
          keydown: (view, event) => {
            lastKeydownRef.current = {
              code: event.code,
              shiftKey: event.key === "Enter" && event.shiftKey,
            };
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
            // With Caps Lock on, Shift+Z arrives as a lowercase z. ProseMirror retries a redo with
            // nothing left to redo without Shift, which would undo.
            const isEmptyRedo =
              event.shiftKey &&
              (event.ctrlKey || event.metaKey) &&
              (event.key === "z" || event.key === "я") &&
              redoDepth(view.state) === 0;
            if (!isEmptyRedo && !isRichTextFormattingShortcut(event)) return false;
            if (readCallbacks().onCommandKeyDown?.(event.key, event)) {
              event.preventDefault();
              event.stopPropagation();
              return true;
            }
            return isEmptyRedo || hasCommandForKeyDown(event);
          },
        },
        handleKeyDown: (view, event) => {
          if (isTimelineScrollKey(event.key)) {
            const { onPageScrollKeyDown, onPageScrollRelease } = readCallbacks();
            const key = getTimelinePageScrollKey({
              altKey: event.altKey,
              clientHeight: view.dom.clientHeight,
              composerEmpty: snapshotRef.current.value.length === 0,
              ctrlKey: event.ctrlKey,
              defaultPrevented: event.defaultPrevented,
              isComposing: event.isComposing,
              key: event.key,
              keyCode: event.keyCode,
              metaKey: event.metaKey,
              scrollHeight: view.dom.scrollHeight,
              scrollTop: view.dom.scrollTop,
              shiftKey: event.shiftKey,
            });
            if (key && !hasCommandForKeyDown(event) && onPageScrollKeyDown?.(key, event.repeat)) {
              return true;
            }
            onPageScrollRelease?.();
          }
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
            if (
              isThreadNavigationShortcut(event, appAtomRegistry.get(primaryServerKeybindingsAtom), {
                context: { editableFocus: true },
              })
            ) {
              return false;
            }
            const selection = view.dom.ownerDocument.getSelection();
            if (
              selection?.anchorNode &&
              view.dom.contains(selection.anchorNode) &&
              typeof selection.modify === "function"
            ) {
              event.preventDefault();
              event.stopPropagation();
              const backward =
                event.key === "Home" || event.key === "ArrowUp" || event.key === backArrow;
              const alter = event.shiftKey ? "extend" : "move";
              for (;;) {
                const { focusNode, focusOffset } = selection;
                selection.modify(alter, backward ? "backward" : "forward", boundary);
                // Chromium does not move forward from just before a chip that starts a
                // line, so step over the chip and retry.
                const chip = focusNode?.childNodes[focusOffset];
                if (
                  backward ||
                  !focusNode ||
                  selection.focusNode !== focusNode ||
                  selection.focusOffset !== focusOffset ||
                  !(chip instanceof HTMLElement) ||
                  chip.isContentEditable
                ) {
                  break;
                }
                if (event.shiftKey) selection.extend(focusNode, focusOffset + 1);
                else selection.collapse(focusNode, focusOffset + 1);
              }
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
            const direction = event.key === "ArrowUp" || event.key === backArrow ? -1 : 1;
            const horizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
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
            // On Android and iOS (iPadOS Safari included) ProseMirror replays Enter as a made-up
            // event whose `code` is always "Enter" and that has no modifiers. Restore the real
            // keydown's code (empty for a software keyboard) and Shift, so Shift+Enter stays a newline.
            // A thread pop-out's keys are `KeyboardEvent`s of its own window.
            const editorWindow = view.dom.ownerDocument.defaultView ?? window;
            if (!(event instanceof editorWindow.KeyboardEvent)) {
              Object.assign(event, lastKeydownRef.current);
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
              return (
                instance
                  .chain()
                  .command(collapseShownMarkdownSource)
                  .command(({ state, dispatch }) => splitBlockKeepMarks(state, dispatch))
                  .scrollIntoView()
                  .run() ||
                // An empty bullet under a checkbox can do neither. Leave the list here, or the
                // keymap does it for Enter only and adds a line break for Shift+Enter.
                instance.chain().liftEmptyBlock().scrollIntoView().run()
              );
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
        handleTextInput: (view, inputFrom, inputTo, text) => {
          if (!richText || view.composing || text.length !== 1) return false;
          const closer = SURROUND_CLOSE[text];
          const { selection } = view.state;
          const textSelection =
            selection instanceof AllSelection
              ? TextSelection.between(selection.$from, selection.$to)
              : selection;
          // Compose preedit updates replace a range even without a user selection.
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
          const clipboardData = event.clipboardData;
          if (!clipboardData) return false;
          const captured = capturedPastes.current.get(event);
          capturedPastes.current.delete(event);
          const paste =
            captured ??
            readPastedComposerClipboard(clipboardData, literalText || pastesIntoCode(view));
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
        handleEditorChange(updated, transaction);
      },
      onSelectionUpdate: ({ editor: updated, transaction }) => {
        handleEditorChange(updated, transaction);
      },
    },
    [],
  );

  const onClipboardPasteCapture = (event: React.ClipboardEvent<HTMLElement>) => {
    onPaste(event, (plainTextOnly) => {
      const paste = readPastedComposerClipboard(
        event.clipboardData,
        plainTextOnly || literalText || (editor !== null && pastesIntoCode(editor.view)),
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

  // Push attributes before layout measurements; Tiptap updates them later in a passive effect.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes DOM attributes into the ProseMirror view before layout measurements read them
  useLayoutEffect(() => {
    if (!editor?.isInitialized) return;
    editor.view.setProps({ attributes: editorAttributes });
  }, [editor, editorAttributes]);

  const readSnapshot = () => {
    const snapshot = snapshotRef.current;
    if (!editor) return snapshot;
    const { map, offsetAt } = voiceDraftMap(editor.state);
    const { from, to } = editor.state.selection;
    const expandedCursor = Math.max(0, Math.min(map.value.length, offsetAt(from)));
    const next: typeof snapshot = {
      value: map.value,
      cursor: collapseExpandedComposerCursor(
        map.value,
        expandedCursor,
        literalText,
        map.contextReferences,
      ),
      expandedCursor,
      contextIds: literalText ? [] : [...map.contextIds],
    };
    selectionRangeRef.current = {
      start: Math.min(next.expandedCursor, offsetAt(to)),
      end: Math.max(next.expandedCursor, offsetAt(to)),
    };
    snapshotRef.current = next;
    return next;
  };

  // Save citation drafts before controlled rewrites unmount their node views.
  const saveCitationDraft = useEffectEvent(
    (
      current: TiptapEditor,
      replaced: string,
      key: string,
      applyMode: "none" | "state" | "view" = "none",
    ): EditorState => {
      const draft = citationDraftRef.current;
      citationDraftRef.current = null;
      if (!draft || !onCitationDraftSave) return current.state;
      const [target] = findChildren(
        current.state.doc,
        (node) => node.type.name === "composer-citation" && node.attrs.citeKey === draft.key,
      );
      if (!target) return current.state;
      const { node, pos } = target;
      const citation = node.attrs.citation as AssistantCitation;
      const dismissal = resolveAssistantCitationCommentDismissal({
        reason: "none",
        draft: draft.comment,
        savedComment: citation.comment,
      });
      if (dismissal.kind !== "commit") return current.state;
      const next = withAssistantCitationComment(citation, dismissal.comment);
      const tr = current.state.tr
        .setNodeMarkup(pos, undefined, {
          ...node.attrs,
          citation: next,
          source: serializeAssistantCitation(next),
        })
        .setMeta("addToHistory", false);
      if (applyMode === "view") current.view.dispatch(tr);
      const saved = applyMode === "view" ? current.state : current.state.apply(tr);
      onCitationDraftSave(
        replaced,
        serializeEditorDoc(voiceDraft(saved)?.doc ?? saved.doc).value,
        key,
      );
      return applyMode === "none" ? current.state : saved;
    },
  );

  const rememberReplacedOffer = useEffectEvent(() => setReplacedOfferId(offerId));
  // The one place the controlled value reaches the editor. Imperative handlers compare against
  // the committed value, so it is recorded here even before the editor exists.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes the controlled value and cursor into the Tiptap document before paint
  useLayoutEffect(() => {
    latestValueRef.current = value;
    if (!editor) return;
    // Switching threads swaps the draft in this same editor, which is far cheaper than rebuilding
    // it. Caching each draft's EditorState keeps undo isolated per thread while preserving it
    // when returning to a thread.
    const previousDraftKey = appliedDraftKeyRef.current;
    const draftChanged = previousDraftKey !== draftKey;
    if (draftChanged) for (const finish of compositionWaits.current) finish();
    appliedDraftKeyRef.current = draftKey;
    const initialSelection = !hasAppliedControlledSelectionRef.current || draftChanged;
    hasAppliedControlledSelectionRef.current = true;
    const previousSnapshot = snapshotRef.current;
    if (
      !initialSelection &&
      previousSnapshot.value === value &&
      previousSnapshot.cursor === cursor
    ) {
      return;
    }
    const requested = requestedRangeRef.current;
    requestedRangeRef.current = null;
    // A side chat's tab focuses the DOM node, so the editor itself has to open at the saved place.
    const saved =
      initialSelection && isPersistentDraftKey(draftKey)
        ? readDraftSelection(draftKey, value)
        : null;
    const range = !draftChanged && requested?.value === value ? requested : saved;
    const start =
      range?.start ??
      (initialSelection ? initialExpandedCursor : expandEditorCursor(value, cursor));
    const end = range?.end ?? start;
    snapshotRef.current = {
      value,
      cursor,
      expandedCursor: start,
      contextIds: collectInlineContextIds(value),
    };
    selectionRangeRef.current = { start, end };
    // Sending or recalling a prompt moves the caret without a user edit.
    if (!initialSelection) saveDraftSelection(draftKey, value, { start, end });
    setIsEmpty(value.length === 0);
    if (!initialSelection && previousSnapshot.value.length === 0 && value.length > 0) {
      rememberReplacedOffer();
    }
    const rootElement = editor.view.dom;
    const isFocused = rootElement.ownerDocument.activeElement === rootElement;
    if (!initialSelection && previousSnapshot.value === value && !isFocused) return;

    const restoreSavedDraftState = (localSetAside: { key: string; state: EditorState } | null) => {
      if (isPersistentDraftKey(draftKey)) {
        return restoreComposerDraftEditorState({
          draftKey,
          mode: editorMode,
          expectedValue: value,
          serialize: (state) => serializeEditorDoc(state.doc).value,
          targetSchema: editor.schema,
          targetPlugins: editor.state.plugins,
        });
      }
      if (
        localSetAside?.key === draftKey &&
        serializeEditorDoc(localSetAside.state.doc).value === value
      ) {
        return localSetAside.state.reconfigure({ plugins: editor.state.plugins });
      }
      return null;
    };

    const applyRestoredHistoryState = (restoredState: EditorState) => {
      editor.view.updateState(restoredState);
      // Edits from another draft or answer were grouped last, so the next edit starts its own step.
      editor.view.dispatch(closeHistory(editor.state.tr).setMeta(voiceLivePreviewPluginKey, null));
      const replacements = skillChipReplacements(editor.state.doc, skillLabelFor, isKnownModel);
      if (replacements.length > 0) replaceSkillChips(editor, replacements);
    };

    isApplyingControlledUpdateRef.current = true;
    const pendingCitation =
      !draftChanged && citationRequestRef.current?.value === value
        ? citationRequestRef.current
        : null;
    if (draftChanged) {
      const localSetAside = draftSetAsideRef.current;
      draftSetAsideRef.current = null;
      citationRequestRef.current = null;
      const keepsLocalSetAside =
        !isPersistentDraftKey(previousDraftKey) && draftKey === questionAnswerKey(previousDraftKey);
      const outgoingState = stripVoiceLivePreviewState(
        saveCitationDraft(
          editor,
          previousSnapshot.value,
          previousDraftKey,
          isPersistentDraftKey(previousDraftKey) || keepsLocalSetAside ? "state" : "none",
        ),
      );
      if (isPersistentDraftKey(previousDraftKey)) {
        saveComposerDraftEditorState(previousDraftKey, outgoingState, editorMode);
      } else if (keepsLocalSetAside) {
        draftSetAsideRef.current = { key: previousDraftKey, state: outgoingState };
      }
      const restoredState = restoreSavedDraftState(localSetAside);
      if (restoredState) {
        applyRestoredHistoryState(restoredState);
      } else {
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
      }
    } else if (initialSelection) {
      const restoredState = restoreSavedDraftState(null);
      if (restoredState) {
        applyRestoredHistoryState(restoredState);
      } else if (value.length > 0) {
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
      }
    } else if (previousSnapshot.value !== value) {
      saveCitationDraft(editor, previousSnapshot.value, draftKey);
      editor.commands.setContent(
        buildDocJson(value, skillLabelFor, { styling: richText, literalText, isKnownModel }),
        {
          emitUpdate: false,
        },
      );
    }
    selectMarkdownOffset(editor, value, start, end);
    const map = serializeEditorDoc(editor.state.doc);
    if (isFocused) scrollTiptapCaretIntoView(editor);
    // A redraw later in this commit drops the editor's scroll offset, so reveal on the next frame.
    else if (initialSelection) {
      window.requestAnimationFrame(() => {
        if (!editor.isDestroyed) revealCaretInEditor(editor);
      });
    }
    if (pendingCitation) {
      citationRequestRef.current = null;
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
          setOpenCitation({
            key: citeKey,
            sourceAnchor: pendingCitation.sourceAnchor,
            removeOnCancel: pendingCitation.insertedSpaces,
            voiceIdentity: resolveCitationVoiceIdentityAtRun(map, target, citation),
          });
        }
      }
    }
    queueMicrotask(() => {
      isApplyingControlledUpdateRef.current = false;
    });
  }, [
    cursor,
    draftKey,
    editor,
    editorMode,
    expandEditorCursor,
    initialExpandedCursor,
    literalText,
    richText,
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
    saveCitationDraft(current, snapshotRef.current.value, appliedDraftKeyRef.current, "view");
    setOpenCitation(null);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves and closes an open citation comment when its thread moves to the background
  useLayoutEffect(() => {
    if (hiddenThread && editor && !editor.isDestroyed) closeCitationForHiddenThread(editor);
  }, [editor, hiddenThread]);

  const saveOutgoingDraftOnUnmount = useEffectEvent((current: TiptapEditor) => {
    const outgoingKey = appliedDraftKeyRef.current;
    const outgoingState = stripVoiceLivePreviewState(
      saveCitationDraft(
        current,
        snapshotRef.current.value,
        outgoingKey,
        isPersistentDraftKey(outgoingKey) ? "state" : "none",
      ),
    );
    if (isPersistentDraftKey(outgoingKey)) {
      saveComposerDraftEditorState(outgoingKey, outgoingState, editorMode);
    }
  });

  // Moving between a new-thread draft and a thread remounts the composer, so preserve both an
  // open citation comment and the outgoing draft's undo history before this editor goes.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves open citation text and undo history for the outgoing draft when the editor unmounts
  useLayoutEffect(
    () => () => {
      if (editor && !editor.isDestroyed) {
        saveOutgoingDraftOnUnmount(editor);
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes the mounted editor to streaming dictation and removes provisional text on teardown
  useEffect(() => {
    if (editor)
      return attachVoiceLivePreview(
        editor,
        containerRef.current,
        voiceLivePreviewOwnerKey,
        isApplyingControlledUpdateRef,
      );
  }, [editor, voiceLivePreviewOwnerKey]);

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
      for (const finish of compositionWaits.current) finish();
    };
  }, [editor, restoreFocusRef]);

  const focusAt = (nextCursor: number, exactExpandedCursor?: number, exactEnd?: number) => {
    if (!editor) return;
    // view.focus() writes selection immediately; bare DOM focus waits 20ms and can misplace fast dictation.
    editor.view.focus();
    if (snapshotRef.current.value !== latestValueRef.current) return;
    const boundedCursor = clampCollapsedComposerCursor(
      snapshotRef.current.value,
      nextCursor,
      literalText,
    );
    const expandedCursor =
      exactExpandedCursor ?? expandEditorCursor(snapshotRef.current.value, boundedCursor);
    selectMarkdownOffset(editor, snapshotRef.current.value, expandedCursor, exactEnd);
    scrollTiptapCaretIntoView(editor);
    if (boundedCursor === snapshotRef.current.cursor) return;
    snapshotRef.current = {
      value: snapshotRef.current.value,
      cursor: boundedCursor,
      expandedCursor,
      contextIds: snapshotRef.current.contextIds,
    };
    selectionRangeRef.current = {
      start: snapshotRef.current.expandedCursor,
      end: exactEnd ?? snapshotRef.current.expandedCursor,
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
      focusWhereLeft: () => {
        const { value } = snapshotRef.current;
        const { start, end } = readDraftSelection(draftKey, value) ?? {
          start: value.length,
          end: value.length,
        };
        focusAt(collapseExpandedComposerCursor(value, start, literalText), start, end);
      },
      pasteAtCodeBlockEnd: (text) => {
        if (!editor?.isEditable) return false;
        const { view } = editor;
        const end = Selection.atEnd(view.state.doc);
        if (!end.$from.parent.type.spec.code) return false;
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
      readSelectionRange: (purpose) => {
        const { value } = readSnapshot();
        if (purpose === "dictation" && richText && editor && selectsWholeDoc(editor.state)) {
          return { start: 0, end: value.length };
        }
        return selectionRangeRef.current;
      },
      endLiveTranscript: () => {
        const draft = editor && voiceDraft(editor.state);
        if (!draft) return false;
        const selectedAll = selectsWholeDoc(editor.state);
        editor.view.dispatch(draft);
        return selectedAll;
      },
      captureAttachmentInsertion: () =>
        editor
          ? captureComposerAttachmentInsertion(editor, () => appliedDraftKeyRef.current)
          : undefined,
      waitForComposition: (signal, forDraftKey) => {
        if (forDraftKey !== undefined && forDraftKey !== props.draftKey) return;
        if (!editor || editor.isDestroyed || !editor.view.composing || signal.aborted) return;
        const { dom } = editor.view;
        return new Promise<void>((resolve) => {
          const finish = () => {
            dom.removeEventListener("compositionend", finish);
            signal.removeEventListener("abort", finish);
            compositionWaits.current.delete(finish);
            resolve();
          };
          compositionWaits.current.add(finish);
          // ProseMirror queues its final DOM flush before this listener resumes the draft read.
          dom.addEventListener("compositionend", finish);
          signal.addEventListener("abort", finish);
        });
      },
      requestSelectionRange: (value, range) => {
        requestedRangeRef.current = { value, ...range };
      },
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
          setOpenCitation({
            key: citeKey,
            sourceAnchor: request.sourceAnchor,
            removeOnCancel: request.insertedSpaces,
            voiceIdentity: resolveCitationVoiceIdentityAtRun(map, target, citation),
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
        const selection = rootElement?.ownerDocument.getSelection();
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
    [editor, focusAt, literalText, props.draftKey, readSnapshot, richText],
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
            ref={containerRef}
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
              }}
              onKeyUp={(event) => onPageScrollKeyUp?.(event.key)}
              onBlur={onPageScrollRelease}
              onPasteCapture={onClipboardPasteCaptureStable}
              onCopyCapture={(event) => handleCopyCut(event, false)}
              onCutCapture={(event) => handleCopyCut(event, true)}
            />
            {(isEmpty || keepsOfferSpace) && contextRecords.size === 0 && placeholder ? (
              <div
                data-composer-placeholder=""
                dir="auto"
                className={cn(
                  "pointer-events-none relative col-start-1 row-start-1 select-none text-start leading-relaxed wrap-break-word text-placeholder",
                  placeholderClassName,
                  keepsOfferSpace && "invisible",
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
function selectMarkdownOffset(
  editor: TiptapEditor,
  source: string,
  offset: number,
  end = offset,
): void {
  for (let pass = 0; pass < 2; pass += 1) {
    const map = serializeEditorDoc(editor.state.doc);
    const position = (at: number) =>
      flatToPm(map, markdownToFlat(map, serializedMarkdownOffset(source, map.value, at)));
    const from = position(offset);
    const to = offset === end ? from : position(end);
    const { selection } = editor.state;
    if (pass > 0 && selection.from === from && selection.to === to) return;
    editor.commands.setTextSelection({ from, to });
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

function isTextNode(node: ChildNode | null): node is Text {
  return node?.nodeType === 3;
}

function caretLineRect(range: Range, edge: "start" | "end"): DOMRect | null {
  const collapsedRects = Array.from(range.getClientRects()).filter((rect) => rect.height > 0);
  const collapsedRect = edge === "start" ? collapsedRects.at(-1) : collapsedRects[0];
  if (collapsedRect) return collapsedRect;

  const container = range.startContainer;
  const ownerDocument = container.ownerDocument ?? document;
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
    const probeRange = ownerDocument.createRange();
    probeRange.setStart(textNode, probeStart);
    probeRange.setEnd(textNode, probeStart + 1);
    const probeRect = Array.from(probeRange.getClientRects()).find((rect) => rect.height > 0);
    if (probeRect) return probeRect;
    const boundingRect = probeRange.getBoundingClientRect();
    return boundingRect.height > 0 ? boundingRect : null;
  }

  if (!isElementOfAnyWindow(container)) return null;
  const neighbour =
    container.childNodes[Math.max(0, range.startOffset - 1)] ??
    container.childNodes[range.startOffset] ??
    null;
  if (isElementOfAnyWindow(neighbour)) {
    const neighbourRect = neighbour.getBoundingClientRect();
    if (neighbourRect.height > 0) return neighbourRect;
  } else if (isTextNode(neighbour) && neighbour.data.length > 0) {
    const isBeforeCaret = neighbour === container.childNodes[range.startOffset - 1];
    const probeStart = isBeforeCaret ? neighbour.data.length - 1 : 0;
    const probeRange = ownerDocument.createRange();
    probeRange.setStart(neighbour, probeStart);
    probeRange.setEnd(neighbour, probeStart + 1);
    const probeRect = Array.from(probeRange.getClientRects()).find((rect) => rect.height > 0);
    if (probeRect) return probeRect;
  }
  const containerRect = container.getBoundingClientRect();
  return containerRect.height > 0 ? containerRect : null;
}
