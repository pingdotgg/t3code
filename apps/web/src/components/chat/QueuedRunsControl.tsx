import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { Link } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { AssistantCitationChip } from "./AssistantCitationChip";
import { GuestMessageName } from "./guestMessageStyle";
import {
  FoldedMessageHeader,
  useScheduledTaskTitle,
  TimelineRowTimestamp,
} from "./UserMessagePresentation";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { deriveThreadQueueWorkflowState } from "@t3tools/client-runtime/state/thread-workflows";
import {
  assistantCitationsToPlainText,
  collectAssistantCitations,
} from "@t3tools/shared/assistantCitations";
import { collectComposerModelMentions } from "@t3tools/client-runtime/composer-model-mentions";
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
import {
  Clock3Icon,
  CalendarClockIcon,
  MessagesSquareIcon,
  CornerUpRightIcon,
  GripVerticalIcon,
  ListOrderedIcon,
  PencilIcon,
  HammerIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages, plural, part } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useId, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from "react";
import { useAssetUrls } from "../../assets/assetUrls";
import { threadEnvironment } from "../../state/threads";
import {
  useServerConfigs,
  useQuietThreadProjection,
  useQuietThreadShellSelector,
} from "../../state/entities";
import { useEnvironmentLabel } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { isImageAttachment, type ChatImageAttachment, type ChatMessage } from "../../types";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "./ExpandedImagePreview";
import { cn } from "~/lib/utils";
import { ComposerBanner } from "./ComposerBanner";
import { markdownProseDirection } from "~/textDirection";
import { trimMessageText } from "@t3tools/shared/model";
import { formatShortcutKeyParts, formatShortcutLabel } from "../../keybindings";
import { Button, InlineButton } from "../ui/button";
import { Kbd, KbdGroup } from "../ui/kbd";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ModelMentionChip } from "./ModelMentionChip";
export interface EditQueuedRunRequest {
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly attachments: ReadonlyArray<ContractChatAttachment>;
}
const QUEUED_RUN_DRAG_TYPE = "application/x-t3code-queued-run";
const selectShellTitle = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.title.trim();
export interface QueuedRunsControlHandle {
  steerNext: (repeat: boolean) => boolean;
  editLatest: (repeat: boolean) => boolean;
}
type ThreadQueueProjection = Parameters<typeof deriveThreadQueueWorkflowState>[0];
function queuedImageResources(projection: ThreadQueueProjection | undefined) {
  if (!projection) return [];
  return deriveThreadQueueWorkflowState(projection).queuedRuns.flatMap(({ attachments }) =>
    attachments.flatMap((attachment) =>
      attachment.type === "image"
        ? [
            {
              _tag: "attachment" as const,
              attachmentId: attachment.id,
            },
          ]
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
  readonly editBlockedReason: string | null;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
  readonly onEditQueuedRun: (request: EditQueuedRunRequest) => void;
  readonly onRemoveQueuedRun: (request: EditQueuedRunRequest) => Promise<void>;
  readonly onCancelEdit: () => void;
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
  const supportsNextToolQueue =
    useServerConfigs().get(props.environmentId)?.environment.capabilities.nextToolQueue === true;
  const reorder = useAtomCommand(threadEnvironment.reorderQueuedRun);
  const promote = useAtomCommand(threadEnvironment.promoteQueuedRun);
  const resume = useAtomCommand(threadEnvironment.resumeThreadQueue);
  const [expanded, setExpanded] = useState(true);
  const queueListId = useId();
  const [busyRunId, setBusyRunId] = useState<RunId | null>(null);
  const [dragState, setDragState] = useState<{
    readonly runId: RunId;
    readonly insertIndex: number | null;
  } | null>(null);
  // Arm from the grip to prevent accidental text drags from reordering queued runs.
  const dragArmedRunIdRef = useRef<RunId | null>(null);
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
  const canReorder = workflow?.canReorder === true && props.canOperateThread && queued.length > 1;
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
      message,
      key: run.id,
      runId: run.id,
      messageId: run.userMessageId,
      startsOwnTurn: queued[serverIndex]!.startsOwnTurn,
      stopBlocksPromotion: queued[serverIndex]!.stopBlocksPromotion,
      serverIndex,
      text,
      afterNextTool: run.queueAfterNextTool === true,
      // A guest's message keeps the guest's words; the owner can cancel it, not rewrite it.
      editable: context?.guest === undefined,
      guestName: context?.guest?.name,
      attachments,
      thumbnails: attachments.filter(isImageAttachment).map<ChatImageAttachment>((attachment) => {
        const previewUrl = queuedImageUrlById.get(attachment.id);
        return { ...attachment, type: "image", ...(previewUrl ? { previewUrl } : {}) };
      }),
      pending: false,
    })),
    ...optimisticQueued.map((message) => ({
      message: undefined,
      key: message.id,
      runId: null,
      messageId: null,
      startsOwnTurn: false,
      stopBlocksPromotion: false,
      serverIndex: null,
      text: message.text,
      afterNextTool: false,
      editable: true,
      guestName: undefined,
      attachments: [] as ReadonlyArray<ContractChatAttachment>,
      thumbnails: (message.attachments ?? []).filter(isImageAttachment),
      pending: true,
    })),
  ];
  const move = async (runId: RunId, beforeRunId: RunId | null) => {
    setBusyRunId(runId);
    await reorder({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        runId,
        beforeRunId,
      },
    });
    setBusyRunId(null);
  };
  const completeDrag = (runId: RunId, insertIndex: number | null) => {
    setDragState(null);
    dragArmedRunIdRef.current = null;
    if (insertIndex === null || busyRunId !== null) return;
    const draggedIndex = queued.findIndex(({ run }) => run.id === runId);
    if (draggedIndex === -1) return;
    if (insertIndex === draggedIndex || insertIndex === draggedIndex + 1) return;
    void move(runId, queued[insertIndex]?.run.id ?? null);
  };
  const sendQueuedMessage = async (queuedRunId: RunId, afterNextTool?: boolean) => {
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
      : activeRun !== null && workflow?.canPromoteToSteer
        ? await promote({
            environmentId: props.environmentId,
            input: {
              threadId: props.threadId,
              queuedRunId,
              targetRunId: activeRun.id,
              ...(afterNextTool === undefined ? {} : { afterNextTool }),
            },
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
        props.editBlockedReason !== null ||
        props.editingRunId !== null ||
        props.isSavingEdit === true ||
        busyRunId !== null
      ) {
        return false;
      }
      if (!repeat) {
        setExpanded(true);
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
    const entry = queued.find(({ run }) => run.id === runId);
    if (!entry) return;
    setBusyRunId(runId);
    return await (async () => {
      await props.onRemoveQueuedRun({
        runId,
        messageId: entry.messageId,
        text: entry.text,
        attachments: entry.attachments,
      });
    })().finally(() => {
      setBusyRunId(null);
    });
  };
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root
        role="region"
        aria-label={gt`${plural(
          { count: items.length },
          {
            one: part`${{ count: items.length }} queued message`,
            other: part`${{ count: items.length }} queued messages`,
          },
        )}`}
        aria-live="polite"
        data-chat-composer-collapsed-controls="true"
        className="relative z-0"
      >
        <ComposerBanner.Row
          render={<button type="button" />}
          aria-label={expanded ? gt`Collapse queued messages` : gt`Expand queued messages`}
          aria-expanded={expanded}
          aria-controls={queueListId}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => setExpanded((value) => !value)}
        >
          <ComposerBanner.Icon>
            <ListOrderedIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content className="text-muted-foreground">
            {queued.some(({ run }) => run.queueEditing)
              ? gt`Queue paused while editing`
              : gt({ context: "label for messages waiting to send" })`Queued`}
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            <ComposerBanner.Count>{items.length}</ComposerBanner.Count>
            <ComposerBanner.ToggleIcon expanded={expanded} />
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
        <ComposerBanner.Scroll className={cn("max-h-32", !expanded && "hidden")}>
          <ComposerBanner.Children render={<ol />} id={queueListId}>
            {items.map((item) => {
              const messageText = isAttachmentOnlyBootstrapPrompt(item.text)
                ? ""
                : trimMessageText(
                    composerFileLinksToPlainText(
                      replaceComposerContextReferences(item.text, (reference) => reference.label),
                    ),
                  );
              const previewText = assistantCitationsToPlainText(messageText);
              const rowRunId = item.runId;
              const rowServerIndex = item.serverIndex;
              const isEditing = rowRunId !== null && rowRunId === props.editingRunId;
              // The server decides on the agent's text, and a goal command can stop the turn.
              const sentText = {
                text: item.message?.text ?? item.text,
                attachments: item.attachments,
              };
              const movesCommandFirst =
                isSlashCommand(sentText) && parseGoalCommand(sentText) === null;
              const rowDraggable =
                rowRunId !== null && rowServerIndex !== null && canReorder && busyRunId === null;
              return (
                <ComposerBanner.Row
                  render={<li />}
                  key={item.key}
                  aria-current={isEditing ? "true" : undefined}
                  className={cn(
                    "relative rounded-sm",
                    isEditing && "bg-accent text-accent-foreground",
                    dragState !== null && dragState.runId === item.runId && "opacity-50",
                  )}
                  draggable={rowDraggable}
                  onDragStart={(event) => {
                    if (item.runId === null || dragArmedRunIdRef.current !== item.runId) {
                      event.preventDefault();
                      return;
                    }
                    event.dataTransfer.setData(QUEUED_RUN_DRAG_TYPE, item.runId);
                    event.dataTransfer.effectAllowed = "move";
                    setDragState({
                      runId: item.runId,
                      insertIndex: null,
                    });
                  }}
                  onDragEnd={() => {
                    dragArmedRunIdRef.current = null;
                    setDragState(null);
                  }}
                  onDragOver={(event) => {
                    if (dragState === null || item.serverIndex === null) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                    const rect = event.currentTarget.getBoundingClientRect();
                    const insertIndex =
                      event.clientY < rect.top + rect.height / 2
                        ? item.serverIndex
                        : item.serverIndex + 1;
                    if (dragState.insertIndex !== insertIndex) {
                      setDragState({
                        runId: dragState.runId,
                        insertIndex,
                      });
                    }
                  }}
                  onDrop={(event) => {
                    if (dragState === null) return;
                    event.preventDefault();
                    completeDrag(dragState.runId, dragState.insertIndex);
                  }}
                >
                  {item.serverIndex !== null && dragState?.insertIndex === item.serverIndex ? (
                    <span
                      aria-hidden
                      className="pointer-events-none absolute inset-x-0 top-0 h-0.5 rounded bg-primary/70"
                    />
                  ) : null}
                  {item.serverIndex === queued.length - 1 &&
                  dragState?.insertIndex === queued.length ? (
                    <span
                      aria-hidden
                      className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 rounded bg-primary/70"
                    />
                  ) : null}
                  <ComposerBanner.Icon aria-hidden={false}>
                    {canReorder && rowRunId !== null && rowServerIndex !== null ? (
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={gt`Reorder queued message (drag, or press the arrow keys)`}
                        className="cursor-grab active:cursor-grabbing disabled:cursor-default"
                        disabled={busyRunId !== null}
                        onPointerDown={() => {
                          dragArmedRunIdRef.current = rowRunId;
                        }}
                        onKeyDown={(event) => {
                          if (busyRunId !== null) return;
                          if (event.key === "ArrowUp" && rowServerIndex > 0) {
                            event.preventDefault();
                            void move(rowRunId, queued[rowServerIndex - 1]?.run.id ?? null);
                          }
                          if (event.key === "ArrowDown" && rowServerIndex < queued.length - 1) {
                            event.preventDefault();
                            void move(rowRunId, queued[rowServerIndex + 2]?.run.id ?? null);
                          }
                        }}
                      >
                        <GripVerticalIcon />
                      </Button>
                    ) : null}
                  </ComposerBanner.Icon>
                  <ComposerBanner.Content className="text-foreground/80">
                    {isEditing ? (
                      <span className="sr-only">
                        <T>Editing queued message:</T>{" "}
                      </span>
                    ) : null}
                    {item.pending ? (
                      <Clock3Icon
                        aria-label={gt`Saving queued message`}
                        className="size-3 shrink-0 text-muted-foreground/60"
                      />
                    ) : null}
                    {item.message &&
                    resolveUserMessagePresentation(item.message).attribution !== null ? (
                      <QueuedMessage
                        environmentId={props.environmentId}
                        message={item.message}
                        previewText={messageText}
                        thumbnails={item.thumbnails}
                        isEditing={isEditing}
                        timestampFormat={props.timestampFormat}
                        onOpenThread={props.onOpenThread}
                        onImageExpand={props.onImageExpand}
                      >
                        {null}
                      </QueuedMessage>
                    ) : (
                      <>
                        {item.thumbnails.length > 0 ? (
                          <span className="flex shrink-0 items-center gap-0.5">
                            {item.thumbnails.map((thumbnail) => (
                              <QueuedThumbnail
                                key={thumbnail.id}
                                thumbnail={thumbnail}
                                thumbnails={item.thumbnails}
                                className="size-4 rounded"
                                onImageExpand={props.onImageExpand}
                              />
                            ))}
                          </span>
                        ) : null}
                        {item.guestName === undefined ? null : (
                          <span className="shrink-0 text-guest-foreground">{item.guestName}</span>
                        )}
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <span
                                className="min-w-0 flex-1 truncate"
                                dir={markdownProseDirection(previewText)}
                              />
                            }
                          >
                            {queuedMessageParts(previewText, props.environmentId, {
                              citations: false,
                            })}
                          </TooltipTrigger>
                          <TooltipPopup
                            side="top"
                            className="max-w-96 whitespace-pre-wrap break-words"
                            dir={markdownProseDirection(previewText)}
                          >
                            {previewText}
                          </TooltipPopup>
                        </Tooltip>
                      </>
                    )}
                  </ComposerBanner.Content>
                  <ComposerBanner.Actions>
                    {item.runId &&
                    activeRun &&
                    workflow?.canPromoteToSteer &&
                    supportsNextToolQueue &&
                    !isSlashCommand(sentText) ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={
                          busyRunId !== null ||
                          !canSendRun(item.startsOwnTurn, item.stopBlocksPromotion)
                        }
                        aria-label={
                          item.afterNextTool
                            ? gt`Run after current turn`
                            : gt`Steer after next tool call`
                        }
                        onClick={() => void sendQueuedMessage(item.runId!, !item.afterNextTool)}
                      >
                        {item.afterNextTool ? <HammerIcon /> : <Clock3Icon />}
                        {item.afterNextTool ? gt`After tool` : gt`After turn`}
                      </Button>
                    ) : null}
                    {isEditing ? (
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
                      <>
                        {/* The span keeps the tooltip on a disabled button. */}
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
                              props.editBlockedReason !== null ||
                              busyRunId !== null ||
                              props.editingRunId !== null ||
                              props.isSavingEdit === true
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
                          render={<span className="flex shrink-0" />}
                          label={
                            item.serverIndex === 0 && steerShortcutLabel
                              ? workflow?.canSendNow
                                ? gt`Start a turn with this message (${{ shortcut: steerShortcutLabel }})`
                                : workflow?.promoteSkipsCompaction
                                  ? gt`Skip compaction and send this message (${{ shortcut: steerShortcutLabel }})`
                                  : movesCommandFirst
                                    ? gt`Move this command to the front of the queue (${{ shortcut: steerShortcutLabel }})`
                                    : gt`Send as a steer instead (${{ shortcut: steerShortcutLabel }})`
                              : workflow?.canSendNow
                                ? gt`Start a turn with this message`
                                : workflow?.promoteSkipsCompaction
                                  ? gt`Skip compaction and send this message`
                                  : movesCommandFirst
                                    ? gt`Move this command to the front of the queue`
                                    : gt`Send as a steer instead`
                          }
                        >
                          <Button
                            size="xs"
                            variant="ghost-muted"
                            disabled={
                              item.runId === null ||
                              busyRunId !== null ||
                              !canSendRun(item.startsOwnTurn, item.stopBlocksPromotion)
                            }
                            onClick={() => {
                              if (item.runId !== null) {
                                void sendQueuedMessage(item.runId);
                              }
                            }}
                          >
                            <CornerUpRightIcon />
                            {workflow?.canSendNow
                              ? gt`Send now`
                              : gt({
                                  context: "verb, sends a queued message into the running turn",
                                })`Steer`}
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
                        <SharedTooltipTrigger
                          render={
                            <ComposerBanner.Dismiss
                              aria-label={gt`Remove queued message`}
                              disabled={
                                item.runId === null ||
                                busyRunId !== null ||
                                props.editingRunId !== null
                              }
                              onClick={() => {
                                if (item.runId !== null) void remove(item.runId);
                              }}
                            />
                          }
                          label={gt`Remove from queue`}
                        />
                      </>
                    )}
                  </ComposerBanner.Actions>
                </ComposerBanner.Row>
              );
            })}
          </ComposerBanner.Children>
        </ComposerBanner.Scroll>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

function queuedMessageParts(
  text: string,
  environmentId: EnvironmentId,
  options: { readonly citations: boolean },
): ReactNode[] {
  const chips: Array<{ start: number; end: number; node: ReactNode }> = [];
  if (options.citations) {
    for (const { citation, start, end } of collectAssistantCitations(text)) {
      chips.push({ start, end, node: <AssistantCitationChip key={start} citation={citation} /> });
    }
  }
  for (const mention of collectComposerModelMentions(text)) {
    chips.push({
      start: mention.start,
      end: mention.end,
      node: (
        <ModelMentionChip
          key={mention.start}
          environmentId={environmentId}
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
  return parts;
}

function QueuedMessageText(props: {
  readonly text: string;
  readonly environmentId: EnvironmentId;
}) {
  const parts = queuedMessageParts(props.text, props.environmentId, { citations: true });
  const prose = parts.filter((part) => typeof part === "string").join(" ");
  return (
    <p className="whitespace-pre-wrap wrap-anywhere" dir={markdownProseDirection(prose)}>
      {parts}
    </p>
  );
}

type QueuedRunMessage = NonNullable<
  NonNullable<ReturnType<typeof deriveThreadQueueWorkflowState>>["queuedRuns"][number]["message"]
>;
function QueuedMessage(props: {
  readonly environmentId: EnvironmentId;
  readonly message: QueuedRunMessage | undefined;
  readonly previewText: string;
  readonly thumbnails: ReadonlyArray<ChatImageAttachment>;
  readonly isEditing: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const presentation = props.message ? resolveUserMessagePresentation(props.message) : null;
  const attribution = presentation?.attribution ?? null;
  const scheduledTaskId = presentation?.scheduledTaskId;
  const senderThreadId = props.message?.senderThreadId;
  const senderRef =
    props.message?.linkedSender ??
    (senderThreadId === undefined ? null : scopeThreadRef(props.environmentId, senderThreadId));
  const [expanded, setExpanded] = useState(false);
  const taskTitle = useScheduledTaskTitle(props.environmentId, scheduledTaskId);
  const senderShellTitle = useQuietThreadShellSelector(
    attribution === "agent" ? senderRef : null,
    selectShellTitle,
  );
  const hasLinkedSenderEnvironment =
    useEnvironmentLabel(props.message?.linkedSender?.environmentId ?? null) !== null;
  const senderTitle = senderShellTitle || props.message?.linkedSender?.title.trim();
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
    <div className="group/queued flex min-w-0 flex-1 flex-col gap-1">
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
          "flex min-w-0 max-w-full flex-col rounded-2xl border border-dashed text-sm",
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
                  <QueuedThumbnail
                    key={thumbnail.id}
                    thumbnail={thumbnail}
                    thumbnails={props.thumbnails}
                    className="size-8 rounded-md"
                    onImageExpand={props.onImageExpand}
                  />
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
            {attribution === "agent" &&
            senderRef &&
            // Only an environment this client is connected to can open the sender's thread there.
            (props.message?.linkedSender === undefined || hasLinkedSenderEnvironment) ? (
              <InlineButton
                tone="muted"
                onClick={() => props.onOpenThread(senderRef.threadId, senderRef.environmentId)}
              >
                <T>Open thread</T>
              </InlineButton>
            ) : null}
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
    </div>
  );
}

function QueuedThumbnail(props: {
  readonly thumbnail: ChatImageAttachment;
  readonly thumbnails: ReadonlyArray<ChatImageAttachment>;
  readonly className: string;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
}) {
  const { thumbnail } = props;
  const gt = useGT();
  return (
    <button
      type="button"
      aria-label={gt`Preview ${{ name: thumbnail.name }}`}
      disabled={!thumbnail.previewUrl}
      className={cn(
        "shrink-0 overflow-hidden border border-border/70 bg-background enabled:cursor-zoom-in",
        props.className,
      )}
      // Keeps the composer focused.
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => {
        const preview = buildExpandedImagePreview(props.thumbnails, thumbnail.id);
        if (preview) props.onImageExpand(preview);
      }}
    >
      {thumbnail.previewUrl ? (
        <img src={thumbnail.previewUrl} alt={thumbnail.name} className="size-full object-cover" />
      ) : (
        <span className="block size-full bg-muted/60" />
      )}
    </button>
  );
}
