import {
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  canMergeQueuedRuns,
  deriveThreadQueueWorkflowState,
  pendingQueueOrder,
  planQueuedRunDragReorder,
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
  LinkIcon,
  MessagesSquareIcon,
  PencilIcon,
  XIcon,
} from "lucide-react";
import * as DateTime from "effect/DateTime";
import { msg, T, useGT, useMessages, plural, part } from "gt-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  Children,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";

import { useAssetUrls } from "../../assets/assetUrls";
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
import { useAtom } from "@effect/atom-react";
import { queueBusyRunAtom, useSendQueuedRun } from "./useSendQueuedRun";
import { toastManager } from "../ui/toast";

import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { AssistantCitationChip } from "./AssistantCitationChip";
import { GuestMessageName } from "./guestMessageStyle";
import { MessageCopyButton } from "./MessageCopyButton";
import { ModelMentionChip } from "./ModelMentionChip";
import { promptLinkFor } from "../promptLinks/copyPromptLink";
import { TimelineRowTimestamp } from "./TimelineRowParts";
import { FoldedMessageHeader, useScheduledTaskTitle } from "./TimelineUserMessageRow";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "./ExpandedImagePreview";

export interface EditQueuedRunRequest {
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly attachments: ReadonlyArray<ContractChatAttachment>;
}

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
  readonly isSavingEdit?: boolean;
  readonly workspaceMissing?: boolean;
  /** Set while something else holds the composer, such as an open question or another edit. */
  readonly editBlockedReason: string | null;
  readonly onEditQueuedRun: (request: EditQueuedRunRequest) => void;
  readonly onCancelEdit: () => void;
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
  const projection = useQuietThreadProjection(
    scopeThreadRef(props.environmentId, props.threadId),
  )?.projection;
  const sendQueuedRun = useSendQueuedRun();
  const cancel = useAtomCommand(threadEnvironment.cancelQueuedRun);
  const reorder = useAtomCommand(threadEnvironment.reorderQueuedRun);
  const merge = useAtomCommand(threadEnvironment.mergeQueuedRuns);
  const sensors = useSensors(
    // A click stays a click. Moving the pointer starts dragging the queued item.
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const queueListId = useId();
  const [isDraggingAny, setIsDraggingAny] = useState(false);
  const [optimisticOrder, setOptimisticOrder] = useState<readonly RunId[] | null>(null);
  const dragMutationInFlightRef = useRef(false);
  const threadKey = scopedThreadKey(props);
  const [busyRunId, setBusyRunId] = useAtom(queueBusyRunAtom(threadKey));
  // Run-only acknowledgements can resurrect pending rows after cancellation or startup.
  const acknowledgedMessageIds = new Set((projection?.messages ?? []).map((message) => message.id));
  const queuedImageAttachmentResources = queuedImageResources(projection);
  const queuedImageAttachmentUrls = useAssetUrls(
    props.environmentId,
    queuedImageAttachmentResources,
  );
  const workflow = projection ? deriveThreadQueueWorkflowState(projection, messages) : null;
  const serverQueued = workflow?.queuedRuns ?? [];
  const pending = pendingQueueOrder(serverQueued, optimisticOrder);
  if (optimisticOrder !== null && pending === null) setOptimisticOrder(null);
  const queued = pending ?? serverQueued;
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
    (message) => message.inputIntent === "queued_turn" && !acknowledgedMessageIds.has(message.id),
  );
  const items = [
    ...queued.map(({ run, text, attachments, context, message }, serverIndex) => ({
      key: run.id,
      message,
      context,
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
    })),
    ...optimisticQueued.map((message) => ({
      key: message.id,
      message: undefined,
      context: undefined,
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
    })),
  ];

  const sendQueuedMessage = async (queuedRunId: RunId) => {
    const startsOwnTurn = queued.some(
      (entry) => entry.run.id === queuedRunId && entry.startsOwnTurn,
    );
    if (!canSendRun(startsOwnTurn)) return;
    await sendQueuedRun(props.environmentId, props.threadId, queuedRunId, activeRun);
  };

  useImperativeHandle(ref, () => ({
    steerNext(repeat) {
      const next = queued[0];
      if (!next) return optimisticQueued.length > 0;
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
      const latest = queued.at(-1);
      if (
        !latest ||
        latest.context?.guest !== undefined ||
        props.editingRunId !== null ||
        props.isSavingEdit === true ||
        props.editBlockedReason !== null ||
        busyRunId !== null
      ) {
        return false;
      }
      if (!repeat) {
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
    setOptimisticOrder(null);
    setBusyRunId(runId);
    await cancel({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, runId },
    });
    setBusyRunId(null);
  };

  const mergeQueuedMessages = async (targetRunId: RunId, sourceRunId: RunId) => {
    setOptimisticOrder(null);
    setBusyRunId(targetRunId);
    const result = await merge({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, targetRunId, sourceRunId },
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

  const canReorder = props.canOperateThread && queued.length > 1;
  const sortableIds = items.map((item) => item.key);

  const handleDragEnd = (event: DragEndEvent) => {
    if (
      event.over === null ||
      event.active.id === event.over.id ||
      busyRunId !== null ||
      dragMutationInFlightRef.current
    ) {
      return;
    }
    const plan = planQueuedRunDragReorder(
      queued.map(({ run }) => run.id),
      String(event.active.id) as RunId,
      String(event.over.id) as RunId,
    );
    if (plan !== null) commitReorder(plan);
  };

  const commitReorder = (plan: {
    readonly orderedRunIds: ReadonlyArray<RunId>;
    readonly runId: RunId;
    readonly beforeRunId: RunId | null;
  }) => {
    if (busyRunId !== null || dragMutationInFlightRef.current) return;
    const optimisticNext = plan.orderedRunIds;
    setOptimisticOrder(optimisticNext);
    dragMutationInFlightRef.current = true;
    void (async () => {
      const result = await reorder({
        environmentId: props.environmentId,
        input: {
          threadId: props.threadId,
          runId: plan.runId,
          beforeRunId: plan.beforeRunId,
        },
      });
      dragMutationInFlightRef.current = false;
      if (result._tag === "Failure") {
        setOptimisticOrder((current) => (current === optimisticNext ? null : current));
        if (!isAtomCommandInterrupted(result)) {
          toastManager.add({
            type: "error",
            title:
              errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
              messages(msg("An error occurred.")),
          });
        }
      }
    })();
  };

  // The buttons beside the grip step one place; they share the drag's optimistic path.
  const stepMoves = (runId: RunId, serverIndex: number) =>
    queuedRunMoves(queued, serverIndex, messages).map(({ id, title, beforeRunId }) => ({
      id,
      title,
      onClick:
        beforeRunId === undefined
          ? null
          : () => {
              const ids = queued.map(({ run }) => run.id).filter((id) => id !== runId);
              const at = beforeRunId === null ? ids.length : ids.indexOf(beforeRunId);
              commitReorder({
                orderedRunIds: [...ids.slice(0, at), runId, ...ids.slice(at)],
                runId,
                beforeRunId,
              });
            },
    }));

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
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragStart={() => setIsDraggingAny(true)}
        onDragEnd={(event) => {
          setIsDraggingAny(false);
          handleDragEnd(event);
        }}
        onDragCancel={() => setIsDraggingAny(false)}
      >
        <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
          <ol className="flex flex-col items-end gap-0.5" id={queueListId}>
            {items.map((item, position) => {
              const previewText = isAttachmentOnlyBootstrapPrompt(item.text)
                ? ""
                : trimMessageText(
                    composerFileLinksToPlainText(
                      replaceComposerContextReferences(item.text, (reference) => reference.label),
                    ),
                  );
              const isEditing = item.runId !== null && item.runId === props.editingRunId;
              // The server decides on the agent's text, and a goal command can stop the turn.
              const sentText = {
                text: item.message?.text ?? item.text,
                attachments: item.attachments,
              };
              const movesCommandFirst =
                isSlashCommand(sentText) && parseGoalCommand(sentText) === null;
              const nextItem = items[position + 1];
              const canMergeWithNext =
                props.canOperateThread &&
                item.runId !== null &&
                nextItem !== undefined &&
                nextItem.runId !== null &&
                canMergeQueuedRuns(item, nextItem);
              const sendNowControl =
                canSendRun(item.startsOwnTurn, item.stopBlocksPromotion) && !isEditing ? (
                  <SharedTooltipTrigger
                    render={<span className="flex shrink-0 flex-col items-end" />}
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
                    </Button>
                    {item.serverIndex === 0 && steerShortcutKeyParts ? (
                      <span aria-hidden className="inline-flex pe-1.5 pointer-coarse:hidden">
                        <KbdGroup>
                          {steerShortcutKeyParts.map((part, index) => (
                            <Kbd key={index === steerShortcutKeyParts.length - 1 ? "key" : part}>
                              {part === "Enter" ? "\u21b5" : part}
                            </Kbd>
                          ))}
                        </KbdGroup>
                      </span>
                    ) : null}
                  </SharedTooltipTrigger>
                ) : null;
              const canEdit =
                !isEditing &&
                item.runId !== null &&
                item.messageId !== null &&
                item.editable &&
                busyRunId === null &&
                props.isSavingEdit !== true &&
                props.editBlockedReason === null;
              const editLabel =
                props.editBlockedReason ??
                (item.serverIndex === queued.length - 1 && props.editShortcutLabel
                  ? gt`Edit in the composer (${{ shortcut: props.editShortcutLabel }})`
                  : gt`Edit in the composer`);
              const editQueuedMessage = canEdit
                ? () => {
                    if (item.runId === null || item.messageId === null) return;
                    props.onEditQueuedRun({
                      runId: item.runId,
                      messageId: item.messageId,
                      text: item.text,
                      attachments: item.attachments,
                    });
                  }
                : null;
              const removeControl =
                item.runId === null ? null : (
                  <SharedTooltipTrigger
                    render={
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={gt`Remove queued message`}
                        disabled={busyRunId !== null}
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
                );
              const mergeControl = canMergeWithNext ? (
                <SharedTooltipTrigger
                  render={<span className="flex shrink-0" />}
                  label={
                    <>
                      <T>Merge with next queued message</T>
                    </>
                  }
                >
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    disabled={
                      busyRunId !== null ||
                      props.editingRunId === item.runId ||
                      props.editingRunId === nextItem.runId
                    }
                    onClick={() => {
                      if (item.runId !== null && nextItem.runId !== null) {
                        void mergeQueuedMessages(item.runId, nextItem.runId);
                      }
                    }}
                  >
                    <MergeQueuedMessagesIcon />
                    <T>Merge</T>
                  </Button>
                </SharedTooltipTrigger>
              ) : null;
              const isItemDraggable =
                canReorder &&
                item.runId !== null &&
                !isEditing &&
                item.message?.delegatedCompletion === undefined &&
                item.message?.notification === undefined;

              return (
                <SortableQueuedMessageItem
                  key={item.key}
                  id={item.key}
                  position={position}
                  total={items.length}
                  isEditing={isEditing}
                  canReorder={isItemDraggable}
                  disabled={busyRunId !== null}
                  isDragActive={isDraggingAny}
                >
                  {({ reorder: reorderHandle }) => (
                    <QueuedMessage
                      environmentId={props.environmentId}
                      message={item.message}
                      previewText={previewText}
                      thumbnails={item.thumbnails}
                      isEditing={isEditing}
                      timestampFormat={props.timestampFormat}
                      onOpenThread={props.onOpenThread}
                      onEdit={editQueuedMessage}
                      editLabel={editLabel}
                      leadingControl={
                        isEditing ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            aria-label={gt`Cancel editing queued message`}
                            disabled={props.isSavingEdit === true}
                            onClick={props.onCancelEdit}
                          >
                            <T>Cancel</T>
                          </Button>
                        ) : (
                          sendNowControl
                        )
                      }
                      reorder={reorderHandle}
                      moves={
                        item.runId !== null && item.serverIndex !== null
                          ? stepMoves(item.runId, item.serverIndex)
                          : []
                      }
                      movesDisabled={busyRunId !== null}
                      footerLeading={mergeControl}
                      removeControl={removeControl}
                      onImageExpand={props.onImageExpand}
                    >
                      {item.pending ? (
                        <span className="flex items-center gap-1 px-1">
                          <Clock3Icon aria-hidden className="size-3" />
                          <T>Saving</T>
                        </span>
                      ) : null}
                      {isEditing ? (
                        <span className="px-1 text-foreground">
                          <T>Editing in the composer</T>
                        </span>
                      ) : null}
                    </QueuedMessage>
                  )}
                </SortableQueuedMessageItem>
              );
            })}
          </ol>
        </SortableContext>
      </DndContext>
    </section>
  );
}

function MetaDot() {
  return (
    <span aria-hidden className="px-1.5 text-muted-foreground/40">
      ·
    </span>
  );
}

function QueueDragGrip() {
  return (
    <span aria-hidden className="flex flex-col items-center gap-px">
      {Array.from({ length: 5 }, (_, row) => (
        <span key={row} className="flex gap-0.5">
          <span className="size-0.5 rounded-full bg-current" />
          <span className="size-0.5 rounded-full bg-current" />
        </span>
      ))}
    </span>
  );
}

function MergeQueuedMessagesIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="size-3.5"
    >
      <path d="M12 2v8" />
      <path d="m8 6 4 4 4-4" />
      <path d="M12 22v-8" />
      <path d="m8 18 4-4 4 4" />
    </svg>
  );
}

function SortableQueuedMessageItem(props: {
  readonly id: string;
  readonly position: number;
  readonly total: number;
  readonly isEditing: boolean;
  readonly canReorder: boolean;
  readonly disabled: boolean;
  readonly isDragActive: boolean;
  readonly children: (input: {
    readonly reorder: {
      readonly attributes: ReturnType<typeof useSortable>["attributes"];
      readonly listeners: ReturnType<typeof useSortable>["listeners"];
      readonly setActivatorNodeRef: ReturnType<typeof useSortable>["setActivatorNodeRef"];
    } | null;
  }) => ReactNode;
}) {
  const gt = useGT();
  const sortableDisabled = !props.canReorder || props.disabled;
  const {
    attributes,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: props.id,
    disabled: sortableDisabled,
    animateLayoutChanges: () => false,
  });

  return (
    <li
      ref={setNodeRef}
      style={{
        transform: CSS.Translate.toString(transform),
        transition: isDragging || !props.isDragActive ? undefined : transition,
      }}
      aria-label={gt`Queued message ${{ position: props.position + 1 }} of ${{ total: props.total }}, not sent`}
      aria-posinset={props.position + 1}
      aria-setsize={props.total}
      aria-current={props.isEditing ? "true" : undefined}
      className={cn(
        "relative flex w-full flex-col items-end",
        !props.isDragActive && "group/queued hover:z-10 focus-within:z-10",
        isDragging && "z-20 opacity-90",
      )}
    >
      {props.children({
        reorder: sortableDisabled ? null : { attributes, listeners, setActivatorNodeRef },
      })}
    </li>
  );
}

type QueuedRunMessage = NonNullable<ThreadQueueProjection["messages"][number]>;

function QueuedMessageText(props: {
  readonly text: string;
  readonly environmentId: EnvironmentId;
  readonly children?: ReactNode;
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
      {props.children}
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
  readonly onEdit: (() => void) | null;
  readonly editLabel: string;
  readonly leadingControl?: ReactNode;
  readonly reorder: {
    readonly attributes: ReturnType<typeof useSortable>["attributes"];
    readonly listeners: ReturnType<typeof useSortable>["listeners"];
    readonly setActivatorNodeRef: ReturnType<typeof useSortable>["setActivatorNodeRef"];
  } | null;
  readonly moves: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly onClick: (() => void) | null;
  }>;
  readonly movesDisabled: boolean;
  readonly footerLeading?: ReactNode;
  readonly removeControl?: ReactNode;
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
  const promptLink = promptLinkFor(props.previewText);
  const bubbleIsButton = props.onEdit !== null && fold === null;
  const bubbleReorderListeners = props.reorder?.listeners
    ? { ...props.reorder.listeners, onKeyDown: undefined }
    : undefined;
  const hasPersistentFooter = Children.toArray(props.children).length > 0;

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
      <div className="flex w-full flex-col items-end">
        <div
          className={cn(
            "relative flex w-full items-center justify-end gap-1.5",
            fold !== null && expanded && "w-full",
          )}
        >
          {props.leadingControl}
          {/* Dashed and unfilled: a turn that has not been sent yet. */}
          <div
            role={bubbleIsButton ? "button" : undefined}
            tabIndex={bubbleIsButton ? 0 : undefined}
            aria-label={bubbleIsButton ? gt`Edit queued message` : undefined}
            {...bubbleReorderListeners}
            onClick={(event) => {
              if (!props.onEdit) return;
              const target = event.target;
              if (target instanceof Element && target.closest("button, a")) return;
              props.onEdit();
            }}
            onKeyDown={(event) => {
              if (!bubbleIsButton || event.target !== event.currentTarget) return;
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              props.onEdit?.();
            }}
            className={cn(
              "flex min-w-0 max-w-[80%] touch-none flex-col rounded-2xl border border-dashed text-start text-sm",
              props.onEdit && "cursor-pointer",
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
                {props.previewText ? (
                  <QueuedMessageText text={props.previewText} environmentId={props.environmentId}>
                    {props.onEdit && fold === null ? (
                      <SharedTooltipTrigger
                        render={
                          <span className="ms-3 inline-block translate-y-px align-baseline leading-none text-muted-foreground" />
                        }
                        label={props.editLabel}
                      >
                        <PencilIcon
                          aria-hidden
                          className="block size-3.5"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth={1.75}
                        />
                      </SharedTooltipTrigger>
                    ) : null}
                  </QueuedMessageText>
                ) : null}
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
                          <span
                            aria-label={thumbnail.name}
                            className="block size-full bg-muted/60"
                          />
                        )}
                      </button>
                    ))}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
          {props.reorder ? (
            <div className="absolute start-full top-1/2 ms-1.5 flex -translate-y-1/2 flex-col items-center">
              {props.moves.map((move) => (
                <SharedTooltipTrigger
                  key={move.id}
                  // Only the row under the pointer or focus shows its arrows; the grip stays put.
                  render={
                    <span
                      className={cn(
                        "flex opacity-0 transition-opacity duration-150 motion-reduce:transition-none pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/queued:opacity-100",
                        move.id === "moveUp" ? "order-first" : "order-last",
                      )}
                    />
                  }
                  label={move.title}
                >
                  <button
                    type="button"
                    aria-label={move.title}
                    disabled={props.movesDisabled || move.onClick === null}
                    onClick={move.onClick ?? undefined}
                    className="flex h-3.5 w-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-30"
                  >
                    {move.id === "moveUp" ? (
                      <ChevronUpIcon className="size-3.5" />
                    ) : (
                      <ChevronDownIcon className="size-3.5" />
                    )}
                  </button>
                </SharedTooltipTrigger>
              ))}
              <SharedTooltipTrigger
                render={<span className="flex size-6 cursor-grab active:cursor-grabbing" />}
                label={
                  <>
                    <T>Drag to reorder</T>
                  </>
                }
              >
                <button
                  ref={props.reorder.setActivatorNodeRef}
                  type="button"
                  aria-label={gt`Reorder queued message`}
                  className="flex size-6 cursor-grab touch-none items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground active:cursor-grabbing"
                  {...props.reorder.attributes}
                  {...props.reorder.listeners}
                >
                  <QueueDragGrip />
                </button>
              </SharedTooltipTrigger>
            </div>
          ) : null}
        </div>
        {props.footerLeading ||
        props.message ||
        props.previewText ||
        props.removeControl ||
        (fold !== null && props.onEdit !== null) ||
        hasPersistentFooter ? (
          // Reserve the footer slot so hovering a row never shifts adjacent items or triggers timeline footer-grow jumps.
          <div
            data-slot="queued-message-footer"
            className={cn(
              "mt-0.5 flex h-6 w-full items-center justify-end gap-1.5 text-xs text-muted-foreground transition-opacity duration-150 motion-reduce:transition-none",
              hasPersistentFooter
                ? "opacity-100"
                : "pointer-events-none opacity-0 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100 group-hover/queued:pointer-events-auto group-hover/queued:opacity-100",
            )}
          >
            <div className="flex min-w-0 items-center justify-end">
              {props.footerLeading ||
              props.message ||
              props.previewText ||
              props.removeControl ||
              (fold !== null && props.onEdit !== null) ? (
                <span
                  className={cn(
                    "flex items-center",
                    hasPersistentFooter &&
                      "pointer-events-none opacity-0 transition-opacity duration-150 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100 group-hover/queued:pointer-events-auto group-hover/queued:opacity-100",
                  )}
                >
                  <span className="flex items-center gap-1">
                    {scheduledTaskId ? (
                      <InlineButton
                        tone="muted"
                        render={
                          <Link
                            to="/settings/scheduled-tasks"
                            search={{
                              environmentId: props.environmentId,
                              taskId: scheduledTaskId,
                            }}
                          />
                        }
                      >
                        <T>Open automation</T>
                      </InlineButton>
                    ) : null}
                    {props.message ? (
                      <TimelineRowTimestamp
                        createdAt={DateTime.formatIso(props.message.createdAt)}
                        timestampFormat={props.timestampFormat}
                        alwaysVisible
                      />
                    ) : null}
                    {fold !== null && props.onEdit !== null ? (
                      <SharedTooltipTrigger
                        render={
                          <Button
                            size="icon-xs"
                            variant="ghost-muted"
                            aria-label={props.editLabel}
                            onClick={props.onEdit}
                          />
                        }
                        label={props.editLabel}
                      >
                        <PencilIcon />
                      </SharedTooltipTrigger>
                    ) : null}
                    {props.previewText ? (
                      <MessageCopyButton text={props.previewText} variant="ghost" />
                    ) : null}
                    {promptLink !== null ? (
                      <MessageCopyButton
                        text={promptLink}
                        label={gt`Copy prompt link`}
                        icon={LinkIcon}
                        variant="ghost"
                      />
                    ) : null}
                  </span>
                  {props.footerLeading ? (
                    <>
                      <MetaDot />
                      {props.footerLeading}
                    </>
                  ) : null}
                  {props.removeControl ? (
                    <>
                      <MetaDot />
                      {props.removeControl}
                    </>
                  ) : null}
                </span>
              ) : null}
              {props.children}
            </div>
          </div>
        ) : null}
      </div>
    </>
  );
}
