import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { fileAttachmentTooLargeMessage } from "@t3tools/client-runtime/state/attachments";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import {
  threadCanSteer,
  threadSupportsProviderHandoff,
} from "@t3tools/client-runtime/state/thread-workflows";
import {
  AuthOrchestrationOperateScope,
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ChatAttachment,
  type EnvironmentId,
  type ModelSelection,
  type ProviderInstanceId,
  type ScopedThreadRef,
  type UploadChatAttachment,
} from "@t3tools/contracts";
import {
  createModelSelection,
  formatModelSlugName,
  normalizeSelectionOptions,
} from "@t3tools/shared/model";
import { msg, useGT, useMessages } from "gt-react";
import {
  ArrowUpIcon,
  ChevronDownIcon,
  FileIcon,
  ImageIcon,
  PaperclipIcon,
  RotateCwIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import {
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import {
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
} from "../../composerDraftStore";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import type { MessageResolver } from "../../i18n/messages";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  readAttachmentUpload,
  refreshExpiredAttachmentUploads,
  releaseAttachmentUpload,
  retryAttachmentUpload,
  startAttachmentUpload,
  useAttachmentUploadStore,
} from "../../lib/attachmentUploadQueue";
import { readFileAsDataUrl } from "../../lib/imageCompression";
import { isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
import { cn, newMessageId } from "../../lib/utils";
import { getAppModelOptionsForInstance } from "../../modelSelection";
import { isProviderInstancePickerReady, providerInstanceEntriesFor } from "../../providerInstances";
import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { readPreparedConnection, useEnvironmentScope } from "../../state/session";
import { startComposerTurn, threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import {
  clipboardHtmlImageContent,
  environmentFileAttachmentBytes,
  normalizeComposerImageFileMimeType,
  shouldHandleComposerAttachmentPaste,
} from "../chat/composerAttachmentFiles";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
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
import type {
  FloatingBotAttachmentChip,
  FloatingBotOptimisticMessage,
} from "./floatingBotTimeline";

type LocalAttachment = ComposerImageAttachment | ComposerFileAttachment;

const MAX_TEXTAREA_HEIGHT_PX = 108;
const EMPTY_PROVIDERS: ReadonlyArray<never> = [];

function createAttachmentId(): string {
  return `fb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function modelSelectionKey(selection: ModelSelection): string {
  return `${selection.instanceId}::${selection.model}`;
}

type PreparedWireAttachmentsResult =
  | {
      readonly ok: true;
      readonly attachments: ReadonlyArray<ChatAttachment | UploadChatAttachment>;
    }
  | { readonly ok: false; readonly error: string };

async function prepareFloatingBotWireAttachments(input: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<LocalAttachment>;
  readonly supportsUploads: boolean;
  readonly resolve: MessageResolver;
}): Promise<PreparedWireAttachmentsResult> {
  if (input.attachments.length === 0) return { ok: true, attachments: [] };
  try {
    if (input.supportsUploads) {
      const ids = input.attachments.map((item) => item.id);
      for (const item of input.attachments) {
        const existing = readAttachmentUpload(item.id);
        if (existing?.status === "failed") {
          retryAttachmentUpload({ environmentId: input.environmentId, image: item });
        } else {
          startAttachmentUpload({ environmentId: input.environmentId, image: item });
        }
      }
      await awaitAttachmentUploads(ids);
      await refreshExpiredAttachmentUploads({
        environmentId: input.environmentId,
        images: input.attachments,
      });
      const uploaded = getUploadedAttachments({
        environmentId: input.environmentId,
        images: input.attachments,
      });
      if (uploaded === null) {
        return {
          ok: false,
          error: input.resolve(msg("Could not upload attachment")),
        };
      }
      return { ok: true, attachments: uploaded };
    }

    const inlineImages: UploadChatAttachment[] = [];
    for (const item of input.attachments) {
      if (item.type !== "image") continue;
      const dataUrl = await readFileAsDataUrl(item.file);
      inlineImages.push({
        type: "image",
        name: item.name,
        mimeType: item.mimeType,
        sizeBytes: item.sizeBytes,
        dataUrl,
      });
    }
    return { ok: true, attachments: inlineImages };
  } catch (error) {
    return {
      ok: false,
      error:
        thrownErrorMessage(error, input.resolve) ??
        input.resolve(msg("Could not upload attachment")),
    };
  }
}

export function FloatingBotComposer({
  threadRef,
  status,
  textareaRef,
  onOptimisticMessage,
  onRemoveOptimisticMessage,
  onFilePickerActiveChange,
  onError,
  onGeometryChange,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ThreadListStatus | null;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly onOptimisticMessage: (threadKey: string, message: FloatingBotOptimisticMessage) => void;
  readonly onRemoveOptimisticMessage: (threadKey: string, messageId: string) => void;
  readonly onFilePickerActiveChange: (active: boolean) => void;
  readonly onError: (message: string) => void;
  readonly onGeometryChange: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const ownerWindow = useOwnerWindow();
  const threadKey = scopedThreadKey(threadRef);
  const shell = useQuietThreadShell(threadRef);
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(threadRef.environmentId));
  const providers = useEnvironmentProviders().get(threadRef.environmentId) ?? EMPTY_PROVIDERS;
  const settings = useEnvironmentSettings(threadRef.environmentId);
  const uploadsById = useAttachmentUploadStore((store) => store.uploadsByImageId);

  const prompt = useComposerDraftStore((store) => store.draftsByThreadKey[threadKey]?.prompt ?? "");
  const setDraftPrompt = useComposerDraftStore((store) => store.setPrompt);

  const startThreadTurn = useOrchestrationCommand(startComposerTurn, { reportFailure: false });
  const interruptTurn = useOrchestrationCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const setModelSelection = useOrchestrationCommand(threadEnvironment.setModelSelection, {
    reportFailure: false,
  });

  const fileInputRef = useRef<HTMLInputElement>(null);
  const modelSwitchSeqRef = useRef(0);
  const [attachments, setAttachments] = useState<ReadonlyArray<LocalAttachment>>([]);
  const [sending, setSending] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [pendingModel, setPendingModel] = useState<ModelSelection | null>(null);

  const attachmentsRef = useRef(attachments);
  const mountedRef = useRef(true);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mounted local attachments for object URL and upload cleanup on unmount or thread switch
  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the native file-picker blur guard when the OS dialog cancels, returns focus, or unmounts
  useEffect(() => {
    const inputEl = fileInputRef.current;
    const clearPickerGuard = () => onFilePickerActiveChange(false);
    inputEl?.addEventListener("cancel", clearPickerGuard);
    ownerWindow.addEventListener("focus", clearPickerGuard);
    return () => {
      inputEl?.removeEventListener("cancel", clearPickerGuard);
      ownerWindow.removeEventListener("focus", clearPickerGuard);
      onFilePickerActiveChange(false);
    };
  }, [ownerWindow, onFilePickerActiveChange]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revokes staged preview object URLs and cancels held uploads on unmount without deleting attachments already sent to startThreadTurn
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const item of attachmentsRef.current) {
        if (item.type === "image") URL.revokeObjectURL(item.previewUrl);
        releaseAttachmentUpload(item.id);
      }
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- auto-grows the detached textarea height to match multi-line drafts and syncs native glass bounds
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (el === null) return;
    if (prompt.length === 0) {
      el.style.height = "";
      el.style.overflowY = "hidden";
    } else {
      el.style.height = "auto";
      const contentHeight = el.scrollHeight;
      el.style.height = `${Math.min(MAX_TEXTAREA_HEIGHT_PX, contentHeight)}px`;
      // A scrollbar only once the draft outgrows the tallest composer, never on a short one.
      el.style.overflowY = contentHeight > MAX_TEXTAREA_HEIGHT_PX ? "auto" : "hidden";
    }
    if (attachments.length >= 0) {
      onGeometryChange();
    }
  }, [prompt, attachments.length, textareaRef, onGeometryChange]);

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

  const maxUploadBytes = environmentFileAttachmentBytes(
    serverConfig,
    readPreparedConnection(threadRef.environmentId),
  );
  const supportsUploads = maxUploadBytes !== null && maxUploadBytes > 0;

  const isWorking = status === "working" || status === "preparing";
  const activeRunId =
    projection?.runs.find(
      (run) => run.status === "running" || run.status === "queued" || run.status === "waiting",
    )?.id ?? null;
  const hasInterruptibleRun = isWorking || status === "waiting" || activeRunId !== null;
  const canSteer =
    projection !== null &&
    threadCanSteer(projection, {
      compactCommandIsActive: false,
      compactionRunning: false,
      activeRunId,
    });
  const hasPayload = prompt.trim().length > 0 || attachments.length > 0;
  const showStopButton = hasInterruptibleRun && !hasPayload;

  const ingestFiles = (fileList: FileList | ReadonlyArray<File>) => {
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;
    const remainingSlots = Math.max(0, PROVIDER_SEND_TURN_MAX_ATTACHMENTS - attachments.length);
    if (remainingSlots === 0) {
      onError(
        m(
          msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files per message.`,
        ),
      );
      return;
    }

    const added: LocalAttachment[] = [];
    for (const rawFile of incoming) {
      if (added.length >= remainingSlots) {
        onError(
          m(
            msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files per message.`,
          ),
        );
        break;
      }
      const normalized = normalizeComposerImageFileMimeType(rawFile);
      const mimeType = normalized.type || "application/octet-stream";
      const isImage = isProviderSendTurnSupportedImageMimeType(mimeType);
      const id = createAttachmentId();
      if (isImage) {
        const imageLimit =
          supportsUploads && maxUploadBytes !== null
            ? Math.min(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, maxUploadBytes)
            : PROVIDER_SEND_TURN_MAX_IMAGE_BYTES;
        if (normalized.size > imageLimit) {
          onError(fileAttachmentTooLargeMessage(normalized.name || "image", imageLimit, m));
          continue;
        }
        const attachment: ComposerImageAttachment = {
          type: "image",
          id,
          name: normalized.name || "image.png",
          mimeType,
          sizeBytes: normalized.size,
          previewUrl: URL.createObjectURL(normalized),
          file: normalized,
        };
        added.push(attachment);
        if (supportsUploads) {
          startAttachmentUpload({ environmentId: threadRef.environmentId, image: attachment });
        }
      } else if (supportsUploads && maxUploadBytes !== null) {
        if (normalized.size > maxUploadBytes) {
          onError(fileAttachmentTooLargeMessage(normalized.name || "file", maxUploadBytes, m));
          continue;
        }
        const attachment: ComposerFileAttachment = {
          type: "file",
          id,
          name: normalized.name || "file",
          mimeType,
          sizeBytes: normalized.size,
          file: normalized,
        };
        added.push(attachment);
        startAttachmentUpload({ environmentId: threadRef.environmentId, image: attachment });
      } else {
        onError(m(msg("File attachments are not supported on this machine")));
      }
    }
    if (added.length > 0) {
      setAttachments((current) => [...current, ...added]);
    }
  };

  const removeAttachment = (attachmentId: string) => {
    setAttachments((current) => {
      const target = current.find((item) => item.id === attachmentId);
      if (target?.type === "image") URL.revokeObjectURL(target.previewUrl);
      releaseAttachmentUpload(attachmentId);
      return current.filter((item) => item.id !== attachmentId);
    });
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
        environmentId: threadRef.environmentId,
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
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const detail = thrownErrorMessage(squashAtomCommandFailure(result), m);
      onError(detail ?? m(msg("Could not stop response")));
    }
  };

  const handleSend = async () => {
    if (sending || !canOperate || shell === null) return;
    const sentPrompt = prompt;
    const trimmed = sentPrompt.trim();
    const pendingAttachments = attachments;
    if (trimmed.length === 0 && pendingAttachments.length === 0) return;

    setSending(true);
    const prepared = await prepareFloatingBotWireAttachments({
      environmentId: threadRef.environmentId,
      attachments: pendingAttachments,
      supportsUploads,
      resolve: m,
    });
    if (!mountedRef.current) return;
    if (!prepared.ok) {
      setSending(false);
      onError(prepared.error);
      return;
    }

    const messageId = newMessageId();
    const chips: FloatingBotAttachmentChip[] = pendingAttachments.map((item) => ({
      id: item.id,
      name: item.name,
      kind: item.type,
    }));
    onOptimisticMessage(threadKey, {
      id: messageId,
      text: trimmed,
      attachments: chips,
      createdAt: new Date().toISOString(),
    });

    const sentAttachmentIds = new Set(pendingAttachments.map((item) => item.id));
    if (
      (useComposerDraftStore.getState().draftsByThreadKey[threadKey]?.prompt ?? "") === sentPrompt
    ) {
      setDraftPrompt(threadRef, "");
    }
    if (pendingAttachments.length > 0) {
      setAttachments((current) => current.filter((item) => !sentAttachmentIds.has(item.id)));
    }

    const result = await startThreadTurn({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        message: {
          messageId,
          role: "user",
          text: trimmed,
          attachments: prepared.attachments,
        },
        ...(activeModelSelection !== null ? { modelSelection: activeModelSelection } : {}),
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
        dispatchMode: isWorking && canSteer ? "steer" : "auto",
      },
    });

    if (mountedRef.current) setSending(false);

    if (result._tag === "Success") {
      if (mountedRef.current) setPendingModel(null);
      for (const item of pendingAttachments) {
        if (item.type === "image") URL.revokeObjectURL(item.previewUrl);
        releaseAttachmentUpload(item.id);
      }
      return;
    }

    onRemoveOptimisticMessage(threadKey, messageId);
    if (!mountedRef.current) {
      for (const item of pendingAttachments) {
        if (item.type === "image") URL.revokeObjectURL(item.previewUrl);
        releaseAttachmentUpload(item.id);
      }
      return;
    }
    const currentDraft =
      useComposerDraftStore.getState().draftsByThreadKey[threadKey]?.prompt ?? "";
    if (currentDraft.length === 0) {
      setDraftPrompt(threadRef, sentPrompt);
    }
    if (pendingAttachments.length > 0) {
      setAttachments((current) => [...pendingAttachments, ...current]);
    }
    if (!isAtomCommandInterrupted(result)) {
      const detail = thrownErrorMessage(squashAtomCommandFailure(result), m);
      onError(detail ?? m(msg("Could not send message")));
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      event.preventDefault();
      if (hasPayload) void handleSend();
    }
  };

  const handlePaste = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    if (sending) return;
    const clipboardData = event.clipboardData;
    const files = clipboardData ? Array.from(clipboardData.files) : [];
    if (files.length === 0) return;
    const plainText = clipboardData?.getData("text/plain") ?? "";
    const html = clipboardData?.getData("text/html") ?? "";
    const htmlIsOnlyImage = clipboardHtmlImageContent(html) === "only-image";
    if (shouldHandleComposerAttachmentPaste({ files, plainText, htmlIsOnlyImage })) {
      event.preventDefault();
      ingestFiles(files);
    }
  };

  const handleDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    if (sending) return;
    if (event.dataTransfer.types.includes("Files")) {
      event.preventDefault();
      if (!dragOver) setDragOver(true);
    }
  };

  const handleDragLeave = (event: ReactDragEvent<HTMLDivElement>) => {
    const related = isElementOfAnyWindow(event.relatedTarget) ? event.relatedTarget : null;
    if (related !== null && event.currentTarget.contains(related)) return;
    setDragOver(false);
  };

  const handleDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragOver(false);
    if (!sending && event.dataTransfer.files.length > 0) {
      ingestFiles(event.dataTransfer.files);
    }
  };

  const openFilePicker = () => {
    onFilePickerActiveChange(true);
    fileInputRef.current?.click();
  };

  const selectedModelValue =
    activeModelSelection !== null ? modelSelectionKey(activeModelSelection) : "";

  return (
    <div
      data-slot="floating-bot-composer"
      data-floating-glass-rect="composer"
      data-floating-glass-radius="20"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={cn(
        "floating-bot-glass-island pointer-events-auto flex shrink-0 flex-col gap-1.5 rounded-3xl px-2.5 py-2 transition-colors",
        dragOver && "ring-1 ring-primary",
      )}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(event) => {
          onFilePickerActiveChange(false);
          if (event.target.files) ingestFiles(event.target.files);
          event.target.value = "";
        }}
      />

      {attachments.length > 0 ? (
        <div className="flex flex-wrap gap-1 px-0.5">
          {attachments.map((item) => {
            const upload = uploadsById[item.id];
            const isUploading = upload?.status === "uploading";
            const isFailed = upload?.status === "failed";
            return (
              <span
                key={item.id}
                className={cn(
                  "inline-flex max-w-44 items-center gap-1 rounded-full border py-0.5 pr-1 pl-1.5 text-3xs",
                  isFailed
                    ? "border-error/45 bg-error/12 text-error-foreground"
                    : "border-foreground/12 bg-foreground/8 text-foreground",
                )}
              >
                {isUploading ? (
                  <Spinner size="xs" tone="muted" />
                ) : item.type === "image" ? (
                  <ImageIcon aria-hidden className="size-2.5 shrink-0 text-muted-foreground" />
                ) : (
                  <FileIcon aria-hidden className="size-2.5 shrink-0 text-muted-foreground" />
                )}
                <span className="truncate">{item.name}</span>
                {isFailed ? (
                  <button
                    type="button"
                    aria-label={gt`Retry upload`}
                    onClick={() =>
                      retryAttachmentUpload({ environmentId: threadRef.environmentId, image: item })
                    }
                    className="inline-flex size-3.5 shrink-0 cursor-pointer items-center justify-center rounded-full text-error-foreground hover:bg-error/20"
                  >
                    <RotateCwIcon className="size-2.5" />
                  </button>
                ) : null}
                <button
                  type="button"
                  aria-label={gt`Remove attachment`}
                  onClick={() => removeAttachment(item.id)}
                  className="inline-flex size-3.5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-foreground/15 hover:text-foreground"
                >
                  <XIcon className="size-2.5" />
                </button>
              </span>
            );
          })}
        </div>
      ) : null}

      {/* The controls sit in bands as tall as one line of the input, so they line up with its
          text whatever their own height, and stay on the last line of a longer draft. */}
      <div className="flex items-end gap-1.5">
        <div className="flex h-7 shrink-0 items-center">
          <Button
            size="icon-xs"
            variant="ghost"
            type="button"
            disabled={!canOperate || sending}
            aria-label={gt`Attach files`}
            onClick={openFilePicker}
          >
            <PaperclipIcon />
          </Button>
        </div>

        <textarea
          ref={textareaRef}
          rows={1}
          value={prompt}
          disabled={!canOperate || shell === null}
          data-testid="floating-bot-composer-input"
          aria-label={gt`Message Bot`}
          placeholder={isWorking ? gt`Steer or follow up…` : gt`Ask Bot anything…`}
          onChange={(event) => setDraftPrompt(threadRef, event.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          className="min-h-7 max-h-27 min-w-0 flex-1 resize-none bg-transparent py-1.5 text-xs leading-4 text-foreground placeholder:text-muted-foreground focus:outline-none"
        />

        <div className="flex h-7 shrink-0 items-center gap-1.5">
          {visibleInstanceEntries.length > 0 ? (
            <Menu>
              <MenuTrigger
                disabled={!canOperate || sending}
                render={<Button size="xs" variant="ghost" className="max-w-28 shrink-0" />}
              >
                <span className="truncate text-3xs text-muted-foreground">{activeModelLabel}</span>
                <ChevronDownIcon aria-hidden className="size-2.5 shrink-0 text-muted-foreground" />
              </MenuTrigger>
              <MenuPopup side="top" align="end" className="max-h-72 max-w-[340px] overflow-y-auto">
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
              disabled={!canOperate || sending || !hasPayload}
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
      </div>
    </div>
  );
}
