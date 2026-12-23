import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  deriveThreadQueueWorkflowState,
  queuedRunMoves,
} from "@t3tools/client-runtime/state/thread-workflows";
import {
  assistantCitationsToPlainText,
  collectAssistantCitations,
} from "@t3tools/shared/assistantCitations";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import {
  parseGoalCommand,
  type ChatAttachment as ContractChatAttachment,
  type EnvironmentId,
  type KeybindingShortcut,
  type MessageId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { Link } from "@tanstack/react-router";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  GripVerticalIcon,
  CalendarClockIcon,
  ChevronDownIcon,
  Clock3Icon,
  MessagesSquareIcon,
  PencilIcon,
  SquareArrowOutUpRightIcon,
  XIcon,
} from "lucide-react";
import * as DateTime from "effect/DateTime";
import { msg, T, useGT, useMessages, plural, part } from "gt-react";
import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";

import { useAssetUrls } from "../../assets/assetUrls";
import { threadEnvironment } from "../../state/threads";
import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { isImageAttachment, type ChatImageAttachment, type ChatMessage } from "../../types";
import { cn } from "~/lib/utils";
import { markdownProseDirection } from "~/textDirection";
import { trimMessageText } from "@t3tools/shared/model";
import { formatShortcutKeyParts, formatShortcutLabel } from "../../keybindings";
import { Button, InlineButton } from "../ui/button";
import { toastManager } from "../ui/toast";
import { AttachmentImage } from "../media/AttachmentImage";
import { m } from "../../i18n/messages";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { AssistantCitationChip } from "./AssistantCitationChip";
import { TimelineRowTimestamp } from "./TimelineRowParts";
import { useScheduledTaskTitle } from "./TimelineUserMessageRow";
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
  /** Set while something else holds the composer, such as an open question. */
  readonly workspaceMissing?: boolean;
  readonly editBlockedReason: string | null;
  readonly onEditQueuedRun: (request: EditQueuedRunRequest) => void;
  readonly onCancelEdit: () => void;
  /** Withdraws a message the server has not saved yet, so it never goes out. */
  readonly onRemovePending: (messageId: MessageId) => void;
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
  const promote = useAtomCommand(threadEnvironment.promoteQueuedRun);
  const resume = useAtomCommand(threadEnvironment.resumeThreadQueue);
  const cancel = useAtomCommand(threadEnvironment.cancelQueuedRun);
  const reorder = useAtomCommand(threadEnvironment.reorderQueuedRun);
  // The row being dragged and the row it would land before (null: the end).
  const [drag, setDrag] = useState<{ runId: RunId; beforeRunId: RunId | null } | null>(null);
  const draggedRunId = drag?.runId ?? null;
  const [showAll, setShowAll] = useState(false);
  const queueListId = useId();
  const queueListRef = useRef<HTMLOListElement>(null);
  const previousRowTops = useRef(new Map<string, number>());
  const [busyRunId, setBusyRunId] = useState<RunId | null>(null);
  const steerInFlightRef = useRef(false);
  // Run-only acknowledgements can resurrect pending rows after cancellation or startup.
  const acknowledgedMessageIds = new Set((projection?.messages ?? []).map((message) => message.id));
  const queuedImageAttachmentResources = queuedImageResources(projection);
  const queuedImageAttachmentUrls = useAssetUrls(
    props.environmentId,
    queuedImageAttachmentResources,
  );
  const workflow = projection ? deriveThreadQueueWorkflowState(projection, messages) : null;
  const queued = workflow?.queuedRuns ?? [];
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
  const queuedMessageIds = new Set(queued.map(({ run }) => run.userMessageId));
  const optimisticQueued = props.optimisticMessages.filter(
    (message) =>
      message.inputIntent === "queued_turn" &&
      !acknowledgedMessageIds.has(message.id) &&
      !queuedMessageIds.has(message.id),
  );
  const items = [
    // Keyed by message id so a row keeps its state, such as Show more, when the server acknowledges it.
    ...queued.map(({ run, text, attachments, context, message }, serverIndex) => ({
      key: run.userMessageId,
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
    })),
    ...optimisticQueued.map((message) => ({
      key: message.id,
      message: undefined,
      runId: null,
      messageId: message.id,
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
        title: m(msg("Could not send queued message")),
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : m(msg("An error occurred.")),
      });
    }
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
        props.editBlockedReason !== null ||
        busyRunId !== null
      ) {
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- animates queue rows from their previous layout after a drag preview or persisted reorder
  useLayoutEffect(() => {
    const nextTops = new Map<string, number>();
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    for (const row of queueListRef.current?.querySelectorAll<HTMLElement>("[data-queue-key]") ??
      []) {
      const key = row.dataset.queueKey!;
      const nextTop = row.offsetTop;
      const previousTop = previousRowTops.current.get(key);
      nextTops.set(key, nextTop);
      if (!reducedMotion && previousTop !== undefined && previousTop !== nextTop) {
        row.animate(
          [{ transform: `translateY(${previousTop - nextTop}px)` }, { transform: "translateY(0)" }],
          { duration: 160, easing: "ease-out" },
        );
      }
    }
    previousRowTops.current = nextTops;
  });

  if (items.length === 0) return null;

  const remove = async (runId: RunId) => {
    setBusyRunId(runId);
    await cancel({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, runId },
    });
    setBusyRunId(null);
  };

  const previewItems = [...items];
  const draggedIndex = previewItems.findIndex((item) => item.runId === draggedRunId);
  if (draggedRunId !== null && draggedIndex >= 0) {
    const [dragged] = previewItems.splice(draggedIndex, 1);
    const beforeIndex = previewItems.findIndex((item) => item.runId === drag?.beforeRunId);
    previewItems.splice(beforeIndex < 0 ? previewItems.length : beforeIndex, 0, dragged!);
  }
  const collapsible = items.length > QUEUE_VISIBLE_ROWS;
  const visibleItems =
    collapsible && !showAll ? previewItems.slice(0, QUEUE_VISIBLE_ROWS - 1) : previewItems;

  const move = async (runId: RunId, beforeRunId: RunId | null, expand: boolean) => {
    if (!props.canOperateThread || busyRunId !== null || props.editingRunId === runId) return;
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
          errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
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
      data-composer-stack-section
      // Anchors the sr-only live region; unanchored, it escapes the timeline scroller and makes the chat column scroll.
      className="surface-composer-banner flex min-h-0 w-full min-w-0 flex-col px-2 py-1 text-meta"
      onKeyDown={(event) => {
        if (drag && event.key === "Escape") {
          event.preventDefault();
          setDrag(null);
        }
      }}
      onDragOver={(event) => {
        if (draggedRunId) {
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
        }
      }}
      onDrop={(event) => {
        event.preventDefault();
        if (drag && drag.runId !== drag.beforeRunId) void move(drag.runId, drag.beforeRunId, false);
        setDrag(null);
      }}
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
      <ol
        ref={queueListRef}
        className="flex max-h-[min(24rem,40dvh)] flex-col overflow-y-auto"
        id={queueListId}
      >
        {visibleItems.map((item, position) => {
          const previewText = isAttachmentOnlyBootstrapPrompt(item.text)
            ? ""
            : trimMessageText(
                composerFileLinksToPlainText(
                  replaceComposerContextReferences(item.text, (reference) => reference.label),
                ),
              );
          const lastCollapsedRow = collapsible && !showAll && position === visibleItems.length - 1;
          const isEditing = item.runId !== null && item.runId === props.editingRunId;
          const moves =
            props.canOperateThread && item.serverIndex !== null && !isEditing
              ? queuedRunMoves(queued, item.serverIndex, messages)
              : [];
          const canDrag = moves.length > 0 && busyRunId === null;
          // The server decides on the agent's text, and a goal command can stop the turn.
          const sentText = { text: item.message?.text ?? item.text, attachments: item.attachments };
          const movesCommandFirst = isSlashCommand(sentText) && parseGoalCommand(sentText) === null;
          return (
            <li
              key={item.key}
              data-queue-key={item.key}
              aria-label={gt`Queued message ${{ position: position + 1 }} of ${{ total: items.length }}, not sent`}
              aria-posinset={position + 1}
              aria-setsize={items.length}
              aria-current={isEditing ? "true" : undefined}
              className={cn(
                "group/queued grid min-h-7 w-full min-w-0 shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-1 rounded-control px-1 has-[[aria-expanded=true]]:items-start text-dim-foreground hover:bg-foreground/5 hover:text-muted-foreground focus-within:text-muted-foreground",
                draggedRunId !== null && draggedRunId === item.runId && "bg-foreground/8 shadow-md",
              )}
              onDragOver={(event) => {
                if (drag && item.runId !== drag.runId) {
                  event.preventDefault();
                  const bounds = event.currentTarget.getBoundingClientRect();
                  setDrag({
                    runId: drag.runId,
                    beforeRunId:
                      event.clientY < bounds.top + bounds.height / 2
                        ? item.runId
                        : (previewItems
                            .slice(position + 1)
                            .find((next) => next.runId !== drag.runId)?.runId ?? null),
                  });
                }
              }}
            >
              {/* A line-high box: opened, the grip sits on the first line and stays in view while the row scrolls. */}
              <span className="top-0.5 box-content flex h-lh items-center py-1 group-has-[[aria-expanded=true]]/queued:sticky sm:top-0">
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  // Puts the grip's ink, not its padding, on the composer's text line.
                  className="-ms-2 sm:-ms-1.5"
                  aria-label={gt`Reorder queued message ${{ position: position + 1 }}`}
                  disabled={moves.length === 0}
                  aria-disabled={!canDrag}
                  draggable={canDrag}
                  onDragStart={(event) => {
                    if (!canDrag || !item.runId) return;
                    event.dataTransfer.setData("text/plain", item.runId);
                    event.dataTransfer.effectAllowed = "move";
                    setShowAll(true);
                    setDrag({ runId: item.runId, beforeRunId: items[position + 1]?.runId ?? null });
                  }}
                  onDragEnd={() => setDrag(null)}
                  onKeyDown={(event) => {
                    if (!item.runId || (event.key !== "ArrowUp" && event.key !== "ArrowDown"))
                      return;
                    event.preventDefault();
                    const down = event.key === "ArrowDown";
                    const beforeRunId = moves[down ? 1 : 0]?.beforeRunId;
                    if (beforeRunId !== undefined) {
                      void move(item.runId, beforeRunId, down && lastCollapsedRow);
                    }
                  }}
                >
                  <GripVerticalIcon />
                </Button>
              </span>
              <QueuedMessage
                environmentId={props.environmentId}
                message={item.message}
                previewText={previewText}
                thumbnails={item.thumbnails}
                isEditing={isEditing}
                timestampFormat={props.timestampFormat}
                onOpenThread={props.onOpenThread}
                onImageExpand={props.onImageExpand}
                moveControls={moves.map(({ id, title, beforeRunId }) => (
                  <SharedTooltipTrigger
                    key={id}
                    disabled={busyRunId !== null || beforeRunId === undefined}
                    render={
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={title}
                        className="aria-disabled:pointer-events-none"
                        aria-disabled={busyRunId !== null || beforeRunId === undefined}
                        tabIndex={busyRunId !== null || beforeRunId === undefined ? -1 : 0}
                        onClick={() => {
                          if (item.runId === null || beforeRunId === undefined) return;
                          void move(item.runId, beforeRunId, id === "moveDown" && lastCollapsedRow);
                        }}
                      />
                    }
                    label={title}
                  >
                    {id === "moveUp" ? <ArrowUpIcon /> : <ArrowDownIcon />}
                  </SharedTooltipTrigger>
                ))}
              >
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
                        aria-label={gt`Send now`}
                        disabled={item.runId === null || busyRunId !== null}
                        onClick={() => {
                          if (item.runId !== null) {
                            void sendQueuedMessage(item.runId);
                          }
                        }}
                      >
                        <ArrowUpIcon />
                        <span className="@max-[460px]/composer-surface:hidden">
                          <T>Send now</T>
                        </span>
                        <span className="hidden @max-[460px]/composer-surface:inline">
                          {gt({ context: "compact button that sends a queued message now" })`Send`}
                        </span>
                        {item.serverIndex === 0 && steerShortcutKeyParts ? (
                          <span
                            aria-hidden
                            className="ms-0.5 text-caption text-dim-foreground pointer-coarse:hidden @max-[460px]/composer-surface:hidden"
                          >
                            {steerShortcutKeyParts
                              .map((part) => (part === "Enter" ? "\u21b5" : part))
                              .join("")}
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
                {isEditing ? (
                  <>
                    <span className="px-1 text-foreground">
                      <T>Editing in the composer</T>
                    </span>
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={gt`Cancel editing queued message`}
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
                          className="-me-1 sm:-me-[3px]"
                          disabled={item.runId !== null && busyRunId !== null}
                          onClick={() => {
                            if (item.runId !== null) void remove(item.runId);
                            else if (item.messageId !== null) props.onRemovePending(item.messageId);
                          }}
                        />
                      }
                      label={<T>Remove from queue</T>}
                    >
                      <XIcon />
                    </SharedTooltipTrigger>
                  </>
                )}
              </QueuedMessage>
            </li>
          );
        })}
      </ol>
      {collapsible ? (
        <div className="flex min-h-7 items-center self-end pe-2.25 text-meta pointer-coarse:[&_[data-slot=inline-button]]:relative pointer-coarse:[&_[data-slot=inline-button]]:after:absolute pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-x-1.5 pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-y-3.5">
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

function QueuedMessageText({
  text,
  expanded,
  className,
}: {
  readonly text: string;
  readonly expanded: boolean;
  readonly className: string;
}) {
  // Folded, a chip past the clip would still take focus; its link opens once the row is.
  if (!expanded) {
    const plain = assistantCitationsToPlainText(text);
    return (
      <p className={className} dir={markdownProseDirection(plain)}>
        {plain}
      </p>
    );
  }
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const { citation, start, end } of collectAssistantCitations(text)) {
    parts.push(
      text.slice(cursor, start),
      <AssistantCitationChip key={start} citation={citation} />,
    );
    cursor = end;
  }
  parts.push(text.slice(cursor));
  const prose = parts.filter((part) => typeof part === "string").join(" ");
  return (
    <p className={className} dir={markdownProseDirection(prose)}>
      {parts}
    </p>
  );
}

/** A queued turn wears its sent form's attribution, on one line in the stack's text size. */
function QueuedMessage(props: {
  readonly environmentId: EnvironmentId;
  readonly message: QueuedRunMessage | undefined;
  readonly previewText: string;
  readonly thumbnails: ReadonlyArray<ChatImageAttachment>;
  readonly isEditing: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
  readonly moveControls: ReadonlyArray<ReactNode>;
  readonly children: ReactNode;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
}) {
  const gt = useGT();
  const presentation = props.message ? resolveUserMessagePresentation(props.message) : null;
  const attribution = presentation?.attribution ?? null;
  const scheduledTaskId = presentation?.scheduledTaskId;
  const senderThreadId = props.message?.senderThreadId;
  // A linked environment's agent sent it from a thread there.
  const senderRef =
    props.message?.linkedSender ??
    (senderThreadId === undefined ? null : scopeThreadRef(props.environmentId, senderThreadId));
  const [expanded, setExpanded] = useState(false);
  const taskTitle = useScheduledTaskTitle(props.environmentId, scheduledTaskId);
  const senderShell = useQuietThreadShell(attribution === "agent" ? senderRef : null);
  const linkedSenderEnvironment = useEnvironment(
    props.message?.linkedSender?.environmentId ?? null,
  );
  const senderTitle = senderShell?.title.trim() || props.message?.linkedSender?.title.trim();
  // Mentioned macOS paths can be NFD; compose them like the chips in the body.
  const firstLine = (
    assistantCitationsToPlainText(props.previewText)
      .split(/\r?\n/)
      .find((line) => line.trim()) ?? ""
  ).normalize("NFC");
  const automationName = taskTitle ? gt`Automation: ${{ title: taskTitle }}` : gt`Automation`;
  // A folded row shows its first line; expanded, the prompt shows in full below the row.
  const fold =
    attribution === "automation"
      ? { icon: CalendarClockIcon, label: null, expandedSummary: taskTitle ?? automationName }
      : attribution === "agent"
        ? {
            icon: MessagesSquareIcon,
            label:
              senderTitle ||
              gt({ context: "fallback name of the agent that sent a message" })`Agent`,
            expandedSummary: "",
          }
        : null;
  // URLs resolve one by one, so show and open the first image that has one.
  const thumbnail = props.thumbnails.find((image) => image.previewUrl) ?? props.thumbnails[0];
  const thumbnailPreview = thumbnail ? (
    <Tooltip>
      {/* The span keeps the names' tooltip when no image has loaded and the button is disabled. */}
      <TooltipTrigger render={<span className="flex shrink-0" />}>
        <button
          type="button"
          aria-label={gt`Preview ${{ name: thumbnail.name }}`}
          disabled={!thumbnail.previewUrl}
          className="flex shrink-0 items-center enabled:cursor-zoom-in"
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => {
            const preview = buildExpandedImagePreview(props.thumbnails, thumbnail.id);
            if (preview) props.onImageExpand(preview);
          }}
        >
          <span className="size-[1lh] shrink-0 overflow-hidden rounded-md border border-border/70 bg-background">
            {thumbnail.previewUrl ? (
              <AttachmentImage
                src={thumbnail.previewUrl}
                name={thumbnail.name}
                alt={thumbnail.name}
                className="size-full object-cover"
              />
            ) : (
              <span aria-label={thumbnail.name} className="block size-full bg-muted/60" />
            )}
          </span>
          {props.thumbnails.length > 1 ? (
            <span className="ms-1">+{props.thumbnails.length - 1}</span>
          ) : null}
        </button>
      </TooltipTrigger>
      <TooltipPopup>
        <span className="whitespace-pre-wrap">
          {props.thumbnails.map((image) => image.name).join("\n")}
        </span>
      </TooltipPopup>
    </Tooltip>
  ) : null;
  // Keep the row one line when revealing the move buttons can narrow its preview.
  const previewClass =
    props.moveControls.length > 0 && !expanded
      ? "truncate max-sm:pointer-coarse:line-clamp-2 max-sm:pointer-coarse:whitespace-normal max-sm:pointer-coarse:wrap-anywhere"
      : "truncate max-sm:line-clamp-2 max-sm:whitespace-normal max-sm:wrap-anywhere";
  const canOpenSender =
    attribution === "agent" &&
    senderRef !== null &&
    // Only an environment this client is connected to can open the sender's thread there.
    (props.message?.linkedSender === undefined || linkedSenderEnvironment !== null);

  return (
    <>
      <div
        className={cn(
          "col-start-2 flex min-w-0 gap-1.5 py-1",
          expanded ? "items-start" : "items-center",
          props.isEditing ? "text-foreground" : "text-foreground/90",
        )}
      >
        {attribution === "t3code" ? (
          <span className="shrink-0 text-dim-foreground">
            <T>Sent by T3 Code</T>
          </span>
        ) : null}
        {presentation?.guestName === undefined ? null : (
          <span
            className={cn(
              "max-w-1/2 shrink-0 text-guest-foreground",
              expanded ? "wrap-anywhere" : "truncate",
            )}
          >
            {presentation.guestName}
            <span className="sr-only">
              {" "}
              {gt({ context: "marks the sender of a message as a guest" })`(guest)`}
            </span>
          </span>
        )}
        {fold ? (
          <>
            {fold.label === null ? (
              <SharedTooltipTrigger
                render={<span className="flex shrink-0" />}
                label={automationName}
                side="top"
                align="start"
              >
                <fold.icon aria-hidden className="size-3.5 shrink-0 max-sm:size-4" />
              </SharedTooltipTrigger>
            ) : (
              <fold.icon aria-hidden className="size-3.5 shrink-0 max-sm:size-4" />
            )}
            <Button
              size="xs"
              variant="ghost-muted"
              aria-expanded={expanded}
              data-scroll-anchor-ignore
              // Its padding hangs into the icon's gap, so the text starts where a plain row's does.
              className="-my-1 -ms-[7px] min-w-0 shrink justify-start max-sm:h-auto"
              onClick={() => setExpanded((value) => !value)}
            >
              {fold.label === null ? (
                <span className="sr-only">{expanded ? gt`Automation` : automationName}</span>
              ) : (
                <span className="max-w-1/2 shrink-0 truncate">{fold.label}</span>
              )}
              <span className={cn("min-w-0 text-start", previewClass)}>
                {expanded ? fold.expandedSummary : firstLine}
              </span>
              <ChevronDownIcon
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none max-sm:size-4",
                  expanded && "rotate-180",
                )}
              />
            </Button>
          </>
        ) : (
          <>
            {thumbnailPreview}
            {props.previewText ? (
              <QueuedMessageText
                text={props.previewText}
                expanded={expanded}
                className={expanded ? "min-w-0 whitespace-pre-wrap wrap-anywhere" : previewClass}
              />
            ) : null}
          </>
        )}
      </div>
      <div
        className={cn(
          "col-start-3 flex shrink-0 items-center gap-0.5 text-meta text-dim-foreground",
          expanded && "sticky top-0.5 box-content h-lh py-1 sm:top-0",
        )}
      >
        {props.moveControls.length > 0 ? (
          <span
            className={cn(
              "flex shrink-0 transition-opacity",
              !expanded && [
                "pointer-fine:[@media(hover:hover)]:pointer-events-none pointer-fine:[@media(hover:hover)]:absolute pointer-fine:[@media(hover:hover)]:opacity-0",
                "group-hover/queued:pointer-events-auto group-hover/queued:static group-hover/queued:opacity-100",
                "group-focus-within/queued:pointer-events-auto group-focus-within/queued:static group-focus-within/queued:opacity-100",
              ],
            )}
          >
            {props.moveControls}
          </span>
        ) : null}
        {!fold && props.previewText ? (
          <SharedTooltipTrigger
            render={
              <span
                className={cn(
                  "flex shrink-0 transition-opacity",
                  expanded
                    ? "opacity-100"
                    : "opacity-0 group-hover/queued:opacity-100 group-focus-within/queued:opacity-100 [@media(hover:none)]:opacity-100",
                )}
              />
            }
            label={expanded ? gt`Show less` : gt`Show more`}
          >
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-expanded={expanded}
              aria-label={expanded ? gt`Show less` : gt`Show more`}
              data-scroll-anchor-ignore
              onClick={() => setExpanded((value) => !value)}
            >
              <ChevronDownIcon
                aria-hidden
                className={cn(
                  "transition-transform duration-150 motion-reduce:transition-none",
                  expanded && "rotate-180",
                )}
              />
            </Button>
          </SharedTooltipTrigger>
        ) : null}
        {canOpenSender && senderRef ? (
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Open thread`}
                onClick={() => props.onOpenThread(senderRef.threadId, senderRef.environmentId)}
              />
            }
            label={<T>Open thread</T>}
          >
            <SquareArrowOutUpRightIcon />
          </SharedTooltipTrigger>
        ) : null}
        {scheduledTaskId ? (
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Open automation`}
                render={
                  <Link
                    to="/settings/scheduled-tasks"
                    search={{ environmentId: props.environmentId, taskId: scheduledTaskId }}
                  />
                }
              />
            }
            label={<T>Open automation</T>}
          >
            <SquareArrowOutUpRightIcon />
          </SharedTooltipTrigger>
        ) : null}
        {props.message ? (
          <span className="sr-only">
            <TimelineRowTimestamp
              createdAt={DateTime.formatIso(props.message.createdAt)}
              timestampFormat={props.timestampFormat}
              alwaysVisible
            />
          </span>
        ) : null}
        {props.children}
      </div>
      {fold && expanded ? (
        <div className="col-span-2 col-start-2 flex max-h-96 min-w-0 flex-col gap-1.5 overflow-auto pb-2 text-foreground/90">
          {thumbnailPreview}
          {/* In full, like a sent turn: a queued message is read before it is sent. */}
          <QueuedMessageText
            text={props.previewText}
            expanded
            className="min-w-0 whitespace-pre-wrap wrap-anywhere"
          />
        </div>
      ) : null}
    </>
  );
}
