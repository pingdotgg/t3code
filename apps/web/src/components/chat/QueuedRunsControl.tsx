import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { deletePendingAttachmentUpload } from "@t3tools/client-runtime/state/attachments";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { canEditOutboxMessage } from "@t3tools/client-runtime/state/thread-outbox";
import {
  deriveThreadQueueWorkflowState,
  queuedRunMoves,
} from "@t3tools/client-runtime/state/thread-workflows";
import {
  assistantCitationsToPlainText,
  collectAssistantCitations,
} from "@t3tools/shared/assistantCitations";
import { collectModelMentionsOutsideCodeBlocks } from "@t3tools/client-runtime/composer-model-mentions";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import type { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment as ContractChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { KeybindingShortcut } from "@t3tools/contracts/keybindings";
import { parseGoalCommand } from "@t3tools/contracts/orchestrationV2";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { Link } from "@tanstack/react-router";
import {
  ArrowUpIcon,
  CalendarClockIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  Clock3Icon,
  MessagesSquareIcon,
  PencilIcon,
  RotateCwIcon,
  XIcon,
} from "lucide-react";
import * as DateTime from "effect/DateTime";
import { msg, T, useGT, useMessages, plural, part } from "gt-react";
import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useAssetUrls } from "../../assets/assetUrls";
import { attachmentEnvironment } from "../../state/attachments";
import {
  readWebOutboxBlob,
  removeWebOutboxMessage,
  retryWebOutboxMessage,
  webOutboxForThreadAtom,
  type WebQueuedAttachment,
  type WebQueuedThreadMessage,
} from "../../state/threadOutbox";
import { triggerWebThreadOutboxDrain } from "../../state/threadOutboxDelivery";
import { threadEnvironment } from "../../state/threads";
import { useQuietThreadProjection } from "../../state/entities";
import { useThreadTitle } from "../../state/threadTitles";
import { messageSenderReference, threadReferenceRef } from "@t3tools/client-runtime/thread-origin";
import { useAtomCommand } from "../../state/use-atom-command";
import { isImageAttachment, type ChatImageAttachment, type ChatMessage } from "../../types";
import { cn } from "~/lib/utils";
import { markdownProseDirection } from "~/textDirection";
import { trimMessageText } from "@t3tools/shared/model";
import { formatShortcutKeyParts, formatShortcutLabel } from "../../keybindings";
import { Button, InlineButton } from "../ui/button";
import { Kbd, KbdGroup } from "../ui/kbd";
import { toastManager } from "../ui/toast";

import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { AssistantCitationChip } from "./AssistantCitationChip";
import { GuestMessageName } from "./guestMessageStyle";
import { ModelMentionChip } from "./ModelMentionChip";
import { TimelineRowTimestamp } from "./TimelineRowParts";
import { FoldedMessageHeader, useScheduledTaskTitle } from "./TimelineUserMessageRow";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "./ExpandedImagePreview";

export interface EditQueuedRunRequest {
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly attachments: ReadonlyArray<ContractChatAttachment>;
}

// A longer queue shows its first messages and a button that shows the rest.
const QUEUE_VISIBLE_ROWS = 3;
export interface QueuedRunsControlHandle {
  steerNext: (repeat: boolean) => boolean;
  editLatest: (repeat: boolean) => boolean;
}

type ThreadQueueProjection = Parameters<typeof deriveThreadQueueWorkflowState>[0];

function queuedImageResources(projection: ThreadQueueProjection | undefined) {
  if (!projection) return [];
  return deriveThreadQueueWorkflowState(projection).queuedRuns.flatMap(({ attachments }) =>
    attachments.flatMap((attachment) =>
      isImageAttachment(attachment)
        ? [{ _tag: "attachment" as const, attachmentId: attachment.id }]
        : [],
    ),
  );
}

const EMPTY_BLOB_PREVIEW_URLS: ReadonlyMap<string, string> = new Map();

function useOfflineBlobPreviewUrls(
  visibleBlobKeys: ReadonlyArray<string>,
): ReadonlyMap<string, string> {
  const blobKeySignature = visibleBlobKeys.join("\u0000");
  const cacheRef = useRef<Map<string, string>>(new Map());
  const [urls, setUrls] = useState<ReadonlyMap<string, string>>(EMPTY_BLOB_PREVIEW_URLS);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads only visible IndexedDB blobs incrementally and revokes removed keys individually
  useEffect(() => {
    const cache = cacheRef.current;
    const wanted = new Set(blobKeySignature.length === 0 ? [] : blobKeySignature.split("\u0000"));
    let mutated = false;
    for (const [key, url] of cache) {
      if (!wanted.has(key)) {
        URL.revokeObjectURL(url);
        cache.delete(key);
        mutated = true;
      }
    }
    const missing = [...wanted].filter((key) => !cache.has(key));
    if (mutated && missing.length === 0) {
      setUrls(cache.size === 0 ? EMPTY_BLOB_PREVIEW_URLS : new Map(cache));
      return;
    }
    if (missing.length === 0) return;
    let cancelled = false;
    void Promise.all(
      missing.map(async (key) => {
        const blob = await readWebOutboxBlob(key).catch(() => null);
        return blob ? ([key, blob] as const) : null;
      }),
    ).then((entries) => {
      if (cancelled) return;
      let added = false;
      for (const entry of entries) {
        if (!entry || cache.has(entry[0])) continue;
        cache.set(entry[0], URL.createObjectURL(entry[1]));
        added = true;
      }
      if (added || mutated) {
        setUrls(cache.size === 0 ? EMPTY_BLOB_PREVIEW_URLS : new Map(cache));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [blobKeySignature]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revokes remaining cached object URLs on unmount
  useEffect(() => {
    const cache = cacheRef.current;
    return () => {
      for (const url of cache.values()) URL.revokeObjectURL(url);
      cache.clear();
    };
  }, []);

  return urls;
}

export function QueuedRunsControl({
  ref,
  ...props
}: {
  readonly ref?: Ref<QueuedRunsControlHandle>;
  readonly canOperateThread: boolean;
  readonly steerShortcut?: KeybindingShortcut | null;
  readonly editShortcutLabel?: string | null;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly optimisticMessages: ReadonlyArray<
    Pick<ChatMessage, "id" | "inputIntent" | "text" | "attachments">
  >;
  readonly editingRunId: RunId | null;
  readonly editingOfflineMessageId?: MessageId | null;
  readonly isSavingEdit?: boolean;
  readonly isSavingOfflineEdit?: boolean;
  /** Set while something else holds the composer, such as an open question. */
  readonly workspaceMissing?: boolean;
  readonly editBlockedReason: string | null;
  readonly onEditQueuedRun: (request: EditQueuedRunRequest) => void;
  readonly onCancelEdit: () => void;
  readonly onEditOfflineMessage?: (message: WebQueuedThreadMessage) => void;
  readonly onCancelOfflineEdit?: () => void;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const steerShortcutLabel = props.steerShortcut ? formatShortcutLabel(props.steerShortcut) : null;
  const steerShortcutKeyParts = props.steerShortcut
    ? formatShortcutKeyParts(props.steerShortcut)
    : null;
  const threadRef = scopeThreadRef(props.environmentId, props.threadId);
  const threadKey = scopedThreadKey(threadRef);
  const projection = useQuietThreadProjection(threadRef)?.projection;
  const offlineMessages = useAtomValue(webOutboxForThreadAtom(threadKey));
  const promote = useAtomCommand(threadEnvironment.promoteQueuedRun);
  const resume = useAtomCommand(threadEnvironment.resumeThreadQueue);
  const cancel = useAtomCommand(threadEnvironment.cancelQueuedRun);
  const reorder = useAtomCommand(threadEnvironment.reorderQueuedRun);
  const [showAll, setShowAll] = useState(false);
  const queueListId = useId();
  const [busyRunId, setBusyRunId] = useState<RunId | null>(null);
  const [busyOfflineMessageId, setBusyOfflineMessageId] = useState<MessageId | null>(null);
  const steerInFlightRef = useRef(false);
  // Only build acknowledged-message lookup when there are offline or optimistic rows to check.
  const needsAckLookup = offlineMessages.length > 0 || props.optimisticMessages.length > 0;
  const acknowledgedMessageIds = needsAckLookup
    ? new Set((projection?.messages ?? []).map((message) => message.id))
    : null;
  const offlineQueued = acknowledgedMessageIds
    ? offlineMessages.filter((message) => !acknowledgedMessageIds.has(message.messageId))
    : offlineMessages;
  const workflow = projection ? deriveThreadQueueWorkflowState(projection, messages) : null;
  const queued = workflow?.queuedRuns ?? [];
  const totalCountBeforeOptimistic = queued.length + offlineQueued.length;
  const visibleOfflineCount =
    showAll || totalCountBeforeOptimistic <= QUEUE_VISIBLE_ROWS
      ? offlineQueued.length
      : Math.max(0, QUEUE_VISIBLE_ROWS - 1 - queued.length);
  const visibleOfflineBlobKeys = offlineQueued
    .slice(0, visibleOfflineCount)
    .flatMap((message) =>
      message.attachments.flatMap((attachment) =>
        attachment.type === "image" && attachment.blobKey ? [attachment.blobKey] : [],
      ),
    );
  const offlineBlobUrls = useOfflineBlobPreviewUrls(visibleOfflineBlobKeys);
  const queuedImageAttachmentResources = queuedImageResources(projection);
  const queuedImageAttachmentUrls = useAssetUrls(
    props.environmentId,
    queuedImageAttachmentResources,
  );
  const activeRun = workflow?.activeRun ?? null;
  const canSendRun = (startsOwnTurn: boolean, stopBlocksPromotion = false) =>
    !props.workspaceMissing &&
    (workflow?.canSendNow === true ||
      (workflow?.canPromoteToSteer === true &&
        !stopBlocksPromotion &&
        (!startsOwnTurn || workflow.promoteSkipsCompaction === true)));
  const queuedImageUrlById = new Map(
    queuedImageAttachmentUrls.flatMap((url, index) => {
      const resource = queuedImageAttachmentResources[index];
      return url && resource ? [[resource.attachmentId, url] as const] : [];
    }),
  );
  const optimisticQueued = props.optimisticMessages.filter(
    (message) =>
      message.inputIntent === "queued_turn" && !(acknowledgedMessageIds?.has(message.id) ?? false),
  );
  const items = [
    ...queued.map(({ run, text, attachments, context, message }, serverIndex) => ({
      key: run.id,
      message,
      runId: run.id,
      messageId: run.userMessageId,
      startsOwnTurn: queued[serverIndex]!.startsOwnTurn,
      stopBlocksPromotion: queued[serverIndex]!.stopBlocksPromotion,
      serverIndex,
      text,
      // A guest's message keeps the guest's words; the owner can cancel it, not rewrite it.
      editable: context?.guest === undefined,
      attachments,
      thumbnails: attachments.filter(isImageAttachment).map<ChatImageAttachment>((attachment) => {
        const previewUrl = queuedImageUrlById.get(attachment.id);
        return {
          ...attachment,
          type: "image",
          ...(previewUrl ? { previewUrl } : {}),
        };
      }),
      pending: false,
      offlineEntry: null as WebQueuedThreadMessage | null,
      offlineAttachmentNames: [] as ReadonlyArray<string>,
    })),
    ...optimisticQueued.map((message) => ({
      key: message.id,
      message: undefined,
      runId: null,
      messageId: null,
      startsOwnTurn: false,
      stopBlocksPromotion: false,
      serverIndex: null,
      text: message.text,
      editable: true,
      attachments: [] as ReadonlyArray<ContractChatAttachment>,
      thumbnails: (message.attachments ?? []).filter(isImageAttachment),
      pending: true,
      offlineEntry: null as WebQueuedThreadMessage | null,
      offlineAttachmentNames: [] as ReadonlyArray<string>,
    })),
    ...offlineQueued.map((entry) => ({
      key: `offline:${entry.messageId}`,
      message: undefined,
      runId: null,
      messageId: entry.messageId,
      startsOwnTurn: false,
      stopBlocksPromotion: false,
      serverIndex: null,
      text: entry.draftText || entry.text,
      editable: canEditOutboxMessage(entry.status, entry.dispatchAttempted),
      attachments: [] as ReadonlyArray<ContractChatAttachment>,
      thumbnails: entry.attachments
        .filter((attachment): attachment is WebQueuedAttachment => attachment.type === "image")
        .map<ChatImageAttachment>((attachment) => {
          const previewUrl = attachment.blobKey
            ? offlineBlobUrls.get(attachment.blobKey)
            : undefined;
          return {
            type: "image",
            id: attachment.id,
            name: attachment.name,
            mimeType: attachment.mimeType,
            sizeBytes: attachment.sizeBytes,
            ...(attachment.imageSource ? { source: attachment.imageSource } : {}),
            ...(previewUrl ? { previewUrl } : {}),
          };
        }),
      pending: false,
      offlineEntry: entry,
      offlineAttachmentNames: entry.attachments
        .filter((attachment) => attachment.type === "file")
        .map((attachment) => attachment.name),
    })),
  ];

  const sendQueuedMessage = async (queuedRunId: RunId) => {
    const startsOwnTurn = queued.some(
      (entry) => entry.run.id === queuedRunId && entry.startsOwnTurn,
    );
    if (!canSendRun(startsOwnTurn) || steerInFlightRef.current) return;
    steerInFlightRef.current = true;
    setBusyRunId(queuedRunId);
    const result = workflow?.canSendNow
      ? await resume({
          environmentId: props.environmentId,
          input: { threadId: props.threadId, runId: queuedRunId },
        })
      : activeRun !== null
        ? await promote({
            environmentId: props.environmentId,
            input: { threadId: props.threadId, queuedRunId, targetRunId: activeRun.id },
          })
        : null;
    steerInFlightRef.current = false;
    setBusyRunId(null);
    if (result?._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: messages(msg("Could not send queued message")),
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, messages) ?? error.message)
            : messages(msg("An error occurred.")),
      });
    }
  };

  useImperativeHandle(ref, () => ({
    steerNext(repeat) {
      const next = queued[0];
      if (!next) return optimisticQueued.length > 0 || offlineQueued.length > 0;
      // Keep the chord whenever a queued head exists, even if blocked or being edited,
      // so it cannot fall through to submit the composer draft or insert a line break.
      if (
        next.run.id === props.editingRunId ||
        !canSendRun(next.startsOwnTurn, next.stopBlocksPromotion)
      ) {
        return true;
      }
      if (!repeat && busyRunId === null) void sendQueuedMessage(next.run.id);
      return true;
    },
    // Leave the key to caret navigation while editing.
    editLatest(repeat) {
      const anyEditActive =
        props.editingRunId !== null ||
        props.editingOfflineMessageId != null ||
        props.isSavingEdit === true ||
        props.isSavingOfflineEdit === true ||
        props.editBlockedReason !== null ||
        busyRunId !== null ||
        busyOfflineMessageId !== null;
      if (anyEditActive) return false;
      const latestOffline = offlineQueued.at(-1);
      if (latestOffline && props.onEditOfflineMessage) {
        if (!canEditOutboxMessage(latestOffline.status, latestOffline.dispatchAttempted)) {
          return false;
        }
        if (!repeat) {
          setShowAll(true);
          props.onEditOfflineMessage(latestOffline);
        }
        return true;
      }
      const latest = queued.at(-1);
      if (!latest || latest.context?.guest !== undefined) {
        return false;
      }
      if (!repeat) {
        setShowAll(true);
        props.onEditQueuedRun({
          runId: latest.run.id,
          messageId: latest.run.userMessageId,
          text: latest.text,
          attachments: latest.attachments,
        });
      }
      return true;
    },
  }));

  if (items.length === 0) return null;

  const remove = async (runId: RunId) => {
    setBusyRunId(runId);
    await cancel({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, runId },
    });
    setBusyRunId(null);
  };

  const retryOffline = async (messageId: MessageId) => {
    setBusyOfflineMessageId(messageId);
    const result = await settlePromise(() => retryWebOutboxMessage(messageId));
    setBusyOfflineMessageId(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title:
          thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
          messages(msg("Could not retry queued message.")),
      });
      return;
    }
    if (result.value) triggerWebThreadOutboxDrain(threadKey);
  };

  const removeOffline = async (messageId: MessageId) => {
    const entry = offlineQueued.find((candidate) => candidate.messageId === messageId);
    setBusyOfflineMessageId(messageId);
    const result = await settlePromise(() =>
      removeWebOutboxMessage(messageId, { preserveWorktreeBootstrap: true }),
    );
    setBusyOfflineMessageId(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title:
          thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
          messages(msg("Could not remove queued message.")),
      });
      return;
    }
    if (!result.value) {
      toastManager.add({
        type: "info",
        title: messages(msg("Message is already sending")),
        description: messages(msg("Wait for it to finish before removing it.")),
      });
      return;
    }
    // Clean up any server uploads adopted by the removed offline message.
    if (entry) {
      for (const attachment of entry.attachments) {
        if (attachment.uploadedAttachmentId) {
          deletePendingAttachmentUpload({
            registry: appAtomRegistry,
            remove: attachmentEnvironment.remove,
            environmentId: entry.environmentId,
            attachmentId: attachment.uploadedAttachmentId,
          });
        }
      }
    }
  };

  const collapsible = items.length > QUEUE_VISIBLE_ROWS;
  const visibleItems = collapsible && !showAll ? items.slice(0, QUEUE_VISIBLE_ROWS - 1) : items;

  const move = async (runId: RunId, beforeRunId: RunId | null, expand: boolean) => {
    if (expand) setShowAll(true);
    setBusyRunId(runId);
    const result = await reorder({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, runId, beforeRunId },
    });
    setBusyRunId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title:
          errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          messages(msg("An error occurred.")),
      });
    }
  };

  return (
    <section
      aria-label={gt`${plural(
        { count: items.length },
        {
          one: part`${{ count: items.length }} queued message`,
          other: part`${{ count: items.length }} queued messages`,
        },
      )}`}
      data-thread-queue="true"
      // Anchors the sr-only live region; unanchored, it escapes the timeline scroller and makes the chat column scroll.
      className="relative mx-auto flex w-full max-w-(--chat-content-max-width) flex-col gap-2 pb-4"
    >
      <span className="sr-only" aria-live="polite">
        {gt`${plural(
          { count: items.length },
          {
            one: part`${{ count: items.length }} queued`,
            other: part`${{ count: items.length }} queued`,
          },
        )}`}
      </span>
      <ol className="flex flex-col items-end gap-3" id={queueListId}>
        {visibleItems.map((item, position) => {
          const previewText = isAttachmentOnlyBootstrapPrompt(item.text)
            ? ""
            : trimMessageText(
                composerFileLinksToPlainText(
                  replaceComposerContextReferences(item.text, (reference) => reference.label),
                ),
              );
          const lastCollapsedRow = collapsible && !showAll && position === visibleItems.length - 1;
          const offlineEntry = item.offlineEntry;
          const isEditingServer = item.runId !== null && item.runId === props.editingRunId;
          const isEditingOffline =
            offlineEntry !== null &&
            props.editingOfflineMessageId != null &&
            offlineEntry.messageId === props.editingOfflineMessageId;
          const isEditing = isEditingServer || isEditingOffline;
          const anyEditActive =
            props.editingRunId !== null ||
            props.editingOfflineMessageId != null ||
            props.isSavingEdit === true ||
            props.isSavingOfflineEdit === true;
          const attachmentSuffix =
            item.offlineAttachmentNames.length > 0
              ? ` (${item.offlineAttachmentNames.join(", ")})`
              : "";
          const displayPreviewText =
            attachmentSuffix.length === 0
              ? previewText
              : previewText.length > 0
                ? `${previewText}${attachmentSuffix}`
                : item.offlineAttachmentNames.join(", ");
          // The server decides on the agent's text, and a goal command can stop the turn.
          const sentText = { text: item.message?.text ?? item.text, attachments: item.attachments };
          const movesCommandFirst = isSlashCommand(sentText) && parseGoalCommand(sentText) === null;
          return (
            <li
              key={item.key}
              aria-label={gt`Queued message ${{ position: position + 1 }} of ${{ total: items.length }}, not sent`}
              aria-posinset={position + 1}
              aria-setsize={items.length}
              aria-current={isEditing ? "true" : undefined}
              className="group/queued flex w-full flex-col items-end gap-1"
            >
              <QueuedMessage
                environmentId={props.environmentId}
                message={item.message}
                previewText={displayPreviewText}
                thumbnails={item.thumbnails}
                isEditing={isEditing}
                timestampFormat={props.timestampFormat}
                onOpenThread={props.onOpenThread}
                onImageExpand={props.onImageExpand}
              >
                {offlineEntry !== null ? (
                  <>
                    {offlineEntry.status === "failed" ? (
                      <SharedTooltipTrigger
                        label={offlineEntry.failureReason ?? gt`Could not send queued message`}
                        render={
                          <span className="max-w-xs truncate px-1 text-destructive">
                            {offlineEntry.failureReason ?? gt`Could not send queued message`}
                          </span>
                        }
                      />
                    ) : (
                      <span className="flex items-center gap-1 px-1">
                        <Clock3Icon aria-hidden className="size-3" />
                        {offlineEntry.status === "sending" ? (
                          <T>Sending…</T>
                        ) : (
                          <T>Queued offline</T>
                        )}
                      </span>
                    )}
                    {isEditingOffline ? (
                      <>
                        <span className="px-1 text-foreground">
                          <T>Editing in the composer</T>
                        </span>
                        <Button
                          size="xs"
                          variant="ghost"
                          aria-label={gt`Cancel editing queued message`}
                          disabled={props.isSavingOfflineEdit === true}
                          onClick={props.onCancelOfflineEdit}
                        >
                          <T>Cancel</T>
                        </Button>
                      </>
                    ) : (
                      <>
                        {offlineEntry.status === "failed" ? (
                          <Button
                            size="xs"
                            variant="ghost-muted"
                            disabled={busyOfflineMessageId === offlineEntry.messageId}
                            onClick={() => void retryOffline(offlineEntry.messageId)}
                          >
                            <RotateCwIcon />
                            <T>Retry</T>
                          </Button>
                        ) : null}
                        {props.onEditOfflineMessage ? (
                          <SharedTooltipTrigger
                            render={<span className="flex shrink-0" />}
                            label={props.editBlockedReason ?? gt`Edit in the composer`}
                          >
                            <Button
                              size="icon-xs"
                              variant="ghost-muted"
                              aria-label={gt`Edit queued message`}
                              disabled={
                                !item.editable ||
                                anyEditActive ||
                                busyOfflineMessageId === offlineEntry.messageId ||
                                props.editBlockedReason !== null
                              }
                              onClick={() => props.onEditOfflineMessage?.(offlineEntry)}
                            >
                              <PencilIcon />
                            </Button>
                          </SharedTooltipTrigger>
                        ) : null}
                        <SharedTooltipTrigger
                          render={
                            <Button
                              size="icon-xs"
                              variant="ghost-muted"
                              aria-label={gt`Remove queued message`}
                              disabled={
                                offlineEntry.status === "sending" ||
                                busyOfflineMessageId === offlineEntry.messageId
                              }
                              onClick={() => void removeOffline(offlineEntry.messageId)}
                            />
                          }
                          label={<T>Remove from queue</T>}
                        >
                          <XIcon />
                        </SharedTooltipTrigger>
                      </>
                    )}
                  </>
                ) : (
                  <>
                    {props.canOperateThread &&
                    item.serverIndex !== null &&
                    queued.length > 1 &&
                    !isEditing ? (
                      <span className="flex opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/queued:opacity-100">
                        {queuedRunMoves(queued, item.serverIndex, messages).map(
                          ({ id, title, beforeRunId }) => (
                            <SharedTooltipTrigger
                              key={id}
                              render={
                                <Button
                                  size="icon-xs"
                                  variant="ghost-muted"
                                  aria-label={title}
                                  disabled={busyRunId !== null || beforeRunId === undefined}
                                  onClick={() => {
                                    if (item.runId === null || beforeRunId === undefined) return;
                                    void move(
                                      item.runId,
                                      beforeRunId,
                                      id === "moveDown" && lastCollapsedRow,
                                    );
                                  }}
                                />
                              }
                              label={title}
                            >
                              {id === "moveUp" ? <ChevronUpIcon /> : <ChevronDownIcon />}
                            </SharedTooltipTrigger>
                          ),
                        )}
                      </span>
                    ) : null}
                    {canSendRun(item.startsOwnTurn, item.stopBlocksPromotion) && !isEditing ? (
                      <>
                        <SharedTooltipTrigger
                          render={<span className="flex shrink-0" />}
                          label={
                            item.serverIndex === 0 && steerShortcutLabel
                              ? workflow?.canSendNow
                                ? gt`Start a turn with this message (${{ shortcut: steerShortcutLabel }})`
                                : workflow?.promoteSkipsCompaction
                                  ? gt`Skip compaction and send this message (${{ shortcut: steerShortcutLabel }})`
                                  : movesCommandFirst
                                    ? gt`Move this command to the front of the queue (${{ shortcut: steerShortcutLabel }})`
                                    : gt`Send into the current turn (${{ shortcut: steerShortcutLabel }})`
                              : workflow?.canSendNow
                                ? gt`Start a turn with this message`
                                : workflow?.promoteSkipsCompaction
                                  ? gt`Skip compaction and send this message`
                                  : movesCommandFirst
                                    ? gt`Move this command to the front of the queue`
                                    : gt`Send into the current turn`
                          }
                        >
                          <Button
                            size="xs"
                            variant="ghost-muted"
                            disabled={item.runId === null || busyRunId !== null}
                            onClick={() => {
                              if (item.runId !== null) {
                                void sendQueuedMessage(item.runId);
                              }
                            }}
                          >
                            <ArrowUpIcon />
                            <T>Send now</T>
                            {item.serverIndex === 0 && steerShortcutKeyParts ? (
                              <span aria-hidden className="inline-flex pointer-coarse:hidden">
                                <KbdGroup>
                                  {steerShortcutKeyParts.map((part, index) => (
                                    <Kbd
                                      key={
                                        index === steerShortcutKeyParts.length - 1 ? "key" : part
                                      }
                                    >
                                      {part === "Enter" ? "\u21b5" : part}
                                    </Kbd>
                                  ))}
                                </KbdGroup>
                              </span>
                            ) : null}
                          </Button>
                        </SharedTooltipTrigger>
                      </>
                    ) : null}
                    {item.pending ? (
                      <span className="flex items-center gap-1 px-1">
                        <Clock3Icon aria-hidden className="size-3" />
                        <T>Saving</T>
                      </span>
                    ) : null}
                    {isEditingServer ? (
                      <>
                        <span className="px-1 text-foreground">
                          <T>Editing in the composer</T>
                        </span>
                        <Button
                          size="xs"
                          variant="ghost"
                          aria-label={gt`Cancel editing queued message`}
                          disabled={props.isSavingEdit === true}
                          onClick={props.onCancelEdit}
                        >
                          <T>Cancel</T>
                        </Button>
                      </>
                    ) : (
                      <>
                        {/* The span keeps the tooltip, and its reason, on a disabled button. */}
                        <SharedTooltipTrigger
                          render={<span className="flex shrink-0" />}
                          label={
                            props.editBlockedReason ??
                            (item.serverIndex === queued.length - 1 && props.editShortcutLabel
                              ? gt`Edit in the composer (${{ shortcut: props.editShortcutLabel }})`
                              : gt`Edit in the composer`)
                          }
                        >
                          <Button
                            size="icon-xs"
                            variant="ghost-muted"
                            aria-label={gt`Edit queued message`}
                            disabled={
                              item.runId === null ||
                              !item.editable ||
                              busyRunId !== null ||
                              anyEditActive ||
                              props.editBlockedReason !== null
                            }
                            onClick={() => {
                              if (item.runId !== null && item.messageId !== null) {
                                props.onEditQueuedRun({
                                  runId: item.runId,
                                  messageId: item.messageId,
                                  text: item.text,
                                  attachments: item.attachments,
                                });
                              }
                            }}
                          >
                            <PencilIcon />
                          </Button>
                        </SharedTooltipTrigger>
                        <SharedTooltipTrigger
                          render={
                            <Button
                              size="icon-xs"
                              variant="ghost-muted"
                              aria-label={gt`Remove queued message`}
                              disabled={item.runId === null || busyRunId !== null}
                              onClick={() => {
                                if (item.runId !== null) void remove(item.runId);
                              }}
                            />
                          }
                          label={
                            <>
                              <T>Remove from queue</T>
                            </>
                          }
                        >
                          <XIcon />
                        </SharedTooltipTrigger>
                      </>
                    )}
                  </>
                )}
              </QueuedMessage>
            </li>
          );
        })}
      </ol>
      {collapsible ? (
        <div className="self-end pe-1 text-xs pointer-coarse:[&_[data-slot=inline-button]]:relative pointer-coarse:[&_[data-slot=inline-button]]:after:absolute pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-x-1.5 pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-y-3.5">
          <InlineButton
            tone="muted"
            aria-expanded={showAll}
            aria-controls={queueListId}
            // Keep the composer focused; keyboard activation still works.
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => setShowAll((value) => !value)}
          >
            {showAll
              ? gt`Show fewer`
              : gt`${plural(
                  { count: items.length },
                  {
                    one: part`Show all ${{ count: items.length }} queued`,
                    other: part`Show all ${{ count: items.length }} queued`,
                  },
                )}`}
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3.5 transition-transform duration-150 motion-reduce:transition-none",
                showAll && "rotate-180",
              )}
            />
          </InlineButton>
        </div>
      ) : null}
    </section>
  );
}

type QueuedRunMessage = NonNullable<ThreadQueueProjection["messages"][number]>;

function QueuedMessageText(props: {
  readonly text: string;
  readonly environmentId: EnvironmentId;
}) {
  const { text } = props;
  const chips: Array<{ start: number; end: number; node: ReactNode }> = [];
  for (const { citation, start, end } of collectAssistantCitations(text)) {
    chips.push({ start, end, node: <AssistantCitationChip key={start} citation={citation} /> });
  }
  for (const mention of collectModelMentionsOutsideCodeBlocks(text)) {
    chips.push({
      start: mention.start,
      end: mention.end,
      node: (
        <ModelMentionChip
          key={mention.start}
          environmentId={props.environmentId}
          instanceId={mention.instanceId}
          model={mention.model}
          source={mention.source}
        />
      ),
    });
  }
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const chip of chips.toSorted((left, right) => left.start - right.start)) {
    if (chip.start < cursor) continue;
    parts.push(text.slice(cursor, chip.start), chip.node);
    cursor = chip.end;
  }
  parts.push(text.slice(cursor));
  const prose = parts.filter((part) => typeof part === "string").join(" ");
  return (
    <p className="whitespace-pre-wrap wrap-anywhere" dir={markdownProseDirection(prose)}>
      {parts}
    </p>
  );
}

/** A queued turn wears its sent form's attribution; only the dashed edge and controls differ. */
function QueuedMessage(props: {
  readonly environmentId: EnvironmentId;
  readonly message: QueuedRunMessage | undefined;
  readonly previewText: string;
  readonly thumbnails: ReadonlyArray<ChatImageAttachment>;
  readonly isEditing: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
  readonly children: ReactNode;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
}) {
  const gt = useGT();
  const presentation = props.message ? resolveUserMessagePresentation(props.message) : null;
  const attribution = presentation?.attribution ?? null;
  const scheduledTaskId = presentation?.scheduledTaskId;
  const sender =
    attribution === "agent" && props.message ? messageSenderReference(props.message) : null;
  const senderRef = sender === null ? null : threadReferenceRef(sender, props.environmentId);
  const [expanded, setExpanded] = useState(false);
  const taskTitle = useScheduledTaskTitle(props.environmentId, scheduledTaskId);
  const senderTitle = useThreadTitle(senderRef, props.environmentId) || sender?.title?.trim();
  const summaryText =
    attribution === "automation" || attribution === "agent"
      ? assistantCitationsToPlainText(props.previewText).trim()
      : "";
  const fold =
    attribution === "automation"
      ? {
          icon: CalendarClockIcon,
          label: gt`Automation`,
          fitLabel: true,
          summary: taskTitle ?? summaryText.split(/\r?\n/, 1)[0] ?? "",
        }
      : attribution === "agent"
        ? {
            icon: MessagesSquareIcon,
            label:
              senderTitle ||
              gt({ context: "fallback name of the agent that sent a message" })`Agent`,
            fitLabel: !senderTitle,
            summary: summaryText.split(/\r?\n/).find((line) => line.trim()) ?? "",
          }
        : null;
  const bodyVisible = fold === null || expanded;

  return (
    <>
      {attribution === "t3code" ? (
        <p className="me-1 text-2xs text-muted-foreground/70">
          <T>Sent by T3 Code</T>
        </p>
      ) : null}
      {presentation?.guestName === undefined ? null : (
        <GuestMessageName name={presentation.guestName} />
      )}
      {/* Dashed and unfilled: a turn that has not been sent yet. */}
      <div
        className={cn(
          "flex min-w-0 max-w-[80%] flex-col rounded-2xl border border-dashed text-sm",
          props.isEditing
            ? "border-primary/60 text-foreground"
            : attribution === "guest"
              ? "border-guest/50 text-muted-foreground"
              : "border-muted-foreground/40 text-muted-foreground",
          fold === null && "px-3 py-2",
          fold !== null && expanded && "w-full",
        )}
      >
        {fold ? (
          <FoldedMessageHeader
            icon={fold.icon}
            label={fold.label}
            fitLabel={fold.fitLabel}
            summary={fold.summary}
            expanded={expanded}
            onToggle={() => setExpanded((value) => !value)}
            onOpenLabel={
              senderRef === null
                ? undefined
                : () => props.onOpenThread(senderRef.threadId, senderRef.environmentId)
            }
          />
        ) : null}
        {bodyVisible ? (
          <div
            className={cn(
              "flex flex-col gap-2",
              fold !== null && "max-h-96 overflow-auto px-3 pb-2",
            )}
          >
            {props.thumbnails.length > 0 ? (
              <span className="flex flex-wrap items-center gap-1">
                {props.thumbnails.map((thumbnail) => (
                  <button
                    key={thumbnail.id}
                    type="button"
                    aria-label={gt`Preview ${{ name: thumbnail.name }}`}
                    disabled={!thumbnail.previewUrl}
                    className="size-8 overflow-hidden rounded-md border border-border/70 bg-background enabled:cursor-zoom-in"
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={() => {
                      const preview = buildExpandedImagePreview(props.thumbnails, thumbnail.id);
                      if (preview) props.onImageExpand(preview);
                    }}
                  >
                    {thumbnail.previewUrl ? (
                      <img
                        src={thumbnail.previewUrl}
                        alt={thumbnail.name}
                        className="size-full object-cover"
                      />
                    ) : (
                      <span aria-label={thumbnail.name} className="block size-full bg-muted/60" />
                    )}
                  </button>
                ))}
              </span>
            ) : null}
            {/* In full, like a sent turn: a queued message is read before it is sent. */}
            {props.previewText ? (
              <QueuedMessageText text={props.previewText} environmentId={props.environmentId} />
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="flex items-center gap-0.5 pe-1 text-xs text-muted-foreground">
        {props.message ? (
          <span className="me-1 flex items-center gap-2 px-1 opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/queued:opacity-100">
            {scheduledTaskId ? (
              <InlineButton
                tone="muted"
                render={
                  <Link
                    to="/settings/scheduled-tasks"
                    search={{ environmentId: props.environmentId, taskId: scheduledTaskId }}
                  />
                }
              >
                <T>Open automation</T>
              </InlineButton>
            ) : null}
            <TimelineRowTimestamp
              createdAt={DateTime.formatIso(props.message.createdAt)}
              timestampFormat={props.timestampFormat}
              alwaysVisible
            />
          </span>
        ) : null}
        {props.children}
      </div>
    </>
  );
}
