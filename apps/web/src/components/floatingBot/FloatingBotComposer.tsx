import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { ComposerAttachmentInsertion } from "@t3tools/client-runtime/composer-editor/attachment-insertion";
import {
  type ComposerContextReference,
  collectInlineContextIds,
  inlineContextReferenceReplacement,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { resolveBotComposerSendState } from "@t3tools/client-runtime/state/bot";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { threadSupportsProviderHandoff } from "@t3tools/client-runtime/state/thread-workflows";
import {
  AuthOrchestrationOperateScope,
  type ModelSelection,
  type ProviderInstanceId,
  type ScopedThreadRef,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import {
  createModelSelection,
  formatModelSlugName,
  normalizeSelectionOptions,
} from "@t3tools/shared/model";
import { msg, useGT, useMessages } from "gt-react";
import { ArrowUpIcon, ChevronDownIcon, PaperclipIcon, SquareIcon } from "lucide-react";
import {
  type DragEvent as ReactDragEvent,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

import { collapseExpandedComposerCursor } from "../../composer-logic";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  composerFileNeedsReattach,
  composerTargetKey,
  useComposerDraftStore,
  useComposerThreadDraft,
} from "../../composerDraftStore";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useTheme } from "../../hooks/useTheme";
import {
  readAttachmentUpload,
  releaseAttachmentUpload,
  releaseDraftAttachment,
  releaseDraftAttachments,
  retryAttachmentUpload,
  startAttachmentUpload,
  useAttachmentUploadStore,
} from "../../lib/attachmentUploadQueue";
import { buildMessageContext } from "../../lib/composerContextRecords";
import { observeResize } from "../../lib/observeResize";
import { isElementOfAnyWindow } from "../../lib/ownerWindow";
import { filterTerminalContextsWithText } from "../../lib/terminalContext";
import { cn, newMessageId } from "../../lib/utils";
import { getAppModelOptionsForInstance } from "../../modelSelection";
import { isProviderInstancePickerReady, providerInstanceEntriesFor } from "../../providerInstances";
import type { PendingUserInput } from "../../session-logic";
import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { readPreparedConnection, useEnvironmentScope } from "../../state/session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  startComposerTurn,
  threadEnvironment,
} from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { isVideoAttachment, type ChatFileAttachment } from "../../types";
import {
  boundAttachmentIds,
  optimisticMessageAttachments,
  snapshotComposerSend,
  withMessageContext,
} from "../ChatView.logic";
import {
  ComposerContextActionsContext,
  composerContextRecordsFromDraft,
} from "../composerContextPresentation";
import {
  type ComposerPromptEditorHandle,
  type ComposerPromptEditorProps,
  ComposerPromptEditorTiptap,
} from "../ComposerPromptEditorTiptap";
import { prepareTurnAttachments, restoreComposerDraft } from "../chat/chatViewSend";
import {
  clipboardHtmlImageContent,
  clipboardImageNotReady,
  composerOtherFilesForPresentation,
  environmentFileAttachmentBytes,
  fileAttachmentCapabilityBlockReason,
  fileAttachmentStagingLimit,
  imagesToAttachBesidePastedText,
  isPreviewableComposerVideo,
  shouldHandleComposerAttachmentPaste,
} from "../chat/composerAttachmentFiles";
import {
  ComposerAttachInput,
  ComposerAttachmentFileList,
  ComposerAttachmentMediaRow,
  ComposerFilePreviewDialog,
} from "../chat/ComposerAttachmentStrip";
import {
  reconcileAttachmentContextReferences,
  useRetainedContextPayloads,
} from "../chat/composerContextUndo";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "../chat/ExpandedImagePreview";
import {
  countPreparingComposerImages,
  usePreparingComposerImages,
} from "../chat/preparingComposerImages";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { useComposerAttachmentIntake } from "../chat/useComposerAttachmentIntake";
import { useDraftAttachmentSync } from "../chat/useDraftAttachmentSync";
import { splitTransferredFiles } from "../chat/workspaceFileDrop";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Spinner } from "../ui/spinner";
import {
  FLOATING_BOT_DOCK_DRAG_CLASS,
  FLOATING_BOT_DOCK_SELECTOR,
  type FloatingBotDockDragHandlers,
} from "./FloatingBotDock";
import type { FloatingBotOptimisticMessage } from "./floatingBotTimeline";

const EMPTY_PROVIDERS: ReadonlyArray<never> = [];
const EMPTY_OPTIMISTIC_MESSAGES: ReadonlyArray<FloatingBotOptimisticMessage> = [];
const NO_SKILLS: ReadonlyArray<ServerProviderSkill> = [];
const NO_PENDING_USER_INPUTS: ReadonlyArray<PendingUserInput> = [];
const NO_IDS: ReadonlyArray<string> = [];
const NO_SNAP_SHOT_ANIMATIONS: ReadonlyArray<never> = [];
const NOT_REVERTING_CHECKPOINT: RefObject<boolean> = { current: false };

function ignoreContextAction(): void {}

function modelSelectionKey(selection: ModelSelection): string {
  return `${selection.instanceId}::${selection.model}`;
}

export function FloatingBotComposer({
  threadRef,
  status,
  optimisticMessages = EMPTY_OPTIMISTIC_MESSAGES,
  editorRef,
  draggable,
  dragHandlers,
  menu,
  workToggle,
  closeButton,
  onOptimisticMessage,
  onRemoveOptimisticMessage,
  onExpandImage,
  onOpenFile,
  onError,
  onGeometryChange,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ThreadListStatus | null;
  readonly optimisticMessages?: ReadonlyArray<FloatingBotOptimisticMessage>;
  readonly editorRef: RefObject<ComposerPromptEditorHandle | null>;
  readonly draggable: boolean;
  readonly dragHandlers: FloatingBotDockDragHandlers;
  readonly menu: ReactNode;
  readonly workToggle?: ReactNode;
  readonly closeButton: ReactNode;
  readonly onOptimisticMessage: (threadKey: string, message: FloatingBotOptimisticMessage) => void;
  readonly onRemoveOptimisticMessage: (threadKey: string, messageId: string) => void;
  readonly onExpandImage: (preview: ExpandedImagePreview) => void;
  readonly onOpenFile: (file: ChatFileAttachment) => void;
  readonly onError: (message: string) => void;
  readonly onGeometryChange: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const { resolvedTheme } = useTheme();
  const environmentId = threadRef.environmentId;
  const threadKey = scopedThreadKey(threadRef);
  // The host keys this composer by thread, so the first ref names its draft for good.
  const [draftTarget] = useState(threadRef);
  const draftTargetKey = composerTargetKey(draftTarget);
  const shell = useQuietThreadShell(threadRef);
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const providers = useEnvironmentProviders().get(environmentId) ?? EMPTY_PROVIDERS;
  const settings = useEnvironmentSettings(environmentId);
  const uploadsByImageId = useAttachmentUploadStore((store) => store.uploadsByImageId);

  // The draft the main window's composer shows for this thread: one text, one set of attachments.
  const draft = useComposerThreadDraft(draftTarget);
  const prompt = draft.prompt;
  const composerImages = draft.images;
  const composerFiles = draft.files;
  const setDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const addDraftImages = useComposerDraftStore((store) => store.addImages);
  const removeDraftImage = useComposerDraftStore((store) => store.removeImage);
  const addDraftFiles = useComposerDraftStore((store) => store.addFiles);
  const removeDraftFile = useComposerDraftStore((store) => store.removeFile);
  const addDraftPreviewAnnotation = useComposerDraftStore((store) => store.addPreviewAnnotation);
  const removeDraftPreviewAnnotation = useComposerDraftStore(
    (store) => store.removePreviewAnnotation,
  );
  const clearDraftContent = useComposerDraftStore((store) => store.clearComposerContent);
  const setDraftReplyTo = useComposerDraftStore((store) => store.setReplyTo);

  const startThreadTurn = useOrchestrationCommand(startComposerTurn, { reportFailure: false });
  const interruptTurn = useOrchestrationCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const setModelSelection = useOrchestrationCommand(threadEnvironment.setModelSelection, {
    reportFailure: false,
  });

  const islandRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const modelSwitchSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const promptRef = useRef(prompt);
  const composerImagesRef = useRef<ComposerImageAttachment[]>(composerImages);
  const composerFilesRef = useRef<ComposerFileAttachment[]>(composerFiles);
  const optimisticMessagesRef = useRef(optimisticMessages);
  const registryRef = useRef(registry);
  const shellRef = useRef(shell);
  const projectionRef = useRef(projection);
  const [cursor, setCursor] = useState(() => collapseExpandedComposerCursor(prompt, prompt.length));
  const [sending, setSending] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [pendingModel, setPendingModel] = useState<ModelSelection | null>(null);
  const [previewFileId, setPreviewFileId] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the prompt ref in step with the committed draft for the attachment intake's async handlers
  useEffect(() => {
    promptRef.current = prompt;
  }, [prompt]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the images ref in step with committed draft images for the attachment intake's async handlers
  useEffect(() => {
    composerImagesRef.current = composerImages;
  }, [composerImages]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the files ref in step with committed draft files for the attachment intake's async handlers
  useEffect(() => {
    composerFilesRef.current = composerFiles;
  }, [composerFiles]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps live registry and thread snapshots readable after async attachment preparation
  useEffect(() => {
    optimisticMessagesRef.current = optimisticMessages;
    registryRef.current = registry;
    shellRef.current = shell;
    projectionRef.current = projection;
  }, [optimisticMessages, registry, shell, projection]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lets a send that finishes after the panel closed skip its state updates
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-measures the native glass behind the dock whenever its text or attachment rows change its size
  useEffect(() => {
    const island = islandRef.current;
    return island === null ? undefined : observeResize(island, onGeometryChange);
  }, [onGeometryChange]);

  const attachmentUploadsCapabilityKnown = serverConfig !== null;
  const supportsAttachmentUploads = serverConfig !== null;
  const maxFileAttachmentBytes = environmentFileAttachmentBytes(
    serverConfig,
    readPreparedConnection(environmentId),
  );
  const fileStagingLimit = fileAttachmentStagingLimit({
    attachmentUploadsCapabilityKnown,
    supportsAttachmentUploads,
    maxFileAttachmentBytes,
  });
  useDraftAttachmentSync({
    attachmentUploadsCapabilityKnown,
    supportsAttachmentUploads,
    maxFileAttachmentBytes,
    canOperateThread: canOperate,
    environmentId,
    attachmentDraftTarget: draftTarget,
    composerImages,
    composerFiles,
  });

  const allPreparingImages = usePreparingComposerImages(draftTargetKey);
  const preparingImages = allPreparingImages.filter((image) => !image.hidden);
  const annotationImageIds = new Set(draft.previewAnnotations.map((annotation) => annotation.id));
  const standaloneImages = composerImages.filter((image) => !annotationImageIds.has(image.id));
  const inlineContextIds = new Set(collectInlineContextIds(prompt));
  const inlineFileIds = new Set(
    composerFiles
      .filter((file) => inlineContextIds.has(toKindScopedComposerContextId("file", file.id)))
      .map((file) => file.id),
  );
  const composerVideos = composerFiles.filter((file) =>
    isPreviewableComposerVideo(file, environmentId),
  );
  const composerOtherFiles = composerOtherFilesForPresentation(
    composerFiles,
    environmentId,
    inlineFileIds,
  );
  const previewFile = composerFiles.find((file) => file.id === previewFileId);
  const contextRecords = composerContextRecordsFromDraft({
    terminalContexts: draft.terminalContexts,
    reviewComments: draft.reviewComments,
    previewAnnotations: draft.previewAnnotations,
    threadContexts: draft.threadContexts,
    environmentContexts: draft.environmentContexts,
    images: composerImages,
    files: composerFiles,
    environmentId,
    uploadsByImageId,
  });
  const retainedContextPayloads = useRetainedContextPayloads(draftTargetKey);

  const activeModelSelection = pendingModel ?? shell?.modelSelection ?? null;
  const allInstanceEntries = providerInstanceEntriesFor(
    providers,
    settings,
    shell?.projectId ?? null,
  );
  const canSwitchProviderInstance = shell === null || threadSupportsProviderHandoff(projection);
  const visibleInstanceEntries = allInstanceEntries
    .filter((entry) => {
      if (!isProviderInstancePickerReady(entry)) return false;
      if (!canSwitchProviderInstance && shell !== null) {
        return entry.instanceId === shell.modelSelection.instanceId;
      }
      return true;
    })
    .map((entry) => ({
      ...entry,
      models: getAppModelOptionsForInstance(
        settings,
        entry,
        activeModelSelection?.instanceId === entry.instanceId ? activeModelSelection.model : null,
        { keepHiddenSelection: true },
      ),
    }))
    .filter((entry) => entry.models.length > 0);

  const activeInstanceEntry = allInstanceEntries.find(
    (entry) => entry.instanceId === activeModelSelection?.instanceId,
  );
  const activeModelMeta = activeInstanceEntry?.models.find(
    (model) => model.slug === activeModelSelection?.model,
  );
  const activeModelLabel =
    activeModelMeta !== undefined
      ? getTriggerDisplayModelName(activeModelMeta, activeInstanceEntry?.driverKind)
      : activeModelSelection !== null
        ? formatModelSlugName(activeModelSelection.model)
        : gt`Model`;

  const sendState = resolveBotComposerSendState({
    shell,
    projection,
    pendingMessages: optimisticMessages,
  });
  const isWorking = sendState.running;
  const hasInterruptibleRun =
    sendState.running || status === "waiting" || sendState.activeRunId !== null;
  const hasPayload =
    prompt.trim().length > 0 || composerImages.length > 0 || composerFiles.length > 0;
  const showStopButton = hasInterruptibleRun && !hasPayload && allPreparingImages.length === 0;
  const sendBlockReason =
    fileAttachmentCapabilityBlockReason(
      {
        files: composerFiles,
        environmentId,
        attachmentUploadsCapabilityKnown,
        supportsAttachmentUploads,
        maxFileAttachmentBytes,
      },
      m,
    ) ??
    (composerFiles.some(composerFileNeedsReattach)
      ? gt`Attach the interrupted file again or remove it`
      : null);

  const removeImageFromDraft = (imageId: string) => {
    releaseAttachmentUpload(imageId);
    removeDraftImage(draftTarget, imageId);
  };

  const removeFileFromDraft = (fileId: string) => {
    // Hydrated uploads use persisted attachment ids, not queue keys.
    const file = composerFilesRef.current.find((candidate) => candidate.id === fileId);
    if (file) {
      releaseDraftAttachment(file);
    } else {
      releaseAttachmentUpload(fileId);
    }
    removeDraftFile(draftTarget, fileId);
  };

  const insertAttachmentReferences = (
    references: ReadonlyArray<ComposerContextReference>,
    selection?: { start: number; end: number },
    pendingInsertion?: ComposerAttachmentInsertion,
    focus = true,
  ): boolean => {
    if (references.length === 0) return false;
    if (pendingInsertion?.insert(references)) return true;
    const current = promptRef.current;
    const range = selection ??
      editorRef.current?.readSelectionRange() ?? { start: current.length, end: current.length };
    const edit = inlineContextReferenceReplacement(current, range, references);
    const next = `${current.slice(0, edit.start)}${edit.text}${current.slice(edit.end)}`;
    promptRef.current = next;
    setDraftPrompt(draftTarget, next);
    setCursor(collapseExpandedComposerCursor(next, edit.start + edit.text.length));
    if (focus) editorRef.current?.focus();
    return true;
  };

  const countReservedAttachments = () => {
    const live = useComposerDraftStore.getState().getComposerDraft(draftTarget);
    return (
      (live?.images.length ?? 0) +
      (live?.files.length ?? 0) +
      countPreparingComposerImages(draftTargetKey)
    );
  };

  const { addComposerAttachments, removeComposerImage, foldPastedText } =
    useComposerAttachmentIntake({
      activeThreadId: threadRef.threadId,
      activePendingProgress: null,
      activePendingIsResponding: false,
      pendingUserInputs: NO_PENDING_USER_INPUTS,
      supportsQuestionAttachments: false,
      isLiteralPendingAnswer: false,
      projectSelectionRequired: false,
      questionAttachmentTarget: null,
      attachmentTargetKey: draftTargetKey,
      attachmentDraftTarget: draftTarget,
      fileStagingLimit,
      promptRef,
      composerImagesRef,
      composerFilesRef,
      composerEditorRef: editorRef,
      isRevertingCheckpointRef: NOT_REVERTING_CHECKPOINT,
      setThreadError: (_threadId, error) => {
        if (error !== null) onError(error);
      },
      countReservedAttachments,
      addComposerImage: (image) => addDraftImages(draftTarget, [image]),
      addComposerImagesToDraft: (images) => addDraftImages(draftTarget, images),
      addComposerFilesToDraft: (files, options) =>
        addDraftFiles(draftTarget, files, { ...options, appendReference: true }),
      removeComposerImageFromDraft: removeImageFromDraft,
      insertAttachmentReferences,
    });

  const handlePromptChange: ComposerPromptEditorProps["onChange"] = (
    nextPrompt,
    nextCursor,
    _expandedCursor,
    _cursorAdjacentToMention,
    contextIds,
    _textChanged,
    fromHistory = false,
  ) => {
    promptRef.current = nextPrompt;
    setDraftPrompt(draftTarget, nextPrompt);
    setCursor(nextCursor);
    if (contextIds.length === 0 && contextRecords.size === 0) return;
    // A file lives in its chip: deleting the chip removes the file, and undo brings both back.
    const changes = reconcileAttachmentContextReferences({
      referencedContextIds: new Set(contextIds),
      files: composerFiles,
      fromHistory,
      images: composerImages,
      previewAnnotations: draft.previewAnnotations,
      retained: retainedContextPayloads,
    });
    for (const annotationId of changes.annotationIdsToRemove) {
      removeDraftPreviewAnnotation(draftTarget, annotationId);
    }
    for (const restored of changes.annotationsToRestore) {
      if (restored.image) addDraftImages(draftTarget, [restored.image]);
      addDraftPreviewAnnotation(draftTarget, restored.annotation, { appendReference: false });
    }
    for (const fileId of changes.filesToRemove) {
      removeDraftFile(draftTarget, fileId);
    }
    if (changes.filesToRestore.length > 0) {
      addDraftFiles(draftTarget, changes.filesToRestore);
    }
  };

  const handleSelectModel = async (instanceId: ProviderInstanceId, modelSlug: string) => {
    const targetEntry = allInstanceEntries.find((entry) => entry.instanceId === instanceId);
    const targetModel = targetEntry?.models.find((model) => model.slug === modelSlug);
    const preservedOptions =
      targetEntry?.driverKind === activeInstanceEntry?.driverKind
        ? activeModelSelection?.options
        : undefined;
    const nextSelection = normalizeSelectionOptions(
      createModelSelection(instanceId, modelSlug, preservedOptions),
      targetEntry?.driverKind,
      targetModel?.capabilities,
    );
    const seq = ++modelSwitchSeqRef.current;
    setPendingModel(nextSelection);
    if (shell !== null && shell.modelSelection.instanceId === instanceId) {
      const result = await setModelSelection({
        environmentId,
        input: { threadId: threadRef.threadId, modelSelection: nextSelection },
      });
      if (seq !== modelSwitchSeqRef.current) return;
      if (result._tag === "Success") {
        setPendingModel(null);
      } else if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        setPendingModel(null);
        const detail = thrownErrorMessage(squashAtomCommandFailure(result), m);
        onError(detail ?? m(msg("Could not switch model")));
      }
    }
  };

  const handleInterrupt = async () => {
    if (!canOperate) return;
    const result = await interruptTurn({
      environmentId,
      input: { threadId: threadRef.threadId },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const detail = thrownErrorMessage(squashAtomCommandFailure(result), m);
      onError(detail ?? m(msg("Could not stop response")));
    }
  };

  const handleSend = async () => {
    if (sending || !canOperate || shell === null || allPreparingImages.length > 0) return;
    const live = useComposerDraftStore.getState().getComposerDraft(draftTarget);
    if (live === null) return;
    if (sendBlockReason !== null) {
      onError(sendBlockReason);
      return;
    }
    const snapshot = snapshotComposerSend({
      prompt: live.prompt,
      images: live.images,
      files: live.files,
      terminalContexts: live.terminalContexts,
      sendableTerminalContexts: filterTerminalContextsWithText(live.terminalContexts),
      previewAnnotations: live.previewAnnotations,
      reviewComments: live.reviewComments,
      threadContexts: live.threadContexts,
      environmentContexts: live.environmentContexts,
      replyTo: null,
    });
    if (snapshot.messageText.length === 0 && snapshot.attachments.length === 0) return;
    // Records bind attachments by the id each side knows: the local id for the optimistic bubble,
    // the upload id on the wire.
    const buildContext = (attachmentIds: ReadonlyArray<string>) =>
      buildMessageContext({
        terminalContexts: snapshot.terminalContexts,
        reviewComments: snapshot.reviewComments,
        previewAnnotations: snapshot.previewAnnotations,
        threadContexts: snapshot.threadContexts,
        environmentContexts: snapshot.environmentContexts,
        attachments: snapshot.attachments.map((attachment, index) => ({
          attachment,
          attachmentId: attachmentIds[index] ?? attachment.id,
        })),
      });

    setSending(true);
    if (supportsAttachmentUploads) {
      for (const attachment of snapshot.attachments) {
        const upload =
          readAttachmentUpload(attachment.id)?.status === "failed"
            ? retryAttachmentUpload
            : startAttachmentUpload;
        upload({ environmentId, image: attachment, draftTarget });
      }
    }
    const turnAttachments = prepareTurnAttachments({
      environmentId,
      attachments: snapshot.attachments,
      usesAttachmentUploads: supportsAttachmentUploads,
      draftTarget,
    }).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    const messageId = newMessageId();
    const optimisticContext = buildContext(snapshot.attachments.map((attachment) => attachment.id));
    onOptimisticMessage(threadKey, {
      id: messageId,
      text: snapshot.messageText,
      attachments: optimisticMessageAttachments(snapshot.attachments),
      ...(optimisticContext !== undefined ? { context: optimisticContext } : {}),
      createdAt: new Date().toISOString(),
    });
    clearDraftContent(draftTarget, { keepSavedUntil: turnAttachments });
    // A reply staged in the main window is not part of this message; it stays for the next one.
    if (live.replyTo !== null) setDraftReplyTo(draftTarget, live.replyTo);
    promptRef.current = "";
    setCursor(0);

    const prepared = await turnAttachments;
    const liveShell =
      registryRef.current.get(environmentThreadShells.threadShellAtom(threadRef)) ??
      shellRef.current ??
      shell;
    const liveProjection =
      registryRef.current.get(environmentThreadDetails.quietThreadAtom(threadRef))?.projection ??
      projectionRef.current;
    const liveSendState = resolveBotComposerSendState({
      shell: liveShell,
      projection: liveProjection,
      pendingMessages: optimisticMessagesRef.current.filter(
        (candidate) => candidate.id !== messageId,
      ),
    });
    const result = prepared.ok
      ? await startThreadTurn({
          environmentId,
          input: {
            threadId: threadRef.threadId,
            message: {
              messageId,
              role: "user",
              attachments: prepared.value,
              ...withMessageContext({
                text: snapshot.messageText || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
                context: buildContext(boundAttachmentIds(prepared.value, snapshot.attachments)),
              }),
            },
            ...(activeModelSelection !== null ? { modelSelection: activeModelSelection } : {}),
            runtimeMode: liveShell.runtimeMode,
            interactionMode: liveShell.interactionMode,
            dispatchMode: liveSendState.dispatchMode,
          },
        })
      : null;

    if (mountedRef.current) setSending(false);

    if (result?._tag === "Success") {
      if (mountedRef.current) setPendingModel(null);
      if (supportsAttachmentUploads) releaseDraftAttachments(snapshot.attachments);
      return;
    }

    // The draft takes fresh copies of the images, so the removed bubble can release its previews.
    restoreComposerDraft(draftTarget, snapshot);
    onRemoveOptimisticMessage(threadKey, messageId);
    if (result === null) {
      const detail = prepared.ok ? null : thrownErrorMessage(prepared.error, m);
      onError(detail ?? m(msg("Could not upload attachment")));
    } else if (!isAtomCommandInterrupted(result)) {
      const detail = thrownErrorMessage(squashAtomCommandFailure(result), m);
      onError(detail ?? m(msg("Could not send message")));
    }
  };

  const handleCommandKey = (key: string, event: KeyboardEvent) => {
    if (key !== "Enter" || event.isComposing || event.keyCode === 229) return false;
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
    if (hasPayload) void handleSend();
    return true;
  };

  const handlePaste: ComposerPromptEditorProps["onPaste"] = (event, readClipboard) => {
    const clipboardData = event.clipboardData;
    const claim = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    const { files, folders, unreadyImages } = splitTransferredFiles(clipboardData);
    if (clipboardImageNotReady({ types: clipboardData.types, files, folders, unreadyImages })) {
      onError(m(msg("The pasted image has not finished copying. Paste again in a moment.")));
      claim();
      return;
    }
    const plainText = clipboardData.getData("text/plain");
    const paste = readClipboard(false);
    // A copied draft brings its pictures and files as records; the clipboard's copies would repeat them.
    const pastedContextHasFiles = Boolean(
      paste.context?.records.some((record) => record.kind === "image" || record.kind === "file"),
    );
    const htmlImageContent =
      !pastedContextHasFiles && files.length > 0 && plainText.length > 0
        ? clipboardHtmlImageContent(clipboardData.getData("text/html"))
        : "none";
    if (
      !pastedContextHasFiles &&
      files.length > 0 &&
      !paste.context?.records.length &&
      shouldHandleComposerAttachmentPaste({
        files,
        plainText,
        htmlIsOnlyImage: htmlImageContent === "only-image",
      })
    ) {
      claim();
      void addComposerAttachments(files);
      return;
    }
    if (!pastedContextHasFiles) {
      const imagesBesideText = imagesToAttachBesidePastedText({
        files,
        plainText,
        htmlHasImageAndText: htmlImageContent === "image-and-text",
      });
      if (imagesBesideText.length > 0) void addComposerAttachments(imagesBesideText);
    }
    if (paste.context?.records.length) return;
    if (foldPastedText(paste.text, false)) claim();
  };

  const handleDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    if (!dragOver) setDragOver(true);
  };

  const handleDragLeave = (event: ReactDragEvent<HTMLDivElement>) => {
    const related = isElementOfAnyWindow(event.relatedTarget) ? event.relatedTarget : null;
    if (related !== null && event.currentTarget.contains(related)) return;
    setDragOver(false);
  };

  const handleDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    setDragOver(false);
    const { files } = splitTransferredFiles(event.dataTransfer);
    if (files.length > 0) void addComposerAttachments(files);
  };

  const expandDraftImage = useStableCallback((imageId: string) => {
    const preview = buildExpandedImagePreview(composerImages, imageId);
    if (preview) onExpandImage(preview);
  });
  const expandDraftVideo = useStableCallback((fileId: string) => {
    const file = composerFiles.find((candidate) => candidate.id === fileId);
    if (!file || !isVideoAttachment(file)) return;
    const preview = buildExpandedImagePreview([file], file.id);
    if (preview) onExpandImage(preview);
  });
  const retryFileUpload = useStableCallback((fileId: string) => {
    const file = composerFiles.find((candidate) => candidate.id === fileId);
    if (file) retryAttachmentUpload({ environmentId, image: file, draftTarget });
  });
  const contextActions = {
    environmentId,
    expandImage: expandDraftImage,
    expandVideo: expandDraftVideo,
    openFile: setPreviewFileId,
    ...(canOperate ? { retryFileUpload } : {}),
    openMention: ignoreContextAction,
    openPullRequest: ignoreContextAction,
  };

  const selectedModelValue =
    activeModelSelection !== null ? modelSelectionKey(activeModelSelection) : "";

  return (
    <ComposerContextActionsContext value={contextActions}>
      <div
        ref={islandRef}
        data-slot="floating-bot-composer"
        data-floating-glass-rect="composer"
        data-floating-glass-radius="20"
        {...dragHandlers}
        onDragOverCapture={handleDragOver}
        onDragLeave={handleDragLeave}
        onDropCapture={handleDrop}
        className={cn(
          // The dock may shrink: in a short panel its attachment strip scrolls, and the send row stays in view.
          "floating-bot-glass-island pointer-events-auto flex min-h-0 shrink flex-col gap-1 rounded-3xl px-2.5 py-2 transition-colors",
          draggable && FLOATING_BOT_DOCK_DRAG_CLASS,
          dragOver && "ring-1 ring-primary",
        )}
      >
        <ComposerAttachInput
          ref={fileInputRef}
          onPickFiles={(files) => void addComposerAttachments(files)}
        />

        {standaloneImages.length > 0 || preparingImages.length > 0 || composerVideos.length > 0 ? (
          // Two rows of tiles, then the strip scrolls: the feed above keeps its room.
          <div className="-mb-2 max-h-38 min-h-0 shrink overflow-y-auto px-0.5 pt-0.5">
            <ComposerAttachmentMediaRow
              images={composerImages}
              expandedImages={standaloneImages}
              preparingImages={preparingImages}
              videos={composerVideos}
              pendingSnapShotAnimations={NO_SNAP_SHOT_ANIMATIONS}
              pendingSnapShotIds={NO_IDS}
              uncommittedSnapShotIds={NO_IDS}
              nonPersistedImageIds={draft.nonPersistedImageIds}
              snapShotAnimations={false}
              supportsAttachmentUploads={supportsAttachmentUploads}
              maxFileAttachmentBytes={maxFileAttachmentBytes}
              environmentId={environmentId}
              attachmentDraftTarget={draftTarget}
              canOperateThread={canOperate}
              onExpandImage={onExpandImage}
              onFileOpen={onOpenFile}
              onRemoveImage={removeComposerImage}
              onRemoveFile={removeFileFromDraft}
            />
          </div>
        ) : null}
        {composerOtherFiles.length > 0 ? (
          <div className="-mb-2 shrink-0 px-1">
            <ComposerAttachmentFileList
              files={composerOtherFiles}
              resolvedTheme={resolvedTheme}
              supportsAttachmentUploads={supportsAttachmentUploads}
              maxFileAttachmentBytes={maxFileAttachmentBytes}
              fileStagingLimit={fileStagingLimit}
              environmentId={environmentId}
              attachmentDraftTarget={draftTarget}
              canOperateThread={canOperate}
              onPreviewFile={setPreviewFileId}
              onRemoveFile={removeFileFromDraft}
            />
          </div>
        ) : null}

        {/* No draftKey: the main window's composer keeps this draft's undo history under it. */}
        <ComposerPromptEditorTiptap
          editorRef={editorRef}
          value={prompt}
          cursor={cursor}
          contextRecords={contextRecords}
          skills={NO_SKILLS}
          disabled={!canOperate || shell === null}
          ariaLabel={gt`Message Bot`}
          placeholder={isWorking ? gt`Steer or follow up…` : gt`Ask Bot anything…`}
          containerClassName="shrink-0 px-1.5 py-1.5 text-xs"
          className="max-h-27 min-h-6 cursor-auto leading-4"
          placeholderClassName="leading-4"
          onChange={handlePromptChange}
          onCommandKeyDown={handleCommandKey}
          onPaste={handlePaste}
        />

        <div className="flex h-7 shrink-0 items-center gap-1.5">
          {closeButton}
          <Button
            size="icon-xs"
            variant="ghost"
            type="button"
            disabled={!canOperate}
            aria-label={gt`Attach files`}
            onClick={() => fileInputRef.current?.click()}
          >
            <PaperclipIcon />
          </Button>
          {menu}
          {visibleInstanceEntries.length > 0 ? (
            <Menu>
              <MenuTrigger
                disabled={!canOperate || sending}
                render={
                  <Button
                    ref={modelTriggerRef}
                    size="xs"
                    variant="ghost"
                    className="min-w-0 shrink"
                  />
                }
              >
                <span className="truncate text-2xs text-muted-foreground">{activeModelLabel}</span>
                <ChevronDownIcon aria-hidden className="size-2.5 shrink-0 text-muted-foreground" />
              </MenuTrigger>
              <MenuPopup
                side="top"
                align="start"
                anchor={() => modelTriggerRef.current?.closest(FLOATING_BOT_DOCK_SELECTOR) ?? null}
                className="max-h-72 max-w-[340px] overflow-y-auto"
              >
                <MenuRadioGroup
                  value={selectedModelValue}
                  onValueChange={(value: string) => {
                    const sep = value.indexOf("::");
                    if (sep <= 0) return;
                    const instanceId = value.slice(0, sep) as ProviderInstanceId;
                    const modelSlug = value.slice(sep + 2);
                    void handleSelectModel(instanceId, modelSlug);
                  }}
                >
                  {visibleInstanceEntries.map((entry, entryIndex) => (
                    <div key={entry.instanceId}>
                      {entryIndex > 0 ? <MenuSeparator /> : null}
                      <MenuGroup>
                        <MenuGroupLabel>{entry.displayName}</MenuGroupLabel>
                        {entry.models.map((model) => {
                          const value = `${entry.instanceId}::${model.slug}`;
                          return (
                            <MenuRadioItem key={value} value={value} closeOnClick>
                              <span className="flex min-w-0 flex-1 items-center gap-2">
                                <span className="flex-1 truncate text-xs">
                                  {getTriggerDisplayModelName(model, entry.driverKind)}
                                </span>
                                <MenuRadioItemIndicator />
                              </span>
                            </MenuRadioItem>
                          );
                        })}
                      </MenuGroup>
                    </div>
                  ))}
                </MenuRadioGroup>
              </MenuPopup>
            </Menu>
          ) : null}
          <div className="min-w-4 flex-1" aria-hidden />
          {workToggle}
          {showStopButton ? (
            <button
              type="button"
              disabled={!canOperate}
              aria-label={gt`Stop response`}
              onClick={() => void handleInterrupt()}
              className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full bg-foreground text-background transition-opacity hover:opacity-85 disabled:cursor-default disabled:opacity-30"
            >
              <SquareIcon aria-hidden className="size-2.5 fill-current" />
            </button>
          ) : (
            <button
              type="button"
              disabled={!canOperate || sending || !hasPayload || allPreparingImages.length > 0}
              aria-label={gt`Send message`}
              onClick={() => void handleSend()}
              className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full bg-foreground text-background transition-opacity hover:opacity-85 disabled:cursor-default disabled:opacity-30"
            >
              {sending ? (
                <Spinner size="xs" />
              ) : (
                <ArrowUpIcon aria-hidden className="size-3.5 stroke-2" />
              )}
            </button>
          )}
        </div>
        {previewFile ? (
          <ComposerFilePreviewDialog
            file={previewFile}
            onRemove={removeFileFromDraft}
            onPreviewFileIdChange={setPreviewFileId}
          />
        ) : null}
      </div>
    </ComposerContextActionsContext>
  );
}
