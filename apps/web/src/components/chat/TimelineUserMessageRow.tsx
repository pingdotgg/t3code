import type { ProviderMentionSkill } from "@t3tools/client-runtime/providerSkills";
import { copySnapshot as copySnapshotToClipboard } from "./copySnapshot";
import { InlineAudioPreview } from "../files/InlineAudioPreview";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import type { MarkdownExtensions } from "~/markdown/wordsHast";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { findRevealRef } from "./markdownFindContext";
import {
  type EnvironmentId,
  type MessageId,
  type ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { OrchestrationV2LinkedSender } from "@t3tools/contracts/orchestrationV2";
import { isThreadMoveMessage } from "@t3tools/contracts/orchestratorMcp";
import { messageSenderReference, threadReferenceRef } from "@t3tools/client-runtime/thread-origin";
import {
  resolveUserMessageDelivery,
  resolveUserMessagePresentation,
  splitUserMessageFileQuotes,
} from "@t3tools/client-runtime/user-message";
import { Link } from "@tanstack/react-router";
import { SideThreadsOpenContext } from "../../hooks/useSideThreadTrigger";
import { useThreadTitle } from "../../state/threadTitles";
import { useEnvironmentLabel, useEnvironmentMachine } from "../../state/environments";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { useEnvironmentQuery, useEnvironmentQueryData } from "../../state/query";
import { botsEnvironment } from "../../state/bots";
import { serverEnvironment } from "../../state/server";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { memo, use, useState, type ReactNode } from "react";
import {
  createMessageAttachmentPreviewProjector,
  selectMessageImageResources,
} from "../../session-logic";
import {
  type ChatFileAttachment,
  isFileAttachment,
  isImageAttachment,
  isVideoAttachment,
} from "../../types";
import ChatMarkdown from "../ChatMarkdown";
import {
  ArrowRightIcon,
  BotIcon,
  CalendarClockIcon,
  ChevronDownIcon,
  Clock3Icon,
  DownloadIcon,
  EyeIcon,
  type LucideIcon,
  MessagesSquareIcon,
  MonitorUpIcon,
  Redo2Icon,
  PencilIcon,
  LinkIcon,
} from "lucide-react";
import { Button, InlineButton } from "../ui/button";
import { TimelineSystemDivider } from "./TimelineSystemDivider";
import { FreshSessionRow, useModelSwitchNote } from "./V2LifecycleRow";
import { useAssetUrlRefresh, useAssetUrls, useAssetUrlState } from "../../assets/assetUrls";
import { AttachmentImage } from "../media/AttachmentImage";
import { MediaVideoPlayer } from "../media/MediaVideoPlayer";
import {
  buildAttachmentVideoAsset,
  buildAttachmentVideoPreview,
  buildExpandedImagePreview,
} from "./ExpandedImagePreview";
import {
  SNAP_SHOT_ATTACHMENT_FRAME_CLASS,
  SnapShotAttachmentDetails,
} from "./SnapShotAttachmentDetails";
import { GuestMessageName, guestBubbleClassName } from "./guestMessageStyle";
import { MessageCopyButton } from "./MessageCopyButton";
import { promptLinkFor } from "../promptLinks/copyPromptLink";
import { PierreEntryIcon } from "./PierreEntryIcon";
import { formatBytes } from "../../lib/formatBytes";
import {
  asKnownContextRecord,
  resolveUserMessageContext,
  selectedMessageContextFragment,
} from "~/lib/composerContextRecords";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { replaceComposerBotMentions } from "@t3tools/client-runtime/composer-editor/mentions";
import { BotAvatar, botAvatarToneClass } from "../bots/botPresentation";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextClipboardHtml,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { chatMarkdownClipboardPayload } from "@t3tools/shared/markdownClipboard";
import type { ChatMarkdownContextReference } from "../ChatMarkdown";
import { cn } from "~/lib/utils";
import { markdownProseDirection, textDirection } from "~/textDirection";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../../timestampFormat";
import { WorkflowOpeningBlock } from "./WorkflowOpeningBlock";
import { useTallEnoughToFold } from "./useTallEnoughToFold";
import { TimelineRowCtx, TimelineRowActivityCtx, type TimelineRow } from "./timelineRowContext";
import {
  MESSAGE_HEADING_LEVEL,
  MessageAuthorHeading,
  OwnerMessageAuthorContext,
  TimelineRowTimestamp,
} from "./TimelineRowParts";
import { loneVideoFrame } from "@t3tools/client-runtime/lone-video-frame";
import { linkPastedSecretReferences } from "@t3tools/client-runtime/secret-request";
import { SavedSecretChip } from "./SavedSecretChip";
import { UserMessageContextReferenceChip } from "./UserMessageContextChips";
import {
  LONE_IMAGE_MIN_SIDE_PX,
  LONE_VIDEO_LIMITS,
  loneImageFrameSize,
  readVideoSize,
  resolvePreviewAnnotationImage,
  userMessageFileLabel,
  writeVideoSize,
} from "./TimelineUserMessageRow.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

// Drawn inside the media so dark screenshots keep an edge on the dark background.
const MEDIA_EDGE_CLASS_NAME =
  "relative after:pointer-events-none after:absolute after:inset-0 after:z-10 after:rounded-[inherit] after:ring-1 after:ring-inset after:ring-black/9 dark:after:ring-white/12";

// Attachments carry no dimensions, so the frame keeps its 192px reservation until the image
// loads. Most screenshots fill that height; only a short image that loads on screen shrinks it.
function LoneMessageImage({
  name,
  mimeType,
  src,
}: {
  readonly name: string;
  readonly mimeType: string;
  readonly src: string;
}) {
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const measure = (image: HTMLImageElement | null) => {
    if (natural !== null || !image?.complete) return;
    if (image.naturalWidth <= 0 || image.naturalHeight <= 0) return;
    setNatural({ width: image.naturalWidth, height: image.naturalHeight });
  };
  const frame = natural ? loneImageFrameSize(natural) : null;
  return (
    <AttachmentImage
      ref={measure}
      name={name}
      mimeType={mimeType}
      src={src}
      alt={name}
      decoding="async"
      loading="lazy"
      onLoad={(event) => measure(event.currentTarget)}
      className={cn(
        "block max-w-full transform-gpu object-contain",
        frame ? "h-auto" : "h-48 w-auto min-w-24",
      )}
      style={
        frame
          ? {
              width: frame.width,
              // A narrower column shrinks the frame through its aspect ratio.
              aspectRatio: `${frame.width} / ${frame.height}`,
              minHeight: Math.min(LONE_IMAGE_MIN_SIDE_PX, frame.height),
            }
          : undefined
      }
    />
  );
}

// A scroller's own border-radius does not clip its classic scrollbar; an ancestor's clip does.
const FOLDED_BODY_CLIP_CLASS_NAME = "overflow-hidden rounded-b-2xl";

const BUBBLE_CHIP_CLASS_NAME =
  "[&_[data-slot=context-chip]]:[--context-chip-message-ink:var(--context-chip-message)]";

function UserFileCard({
  file,
  copyMarkdown,
  className,
}: {
  readonly file: ChatFileAttachment;
  readonly copyMarkdown: string | undefined;
  readonly className?: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const m = useMessages();
  const pastedText = file.source?._tag === "pasted-text";
  const label = userMessageFileLabel(file, m);
  const extension =
    /\.([a-z0-9]{1,8})$/i.exec(file.name)?.[1]?.toUpperCase() ??
    gt({ context: "file type badge when the name has no extension" })`File`;
  const identity = (
    <>
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-background/60">
        <PierreEntryIcon pathValue={file.name} kind="file" theme={ctx.resolvedTheme} />
      </span>
      <span className="min-w-0 flex-1">
        <span
          className="block truncate text-sm font-medium group-hover/file:underline"
          dir={textDirection(label)}
        >
          {label}
        </span>
        <span className="block text-xs text-muted-foreground tabular-nums">
          {file.downloadable === false ? (
            <T>Sending…</T>
          ) : (
            <>
              {!pastedText && `${extension} · `}
              {formatBytes(file.sizeBytes)}
            </>
          )}
        </span>
      </span>
    </>
  );
  return (
    <div
      data-markdown-copy={copyMarkdown}
      className={cn(
        "flex w-64 max-w-full items-center gap-1 rounded-2xl bg-message py-2 ps-2 pe-1 text-message-foreground",
        className,
      )}
    >
      {file.downloadable === false ? (
        <>
          <div className="flex min-w-0 flex-1 items-center gap-3">{identity}</div>
          <Button size="icon-xs" variant="ghost-muted" disabled aria-label={gt`Sending attachment`}>
            <DownloadIcon />
          </Button>
        </>
      ) : (
        <>
          <button
            type="button"
            aria-label={gt`Preview ${{ label }}`}
            onClick={() => ctx.onFileOpen(file)}
            className="group/file focus-visible:ring-ring/70 flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-xl text-left focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-none"
          >
            {identity}
          </button>
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Download ${{ label }}`}
                onClick={() => ctx.onFileDownload(file)}
              />
            }
            label={
              <>
                <T>
                  Download <Var>{label}</Var>
                </T>
              </>
            }
          >
            <DownloadIcon />
          </SharedTooltipTrigger>
        </>
      )}
    </div>
  );
}

// Past this many, a message shows one fewer and folds the rest behind a toggle.
const USER_FILE_CARDS_FOLD_AT = 4;

function UserFileCards({
  files,
  copyMarkdownFor,
  lastCardClassName,
}: {
  readonly files: ReadonlyArray<ChatFileAttachment>;
  readonly copyMarkdownFor: (file: ChatFileAttachment) => string | undefined;
  readonly lastCardClassName?: string | undefined;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const foldable = files.length > USER_FILE_CARDS_FOLD_AT;
  const shown = foldable && !expanded ? files.slice(0, USER_FILE_CARDS_FOLD_AT - 1) : files;
  const hiddenCount = files.length - shown.length;
  return (
    <>
      {shown.map((file, index) => (
        <UserFileCard
          key={file.id}
          file={file}
          copyMarkdown={copyMarkdownFor(file)}
          className={index === shown.length - 1 && !foldable ? lastCardClassName : undefined}
        />
      ))}
      {foldable ? (
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          aria-expanded={expanded}
          data-scroll-anchor-ignore
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded
            ? gt`Show less`
            : gt`${plural(
                { count: hiddenCount },
                {
                  one: part`Show ${{ count: hiddenCount }} more`,
                  other: part`Show ${{ count: hiddenCount }} more`,
                },
              )}`}
        </Button>
      ) : null}
    </>
  );
}

function UserVideoAttachment({
  file,
  standalone = false,
  lone = false,
  cornerClassName,
}: {
  readonly file: ChatFileAttachment;
  readonly standalone?: boolean;
  readonly lone?: boolean;
  readonly cornerClassName?: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  const [natural, setNatural] = useState<{
    readonly width: number;
    readonly height: number;
  } | null>(() => (lone ? readVideoSize(file.id) : null));
  // Row updates rebuild attachment objects, so the asset follows only the
  // fields it reads.
  const { downloadable, id, mimeType, name } = file;
  const environmentId = ctx.activeThreadEnvironmentId;
  const asset =
    downloadable === false
      ? null
      : buildAttachmentVideoAsset(environmentId, { id, mimeType, name });
  const resource = asset?.resource ?? null;
  const assetUrl = useAssetUrlState(ctx.activeThreadEnvironmentId, resource);
  const refreshAssetUrl = useAssetUrlRefresh(ctx.activeThreadEnvironmentId, resource);
  const src = assetUrl._tag === "Success" ? assetUrl.url : (file.previewUrl ?? null);
  const frame = lone && natural ? loneVideoFrame(natural, LONE_VIDEO_LIMITS) : null;

  if (asset === null && src === null) {
    return (
      <div
        className={cn(
          "flex aspect-[4/3] w-full items-center justify-center bg-black px-2 py-3 text-center text-2xs text-white/70",
          lone && "w-80 max-w-full",
          standalone
            ? cn(MEDIA_EDGE_CLASS_NAME, "rounded-2xl", cornerClassName)
            : "rounded-lg border border-border/80",
        )}
      >
        {file.name}
      </div>
    );
  }

  const player = (
    <MediaVideoPlayer
      src={src}
      sourceFailed={
        file.previewUrl === undefined && resource !== null && assetUrl._tag === "Failure"
      }
      label={file.name}
      preload="visible"
      onOpen={() => {
        const preview = buildAttachmentVideoPreview(ctx.activeThreadEnvironmentId, file);
        if (preview) ctx.onImageExpand(preview);
      }}
      onNaturalDimensions={
        lone
          ? (dimensions) => {
              setNatural((current) =>
                current?.width === dimensions.width && current.height === dimensions.height
                  ? current
                  : dimensions,
              );
              writeVideoSize(file.id, dimensions);
            }
          : undefined
      }
      className={cn("block", frame ? "size-full" : "aspect-[4/3] w-full")}
      videoClassName={cn(
        "aspect-auto size-full",
        frame && "bg-transparent object-scale-down",
        !standalone && "rounded-lg border border-border/80",
      )}
      stateClassName={cn(
        "aspect-auto min-h-full bg-black text-white",
        !standalone && "rounded-lg border border-border/80",
      )}
      onRetry={asset ? refreshAssetUrl : undefined}
      actionsSource={asset ? { kind: "video", name: file.name, src, asset } : undefined}
    />
  );
  return standalone ? (
    <div
      className={cn(
        MEDIA_EDGE_CLASS_NAME,
        "overflow-hidden rounded-2xl",
        cornerClassName,
        lone && (frame ? "max-w-full" : "w-80 max-w-full"),
      )}
      style={
        frame
          ? {
              width: frame.width,
              aspectRatio: `${frame.width} / ${frame.height}`,
              minWidth: LONE_VIDEO_LIMITS.minSide,
              minHeight: LONE_VIDEO_LIMITS.minSide,
            }
          : undefined
      }
    >
      {player}
    </div>
  ) : (
    player
  );
}

export function UserMessageRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const item = row.projectedItem?.item;
  const modelSwitch = item?.type === "user_message" ? item.modelSwitch : undefined;
  const note = useModelSwitchNote(ctx.activeThreadEnvironmentId, modelSwitch);
  const specialRow =
    ctx.workflowOpening?.messageId === row.message.id ? (
      <WorkflowOpeningBlock
        opening={ctx.workflowOpening}
        environmentId={ctx.activeThreadEnvironmentId}
        onOpenThread={(threadId, intent) =>
          ctx.onOpenThread(ThreadId.make(threadId), undefined, intent)
        }
      />
    ) : isThreadMoveMessage(row.message) ? (
      <ThreadMovedRow
        from={row.message.linkedSender ?? null}
        toEnvironmentId={ctx.activeThreadEnvironmentId}
        onOpenThread={ctx.onOpenThread}
      />
    ) : null;
  return (
    <>
      {item?.type === "user_message" && item.freshContext ? <FreshSessionRow /> : null}
      {specialRow ? (
        <>
          {specialRow}
          {note ? <div className="flex justify-end pe-1 pt-1">{note}</div> : null}
        </>
      ) : resolveUserMessagePresentation(row.message).attribution === "automation" ? (
        <AutomationMessageRow row={row} note={note} />
      ) : (
        <UserTimelineRow row={row} note={note} />
      )}
    </>
  );
}

/**
 * Where a thread that moved from another machine picks up; what is above it happened there.
 * Drawn as a context handoff is, with the two machines in place of the two models.
 */
function ThreadMovedRow(props: {
  readonly from: OrchestrationV2LinkedSender | null;
  readonly toEnvironmentId: EnvironmentId;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
}) {
  const gt = useGT();
  const canOpen = use(SideThreadsOpenContext);
  const { from } = props;
  const fromEnvironmentId = from?.environmentId ?? null;
  const fromLabel = useEnvironmentLabel(fromEnvironmentId);
  const toLabel = useEnvironmentLabel(props.toEnvironmentId);
  const fromMachine = useEnvironmentMachine(fromEnvironmentId);
  const toMachine = useEnvironmentMachine(props.toEnvironmentId);
  const endpoint = (kind: EnvironmentMachineKind, label: string) => (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <EnvironmentMachineIcon kind={kind} className="size-3 shrink-0" />
      <span dir="auto" className="truncate font-medium">
        {label}
      </span>
    </span>
  );
  const showDestination =
    toLabel !== null && (fromLabel === null || props.toEnvironmentId !== fromEnvironmentId);
  return (
    <TimelineSystemDivider
      icon={MonitorUpIcon}
      centerDetail
      // A read-only view has no environment of its own to name as the destination.
      label={fromLabel !== null && !showDestination ? gt`Thread moved from` : gt`Thread moved`}
      detail={
        <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
          {fromLabel === null ? gt`from another machine` : endpoint(fromMachine, fromLabel)}
          {showDestination ? (
            <>
              <ArrowRightIcon aria-hidden="true" className="size-3 shrink-0" />
              {endpoint(toMachine, toLabel)}
            </>
          ) : null}
        </span>
      }
      {...(from !== null && canOpen
        ? {
            actionLabel: gt`Open original thread`,
            onAction: () => props.onOpenThread(from.threadId, from.environmentId),
          }
        : {})}
    />
  );
}

/** Automation prompts are long, repeated runbooks; a folded bubble keeps them out of the way. */
function AutomationMessageRow({
  row,
  note,
}: {
  row: Extract<TimelineRow, { kind: "message" }>;
  note: ReactNode;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const revealRef = findRevealRef(() => setExpanded(true));
  const { text, scheduledTaskId } = resolveUserMessagePresentation(row.message);
  const summary =
    useScheduledTaskTitle(ctx.activeThreadEnvironmentId, scheduledTaskId) ??
    text.trim().split(/\r?\n/, 1)[0] ??
    "";

  const revertTurnCount = row.revertTurnCount;
  const promptLink = promptLinkFor(text);
  // Find reads the DOM, so a folded prompt stays mounted but hidden while find is open.
  const bodyMounted = expanded || ctx.findActive;

  return (
    <div className="group flex flex-col items-end gap-1" data-user-message-attribution="automation">
      <UserMessageDeliveryMarker row={row} />
      <div
        className={cn(
          "min-w-0 max-w-[80%] rounded-2xl bg-message text-message-foreground",
          BUBBLE_CHIP_CLASS_NAME,
          expanded && "w-full",
        )}
        data-user-message-bubble=""
      >
        <MessageAuthorHeading>{gt`Automation`}</MessageAuthorHeading>
        <FoldedMessageHeader
          icon={CalendarClockIcon}
          label={gt`Automation`}
          fitLabel
          summary={summary}
          expanded={expanded}
          onToggle={() => setExpanded((value) => !value)}
        />
        {bodyMounted ? (
          <div className={FOLDED_BODY_CLIP_CLASS_NAME}>
            {/* `beforematch` does not bubble, so the reveal listener sits on the hidden fold itself. */}
            <div
              ref={revealRef}
              hidden={!expanded}
              className={cn("px-3 pb-3", !ctx.findActive && "max-h-96 overflow-auto")}
              data-thread-find-text="true"
            >
              <UserMessageBody text={text} skills={ctx.skills} markdownCwd={ctx.markdownCwd} />
            </div>
          </div>
        ) : null}
      </div>
      {note ? <div className="flex max-w-full justify-end pe-1">{note}</div> : null}
      {expanded ? (
        <div className={cn("flex w-full max-w-[80%] justify-end pe-1", ACTIONS_REVEAL_CLASS_NAME)}>
          <div className="flex shrink-0 items-center gap-2">
            {scheduledTaskId ? (
              <Link
                to="/settings/scheduled-tasks"
                search={{ environmentId: ctx.activeThreadEnvironmentId, taskId: scheduledTaskId }}
                className="rounded-sm text-xs text-muted-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
              >
                <T>Open automation</T>
              </Link>
            ) : null}
            <TimelineRowTimestamp
              createdAt={row.message.createdAt}
              timestampFormat={ctx.timestampFormat}
              alwaysVisible
            />
            <div className="flex items-center gap-0.5">
              {typeof revertTurnCount === "number" && (
                <RevertUserMessageButton turnCount={revertTurnCount} messageId={row.message.id} />
              )}
              <MessageCopyButton text={text} variant="ghost" />
              {promptLink !== null && (
                <MessageCopyButton
                  text={promptLink}
                  label={gt`Copy prompt link`}
                  icon={LinkIcon}
                  variant="ghost"
                />
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function useScheduledTaskTitle(
  environmentId: EnvironmentId,
  scheduledTaskId: ScheduledTaskId | undefined,
): string | undefined {
  const tasksQuery = useEnvironmentQuery(
    scheduledTaskId ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} }) : null,
  );
  return tasksQuery.data?.tasks.find((task) => task.id === scheduledTaskId)?.title;
}

export function FoldedMessageHeader(props: {
  icon: LucideIcon;
  label: string;
  /** A generic label (not a thread title) never truncates, whatever its length in the UI language. */
  fitLabel?: boolean;
  summary: string;
  expanded: boolean;
  onToggle: () => void;
  /** Opens what `label` names, which then is a link beside the toggle instead of part of it. */
  onOpenLabel?: (() => void) | undefined;
}) {
  const gt = useGT();
  const Icon = props.icon;
  const icon = <Icon className="size-4 shrink-0 stroke-2 text-muted-foreground" />;
  const labelClassName = cn(
    "shrink-0 text-muted-foreground",
    props.fitLabel !== true && "max-w-1/2 truncate",
  );
  const labelDirection = props.fitLabel === true ? undefined : textDirection(props.label);
  const toggle = (
    <button
      type="button"
      aria-expanded={props.expanded}
      // A message of attachments alone has no summary, and its label is then a link beside this.
      aria-label={props.onOpenLabel && !props.summary ? props.label : undefined}
      data-scroll-anchor-ignore
      onClick={props.onToggle}
      className={cn(
        "flex min-w-0 items-center gap-1.5 rounded-2xl py-2 pr-3 text-left text-sm focus-visible:outline-2 focus-visible:outline-ring",
        // Beside a link, it still takes clicks anywhere else on the row.
        props.onOpenLabel ? "flex-1 before:absolute before:inset-0" : "w-full pl-3",
      )}
    >
      {props.onOpenLabel ? null : (
        <>
          {icon}
          <span className={labelClassName} dir={labelDirection}>
            {props.label}
          </span>
        </>
      )}
      {/* Mentioned macOS paths can be NFD; compose them like the chips in the body. */}
      <span className="min-w-0 flex-1 truncate" dir={textDirection(props.summary)}>
        {props.summary.normalize("NFC")}
      </span>
      <ChevronDownIcon
        className={cn(
          "size-3.5 shrink-0 text-muted-foreground transition-transform",
          props.expanded && "rotate-180",
        )}
      />
    </button>
  );
  if (!props.onOpenLabel) return toggle;
  return (
    <div className="relative flex w-full min-w-0 items-center gap-1.5 pl-3 text-sm">
      {icon}
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            onClick={props.onOpenLabel}
            className={cn(
              labelClassName,
              "relative z-1 cursor-pointer rounded-sm underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring",
            )}
            dir={labelDirection}
          />
        }
        label={gt`Open thread ${{ title: props.label }}`}
      >
        {props.label}
      </SharedTooltipTrigger>
      {toggle}
    </div>
  );
}

const BOT_OWNER_ACTION_PATTERN =
  /^\[Action requested ([^\]]+)\]:\s*\r?\n\r?\n([\s\S]*?)(?:\r?\n\r?\nRespond or take action directly for your owner here\.\s*)?$/;
const BOT_REPLY_PATTERN = /^\[Reply from ([^(\r\n]+?)\s*\(([^)\r\n]+)\)\]:\s*\r?\n\r?\n([\s\S]*)$/;

type CompactBotTriggerMessage =
  | { readonly kind: "proactive"; readonly body: string }
  | { readonly kind: "action"; readonly sourceLabel: string; readonly body: string }
  | {
      readonly kind: "reply";
      readonly botId: string;
      readonly botName: string;
      readonly body: string;
    }
  | { readonly kind: "onboarding"; readonly body: string };

function parseCompactBotTriggerMessage(
  messageId: string,
  text: string,
): CompactBotTriggerMessage | null {
  const trimmed = text.trim();
  const replyMatch = BOT_REPLY_PATTERN.exec(trimmed);
  if (replyMatch !== null) {
    return {
      kind: "reply",
      botName: replyMatch[1]!.trim(),
      botId: replyMatch[2]!.trim(),
      body: replyMatch[3]!.trim(),
    };
  }
  const actionMatch = BOT_OWNER_ACTION_PATTERN.exec(trimmed);
  if (actionMatch !== null) {
    const rawSource = actionMatch[1]!.trim();
    const body = actionMatch[2]!.trim();
    if (rawSource.toLowerCase() === "from proactive check") {
      return { kind: "proactive", body };
    }
    return {
      kind: "action",
      sourceLabel: rawSource.replace(/^from\s+/i, "").trim(),
      body,
    };
  }
  if (messageId.startsWith("bot-wake:") && messageId.endsWith(":onboarding")) {
    return { kind: "onboarding", body: trimmed };
  }
  return null;
}

function BotMentionChip({
  environmentId,
  botId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
  readonly label: string;
}) {
  const bots = useEnvironmentQueryData(botsEnvironment.list({ environmentId, input: {} }))?.bots;
  const bot = bots?.find((entry) => entry.id === botId);
  return (
    <span
      data-thread-find-ignore
      data-bot-mention-chip="true"
      className={cn(
        "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 align-baseline text-xs font-medium ring-1 ring-inset",
        botAvatarToneClass(botId, bot?.avatarColor),
      )}
    >
      <BotAvatar
        seed={botId}
        bot={bot}
        environmentId={environmentId}
        animated={false}
        className="size-4"
      />
      <span>{label}</span>
    </span>
  );
}

function BotReplyAvatar({
  environmentId,
  botId,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
}) {
  const bots = useEnvironmentQueryData(botsEnvironment.list({ environmentId, input: {} }))?.bots;
  const bot = bots?.find((entry) => entry.id === botId);
  return (
    <BotAvatar seed={botId} bot={bot} environmentId={environmentId} animated={false} size="xs" />
  );
}

function UserTimelineRow({
  row,
  note,
}: {
  row: Extract<TimelineRow, { kind: "message" }>;
  note: ReactNode;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const m = useMessages();
  const { onImageExpand, onFileOpen } = ctx;
  const coarsePointer = useMediaQuery({ pointer: "coarse" });
  const sender = messageSenderReference(row.message);
  const senderRef =
    sender === null ? null : threadReferenceRef(sender, ctx.activeThreadEnvironmentId);
  const resources = selectMessageImageResources(row.message.attachments);
  const previewUrls = useAssetUrls(ctx.activeThreadEnvironmentId, resources);
  const [projectPreviews] = useState(createMessageAttachmentPreviewProjector);
  const previewUrlsById = new Map(
    resources.flatMap((resource, index) => {
      const url = previewUrls[index];
      return url ? [[resource.attachmentId, url] as const] : [];
    }),
  );
  const messageWithPreviews = projectPreviews(row.message, (attachment) =>
    previewUrlsById.get(attachment.id),
  );
  const userImages = (messageWithPreviews.attachments ?? []).filter(isImageAttachment);
  const userFiles = (row.message.attachments ?? []).filter(isFileAttachment);
  const userVideos = userFiles.filter(isVideoAttachment);
  const userAudio = userFiles.filter(
    (file) =>
      voiceMessageDuration(file) !== null ||
      (file.downloadable !== false && filePreviewKind(file) === "audio"),
  );
  const otherUserFiles = userFiles.filter(
    (file) => !isVideoAttachment(file) && !userAudio.includes(file),
  );
  const unknownAttachments = (row.message.attachments ?? []).filter(
    (attachment) => !isImageAttachment(attachment) && !isFileAttachment(attachment),
  );
  const userMessage = resolveUserMessagePresentation(row.message);
  const ownerAuthor =
    use(OwnerMessageAuthorContext) ?? gt({ context: "author of the user's own message" })`You`;
  const author = userMessage.attribution === "t3code" ? "T3 Code" : ownerAuthor;
  // Messages from other agents fold to one line so the user's own messages stay easy to find.
  const folded = userMessage.attribution === "agent";
  const [expanded, setExpanded] = useState(false);
  const revealFoldRef = findRevealRef(() => setExpanded(true));
  const canOpenThreads = use(SideThreadsOpenContext);
  const senderTitle =
    useThreadTitle(folded && canOpenThreads ? senderRef : null, ctx.activeThreadEnvironmentId) ||
    sender?.title?.trim();
  const senderLabel =
    senderTitle || gt({ context: "sender of a message from another agent" })`Agent`;
  const resolvedContext = resolveUserMessageContext({ ...row.message, text: userMessage.text });
  const body = splitUserMessageFileQuotes(resolvedContext.text, resolvedContext.records);
  const annotationImages = new Map(
    resolvedContext.records.flatMap((candidate) => {
      const record = asKnownContextRecord(candidate);
      if (record?.kind !== "preview-annotation") return [];
      const image = resolvePreviewAnnotationImage({
        record,
        recordsById: resolvedContext.recordsById,
        userImages,
        legacy: row.message.context === undefined,
      });
      return image ? [[record.contextId, image] as const] : [];
    }),
  );
  const annotationScreenshotIds = new Set(
    Array.from(annotationImages.values(), (image) => image.id),
  );
  const isAnnotationScreenshot = (image: { readonly id: string }) =>
    annotationScreenshotIds.has(image.id);
  const revertTurnCount = row.revertTurnCount;
  const attachmentReferences = collectComposerContextReferences(resolvedContext.text).flatMap(
    (occurrence) => {
      const record = asKnownContextRecord(resolvedContext.recordsById.get(occurrence.contextId));
      return record?.kind === "file" || record?.kind === "image"
        ? [
            {
              attachmentId: record.attachmentId,
              contextId: occurrence.contextId,
              source: occurrence.source,
            },
          ]
        : [];
    },
  );
  const chippedAttachmentIds = new Set(
    attachmentReferences.map((reference) => reference.attachmentId),
  );
  const regularImages = userImages.filter((image) => !isAnnotationScreenshot(image));
  const unchippedFiles = otherUserFiles.filter((file) => !chippedAttachmentIds.has(file.id));
  // Images or videos sent without words show as media, not as a bubble around them.
  const mediaOnly =
    !folded &&
    userMessage.attribution !== "guest" &&
    resolvedContext.text.trim() === "" &&
    userAudio.length === 0 &&
    unchippedFiles.length === 0 &&
    unknownAttachments.length === 0 &&
    regularImages.length + userVideos.length > 0;
  // Media sent with words sits above the bubble as its own shape, like a chat app.
  const mediaAboveText =
    !folded &&
    userMessage.attribution !== "guest" &&
    !mediaOnly &&
    regularImages.length + userVideos.length > 0;
  const standaloneMedia = mediaOnly || mediaAboveText;
  // A lone image or video keeps its own shape; a 4:3 frame letterboxes or crops wide clips.
  const loneImage = standaloneMedia && userVideos.length === 0 && regularImages.length === 1;
  const loneVideo = standaloneMedia && regularImages.length === 0 && userVideos.length === 1;
  // Several images share one rounded shape, split by hairlines.
  const collage =
    standaloneMedia &&
    userVideos.length === 0 &&
    regularImages.length > 1 &&
    regularImages.every((image) => image.source?.kind !== "snap-shot");
  // Corners that touch the bubble or a neighbouring message tighten, like the bubble's.
  const mediaCornerClassName = cn(
    row.groupedWithPrevious && "rounded-tr-md",
    (mediaAboveText || row.groupedWithNext) && "rounded-br-md",
  );
  // Files sent without words show as cards, not as a bubble around a name chip.
  const fileCardsOnly =
    !folded &&
    userMessage.attribution !== "guest" &&
    otherUserFiles.length > 0 &&
    regularImages.length + userVideos.length + userAudio.length + unknownAttachments.length === 0 &&
    replaceComposerContextReferences(resolvedContext.text, (reference) =>
      attachmentReferences.some(
        (attached) =>
          attached.contextId === reference.contextId &&
          otherUserFiles.some((file) => file.id === attached.attachmentId),
      )
        ? ""
        : reference.label,
    ).trim() === "";
  const audioOnly =
    !folded &&
    userMessage.attribution !== "guest" &&
    userAudio.length > 0 &&
    regularImages.length + userVideos.length + otherUserFiles.length + unknownAttachments.length ===
      0 &&
    replaceComposerContextReferences(resolvedContext.text, (reference) =>
      attachmentReferences.some(
        (attached) =>
          attached.contextId === reference.contextId &&
          userAudio.some((file) => file.id === attached.attachmentId),
      )
        ? ""
        : reference.label,
    ).trim() === "";
  // Files sent with words sit above the bubble as cards, as media does; the words keep their names.
  const filesAboveText =
    !folded &&
    userMessage.attribution !== "guest" &&
    !fileCardsOnly &&
    !audioOnly &&
    otherUserFiles.length > 0;
  const fileCopyMarkdown = (file: ChatFileAttachment) =>
    attachmentReferences.find((reference) => reference.attachmentId === file.id)?.source;
  const plainText = replaceComposerBotMentions(
    replaceComposerContextReferences(resolvedContext.text, (reference) => reference.label),
    ({ botName }) => `@${botName}`,
  );
  const botMentionsByContextId = new Map<
    string,
    { readonly botId: string; readonly botName: string }
  >();
  const renderedMessageText = replaceComposerBotMentions(body.text, ({ botId, botName }) => {
    const contextId = toComposerContextId(`bot-mention:${botId}:${botName}`);
    botMentionsByContextId.set(contextId, { botId, botName });
    return formatComposerContextReference({
      kind: "bot-mention",
      contextId,
      label: `@${botName}`,
    });
  });
  const compactBotTrigger = parseCompactBotTriggerMessage(row.message.id, resolvedContext.text);
  const promptLink = promptLinkFor(plainText);
  const foldSummary = folded
    ? composerFileLinksToPlainText(
        plainText
          .split(/\r?\n/)
          .find((line) => line.trim().length > 0)
          ?.trim() ?? "",
      ).trim()
    : "";
  const mediaCopyRecords = mediaOnly
    ? resolvedContext.records.flatMap((record) => {
        const known = asKnownContextRecord(record);
        return (known?.kind === "image" || known?.kind === "file") &&
          (regularImages.some((image) => image.id === known.attachmentId) ||
            userVideos.some((file) => file.id === known.attachmentId))
          ? [known]
          : [];
      })
    : [];
  const copyRecords = mediaOnly ? mediaCopyRecords : resolvedContext.records;
  const contextClipboardFragment =
    copyRecords.length === 0
      ? null
      : encodeComposerContextFragment({
          version: 1,
          source: {
            environmentId: ctx.activeThreadEnvironmentId,
            ...(ctx.threadRef ? { threadId: ctx.threadRef.threadId } : {}),
            messageId: row.message.id,
          },
          records: copyRecords,
        });
  const copyText =
    resolvedContext.text || mediaCopyRecords.map(formatComposerContextReference).join("\n");
  const copySnapshot = async (id: string) => {
    const image = userImages.find((candidate) => candidate.id === id);
    const record = resolvedContext.records
      .map(asKnownContextRecord)
      .find((candidate) => candidate?.kind === "image" && candidate.attachmentId === id);
    if (!image?.previewUrl || record?.kind !== "image")
      throw new Error(gt`Snapshot is no longer available.`);
    const fragment = encodeComposerContextFragment({
      version: 1,
      source: { environmentId: ctx.activeThreadEnvironmentId, messageId: row.message.id },
      records: [{ ...record, ...(image.source ? { source: image.source } : {}) }],
    });
    if (!fragment) throw new Error(gt`The snapshot is too large to copy.`);
    await copySnapshotToClipboard(
      image.previewUrl,
      formatComposerContextReference(record),
      fragment,
    );
  };
  const onBodyCopyCapture = (event: React.ClipboardEvent<HTMLDivElement>) => {
    if (resolvedContext.records.length === 0 || !event.clipboardData) return;
    const ownerDocument = event.currentTarget.ownerDocument;
    const selection = ownerDocument.getSelection();
    if (!selection || selection.isCollapsed) return;
    const copiedMarkdown: string[] = [];
    for (let index = 0; index < selection.rangeCount; index += 1) {
      const container = ownerDocument.createElement("div");
      container.appendChild(selection.getRangeAt(index).cloneContents());
      // Diagram source is copied text, not authority to export context records.
      for (const element of container.querySelectorAll(
        "[data-markdown-copy]:not([data-markdown-mermaid])",
      )) {
        copiedMarkdown.push(element.getAttribute("data-markdown-copy") ?? "");
      }
    }
    const fragment = selectedMessageContextFragment({
      markdown: copiedMarkdown.join("\n"),
      records: resolvedContext.records,
      environmentId: ctx.activeThreadEnvironmentId,
      ...(ctx.threadRef ? { threadId: ctx.threadRef.threadId } : {}),
      messageId: row.message.id,
    });
    if (!fragment) return;
    // Claim the copy: without preventDefault the browser default overwrites the
    // custom MIME type. The default content must then be written back explicitly.
    const payload = chatMarkdownClipboardPayload(selection);
    event.preventDefault();
    event.clipboardData.setData("text/plain", payload?.text ?? selection.toString());
    if (payload) {
      event.clipboardData.setData(
        "text/html",
        encodeComposerContextClipboardHtml(payload.text, fragment, payload.html),
      );
    }
    event.clipboardData.setData(COMPOSER_CONTEXT_CLIPBOARD_MIME, fragment);
  };
  const renderContextReference = (reference: ChatMarkdownContextReference) => {
    if (reference.kind === "bot-mention") {
      const mention = botMentionsByContextId.get(reference.contextId);
      const botId = mention?.botId ?? reference.contextId;
      const label = mention ? `@${mention.botName}` : reference.label;
      return (
        <BotMentionChip environmentId={ctx.activeThreadEnvironmentId} botId={botId} label={label} />
      );
    }
    const record = asKnownContextRecord(resolvedContext.recordsById.get(reference.contextId));
    if (record?.kind === "file" && userAudio.some((file) => file.id === record.attachmentId))
      return null;
    const annotationImage =
      record?.kind === "preview-annotation"
        ? (annotationImages.get(record.contextId) ?? null)
        : null;
    const attachment =
      record?.kind === "image"
        ? (userImages.find((image) => image.id === record.attachmentId) ?? null)
        : record?.kind === "file"
          ? // A file record can bind a generic-MIME photo that userFiles leaves to the image grid.
            ((row.message.attachments ?? []).find(
              (candidate): candidate is ChatFileAttachment =>
                candidate.type === "file" && candidate.id === record.attachmentId,
            ) ?? null)
          : null;
    return (
      <span data-thread-find-ignore>
        <UserMessageContextReferenceChip
          reference={reference}
          record={record}
          annotationImage={annotationImage}
          attachment={attachment}
          onExpandImage={(image) => {
            const preview = buildExpandedImagePreview(userImages, image.id, copySnapshot);
            if (preview) onImageExpand(preview);
          }}
          onOpenFile={onFileOpen}
          onExpandVideo={(file) => {
            const preview = buildAttachmentVideoPreview(ctx.activeThreadEnvironmentId, file);
            if (preview) onImageExpand(preview);
          }}
        />
      </span>
    );
  };

  const mediaBlock =
    regularImages.length > 0 || userVideos.length > 0 ? (
      <div
        className={cn(
          "grid",
          !standaloneMedia
            ? "mb-2 max-w-[210px] grid-cols-2 gap-2"
            : loneImage
              ? "max-w-full"
              : loneVideo
                ? "block min-w-0 max-w-full"
                : collage
                  ? cn(
                      MEDIA_EDGE_CLASS_NAME,
                      "w-80 max-w-full gap-px overflow-hidden rounded-2xl bg-black/9 dark:bg-white/12",
                      mediaCornerClassName,
                      regularImages.length === 2
                        ? "auto-rows-[12rem] grid-cols-2"
                        : regularImages.length === 3
                          ? "auto-rows-[calc(6rem-0.5px)] grid-cols-[3fr_2fr]"
                          : "auto-rows-[6rem] grid-cols-2",
                    )
                  : "w-80 max-w-full grid-cols-2 gap-2",
        )}
      >
        {regularImages.map((image, index) => (
          <div
            key={image.id}
            className={cn(
              "bg-background/70",
              image.source?.kind === "snap-shot" && image.previewUrl
                ? cn(
                    "col-span-2",
                    standaloneMedia
                      ? cn(
                          MEDIA_EDGE_CLASS_NAME,
                          "min-h-16 justify-self-end overflow-hidden rounded-2xl",
                          loneImage && mediaCornerClassName,
                        )
                      : SNAP_SHOT_ATTACHMENT_FRAME_CLASS,
                  )
                : loneImage
                  ? cn(MEDIA_EDGE_CLASS_NAME, "overflow-hidden rounded-2xl", mediaCornerClassName)
                  : collage
                    ? cn(
                        "overflow-hidden bg-background",
                        regularImages.length === 3 && index === 0 && "row-span-2",
                        regularImages.length > 3 &&
                          regularImages.length % 2 === 1 &&
                          index === regularImages.length - 1 &&
                          "col-span-2",
                      )
                    : standaloneMedia
                      ? cn(MEDIA_EDGE_CLASS_NAME, "aspect-[4/3] overflow-hidden rounded-2xl")
                      : "aspect-[4/3] overflow-hidden rounded-lg border border-border/80",
            )}
          >
            {image.previewUrl ? (
              <button
                type="button"
                className="block h-full w-full cursor-zoom-in"
                aria-label={gt`Preview ${{ label: image.name }}`}
                onClick={() => {
                  const preview = buildExpandedImagePreview(regularImages, image.id, copySnapshot);
                  if (!preview) return;
                  ctx.onImageExpand(preview);
                }}
              >
                {/* Isolate the thumbnail raster from nearby activity repaints in Chromium. */}
                {loneImage && image.source?.kind !== "snap-shot" ? (
                  <LoneMessageImage
                    name={image.name}
                    mimeType={image.mimeType}
                    src={image.previewUrl}
                  />
                ) : (
                  <AttachmentImage
                    name={image.name}
                    mimeType={image.mimeType}
                    src={image.previewUrl}
                    alt={image.name}
                    decoding="async"
                    loading="lazy"
                    className={cn(
                      "block transform-gpu",
                      standaloneMedia && image.source?.kind === "snap-shot"
                        ? "h-auto max-h-48 w-auto min-w-24 max-w-full object-contain"
                        : "size-full object-cover",
                    )}
                  />
                )}
              </button>
            ) : (
              <div
                className={cn(
                  "flex min-h-[72px] items-center justify-center px-2 py-3 text-center text-2xs text-muted-foreground/70",
                  loneImage && "h-48 w-64 max-w-full",
                  collage && "h-full",
                )}
              >
                {image.name}
              </div>
            )}
            {image.previewUrl && image.source?.kind === "snap-shot" ? (
              <SnapShotAttachmentDetails
                source={image.source}
                onCopySnapshot={() => copySnapshot(image.id)}
              />
            ) : null}
          </div>
        ))}
        {userVideos.map((file) => (
          <UserVideoAttachment
            // The sent copy gets a new id; a lone video keeps its measured frame through that swap.
            key={loneVideo ? "lone" : file.id}
            file={file}
            standalone={standaloneMedia}
            lone={loneVideo}
            cornerClassName={loneVideo ? mediaCornerClassName : undefined}
          />
        ))}
      </div>
    ) : null;

  // Touch shows actions all the time, and narrow lanes have no room beside the
  // bubble, so both keep the actions on their own line.
  const floatActions = row.groupedWithNext === true && !coarsePointer;
  const messageActions = (
    <div
      className={cn(
        "flex items-center justify-end gap-x-2 gap-y-0.5",
        floatActions ? "flex-wrap" : "shrink-0",
      )}
    >
      <SharedTooltipTrigger
        render={<p className="text-muted-foreground text-xs tabular-nums" />}
        label={formatChatTimestampTooltip(row.message.createdAt, ctx.timestampFormat, m)}
      >
        {formatDayAwareTimestamp(
          row.message.createdAt,
          ctx.timestampFormat,
          undefined,
          undefined,
          m,
        )}
      </SharedTooltipTrigger>
      <div className={cn("flex items-center gap-0.5", floatActions && "flex-wrap justify-end")}>
        {typeof revertTurnCount === "number" && (
          <RevertUserMessageButton turnCount={revertTurnCount} messageId={row.message.id} />
        )}
        {copyText && (
          <MessageCopyButton
            text={contextClipboardFragment ? copyText : plainText}
            {...(contextClipboardFragment
              ? {
                  extraFlavors: {
                    [COMPOSER_CONTEXT_CLIPBOARD_MIME]: contextClipboardFragment,
                  },
                }
              : {})}
            variant="ghost"
          />
        )}
        {promptLink !== null && (
          <MessageCopyButton
            text={promptLink}
            label={gt`Copy prompt link`}
            icon={LinkIcon}
            variant="ghost"
          />
        )}
      </div>
    </div>
  );
  if (compactBotTrigger !== null) {
    const triggerBody = compactBotTrigger.body;
    const pillContent =
      compactBotTrigger.kind === "proactive" ? (
        <>
          <Clock3Icon aria-hidden="true" className="size-3 shrink-0 text-info" />
          <span className="font-medium text-foreground/90">
            <T>Proactive check</T>
          </span>
        </>
      ) : compactBotTrigger.kind === "onboarding" ? (
        <>
          <BotIcon aria-hidden="true" className="size-3 shrink-0 text-info" />
          <span className="font-medium text-foreground/90">
            <T>Bot onboarding</T>
          </span>
        </>
      ) : compactBotTrigger.kind === "reply" ? (
        <>
          <span>
            <T>Reply from</T>
          </span>
          <BotReplyAvatar
            environmentId={ctx.activeThreadEnvironmentId}
            botId={compactBotTrigger.botId}
          />
          <span className="font-medium text-foreground/90">{compactBotTrigger.botName}</span>
        </>
      ) : (
        <>
          <BotIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
          <span>
            <T>
              Requested by <Var>{compactBotTrigger.sourceLabel}</Var>
            </T>
          </span>
        </>
      );
    return (
      <div className="flex flex-col items-center gap-1.5 py-1">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
        >
          {pillContent}
          <ChevronDownIcon
            aria-hidden="true"
            className={cn("size-3 shrink-0 transition-transform", !expanded && "-rotate-90")}
          />
        </button>
        {expanded || ctx.findActive ? (
          <div
            ref={revealFoldRef}
            hidden={!expanded}
            className="w-full max-w-2xl rounded-xl border border-border/60 bg-muted/35 px-3.5 py-2.5 text-xs text-muted-foreground"
          >
            <div className="mb-1.5 flex items-center justify-between gap-2 text-2xs text-muted-foreground/80">
              <span>
                {formatDayAwareTimestamp(
                  row.message.createdAt,
                  ctx.timestampFormat,
                  undefined,
                  undefined,
                  m,
                )}
              </span>
              {senderRef && canOpenThreads ? (
                <InlineButton
                  onClick={() => ctx.onOpenThread(senderRef.threadId, senderRef.environmentId)}
                  tone="muted"
                >
                  <T>Open thread</T>
                </InlineButton>
              ) : null}
            </div>
            <div className="max-h-72 overflow-auto text-foreground/85">
              <ChatMarkdown
                text={triggerBody}
                cwd={ctx.markdownCwd}
                threadRef={ctx.threadRef ?? undefined}
                lineBreaks
              />
            </div>
          </div>
        ) : null}
      </div>
    );
  }
  const footerActions =
    !folded || expanded ? (
      <div
        className={cn(
          "flex justify-end",
          note ? "max-w-full shrink-0" : "w-full max-w-[80%] pe-1",
          floatActions && "@min-[37rem]:hidden",
          ACTIONS_REVEAL_CLASS_NAME,
        )}
      >
        {messageActions}
      </div>
    ) : null;
  return (
    <div
      className="group @container flex flex-col items-end gap-1"
      data-user-message-attribution={folded ? "agent" : undefined}
    >
      {userMessage.attribution === "t3code" ? (
        <p
          className="me-1 text-2xs text-muted-foreground/70"
          data-user-message-attribution="t3code"
        >
          <T>Sent by T3 Code</T>
        </p>
      ) : null}
      {/* The row's heading already names the guest for screen readers. */}
      {userMessage.guestName !== undefined ? (
        <div aria-hidden>
          <GuestMessageName
            name={userMessage.guestName}
            comment={userMessage.guestComment === true}
          />
        </div>
      ) : null}
      <UserMessageDeliveryMarker row={row} />
      {mediaAboveText ? (
        <div className="flex max-w-[80%] justify-end">
          {/* The heading leads the media so screen readers reach it before the images. */}
          <MessageAuthorHeading>{author}</MessageAuthorHeading>
          {mediaBlock}
        </div>
      ) : null}
      {filesAboveText ? (
        <div
          className="flex max-w-[80%] flex-col items-end gap-1"
          onCopyCapture={onBodyCopyCapture}
        >
          {mediaAboveText ? null : <MessageAuthorHeading>{author}</MessageAuthorHeading>}
          <UserFileCards
            files={otherUserFiles}
            copyMarkdownFor={fileCopyMarkdown}
            lastCardClassName="rounded-br-md"
          />
        </div>
      ) : null}
      <div
        className={cn(
          "relative min-w-0 max-w-[80%] rounded-2xl text-message-foreground",
          (mediaAboveText || filesAboveText || row.groupedWithPrevious) && "rounded-tr-md",
          row.groupedWithNext && "rounded-br-md",
          BUBBLE_CHIP_CLASS_NAME,
          userMessage.attribution === "guest"
            ? guestBubbleClassName(false)
            : !mediaOnly && !fileCardsOnly && !audioOnly && "bg-message",
          !folded && !mediaOnly && !fileCardsOnly && !audioOnly && "p-3",
          folded && expanded && "w-full",
        )}
        data-user-message-bubble=""
      >
        {/* Outside the fold so a collapsed message still has a heading to navigate to. */}
        {mediaAboveText || filesAboveText ? null : (
          <MessageAuthorHeading>
            {folded
              ? senderLabel
              : userMessage.guestName === undefined
                ? author
                : userMessage.guestComment === true
                  ? gt`${{ name: userMessage.guestName }} · Comment`
                  : gt`${{ name: userMessage.guestName }} (guest)`}
          </MessageAuthorHeading>
        )}
        {folded ? (
          <FoldedMessageHeader
            icon={MessagesSquareIcon}
            label={senderLabel}
            fitLabel={!senderTitle}
            summary={foldSummary}
            expanded={expanded}
            onToggle={() => setExpanded((value) => !value)}
            onOpenLabel={
              senderRef !== null && canOpenThreads
                ? () => ctx.onOpenThread(senderRef.threadId, senderRef.environmentId)
                : undefined
            }
          />
        ) : null}
        {/* Find reads the DOM, so a folded message stays mounted but hidden while find is open. */}
        {!folded || expanded || ctx.findActive ? (
          <div className={cn(folded && FOLDED_BODY_CLIP_CLASS_NAME)}>
            <div
              ref={folded ? revealFoldRef : undefined}
              hidden={folded && !expanded}
              dir={markdownProseDirection(resolvedContext.text)}
              className={cn(
                folded && "px-3 pb-3",
                folded && !ctx.findActive && "max-h-96 overflow-auto",
              )}
            >
              {!mediaAboveText && mediaBlock}
              {userAudio.length > 0 ? (
                <div className={cn("flex max-w-full flex-col gap-1", !audioOnly && "mb-2")}>
                  {userAudio.map((file) => (
                    <InlineAudioPreview
                      key={file.id}
                      name={file.name}
                      voiceDuration={voiceMessageDuration(file)}
                      variant={audioOnly ? "bubble" : "chip"}
                      environmentId={ctx.activeThreadEnvironmentId}
                      resource={
                        file.downloadable === false
                          ? undefined
                          : {
                              _tag: "attachment",
                              attachmentId: file.id,
                              fileName: file.name,
                              mimeType: file.mimeType,
                              disposition: "inline",
                            }
                      }
                      onOpen={file.downloadable === false ? undefined : () => ctx.onFileOpen(file)}
                    />
                  ))}
                </div>
              ) : null}
              {fileCardsOnly ? (
                <div className="flex flex-col items-end gap-1" onCopyCapture={onBodyCopyCapture}>
                  <UserFileCards files={otherUserFiles} copyMarkdownFor={fileCopyMarkdown} />
                </div>
              ) : null}
              {!fileCardsOnly &&
              ((!filesAboveText && unchippedFiles.length > 0) || unknownAttachments.length > 0) ? (
                <div className="mb-2 flex flex-col gap-1">
                  {(filesAboveText ? [] : unchippedFiles).map((file) => {
                    const pastedText = file.source?._tag === "pasted-text";
                    const label = userMessageFileLabel(file, m);
                    const fileIdentity = (
                      <>
                        <PierreEntryIcon
                          pathValue={file.name}
                          kind="file"
                          theme={ctx.resolvedTheme}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate" dir={textDirection(label)}>
                            {label}
                          </span>
                          {file.downloadable === false || pastedText ? (
                            <span className="block text-xs text-muted-foreground tabular-nums">
                              {file.downloadable === false ? (
                                <T>Sending…</T>
                              ) : (
                                formatBytes(file.sizeBytes)
                              )}
                            </span>
                          ) : null}
                        </span>
                      </>
                    );
                    if (file.downloadable !== false) {
                      return (
                        <div key={file.id} className="flex min-w-0 items-center gap-1">
                          <button
                            type="button"
                            aria-label={gt`Preview ${{ label }}`}
                            onClick={() => ctx.onFileOpen(file)}
                            className="focus-visible:ring-ring/70 flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md py-1 text-left text-sm hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-none"
                          >
                            {fileIdentity}
                            <EyeIcon className="size-4 shrink-0" />
                          </button>
                          <SharedTooltipTrigger
                            render={
                              <Button
                                size="icon-xs"
                                variant="ghost-muted"
                                aria-label={gt`Download ${{ label }}`}
                                onClick={() => ctx.onFileDownload(file)}
                              />
                            }
                            label={
                              <>
                                <T>
                                  Download <Var>{label}</Var>
                                </T>
                              </>
                            }
                          >
                            <DownloadIcon />
                          </SharedTooltipTrigger>
                        </div>
                      );
                    }

                    return (
                      <div key={file.id} className="flex min-w-0 items-center gap-2 py-1 text-sm">
                        {fileIdentity}
                      </div>
                    );
                  })}
                  {unknownAttachments.map((attachment) => (
                    <div
                      key={attachment.id}
                      className="flex min-w-0 items-center gap-2 py-1 text-sm"
                    >
                      <PierreEntryIcon
                        pathValue={attachment.name}
                        kind="file"
                        theme={ctx.resolvedTheme}
                      />
                      <span
                        className="min-w-0 flex-1 truncate"
                        dir={textDirection(attachment.name)}
                      >
                        {attachment.name}
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}
              {fileCardsOnly || audioOnly ? null : (
                <div onCopyCapture={onBodyCopyCapture}>
                  <CollapsibleUserMessageBody
                    text={renderedMessageText}
                    quotes={body.quotes}
                    renderContextReference={renderContextReference}
                    skills={ctx.skills}
                    markdownCwd={ctx.markdownCwd}
                    collapsible={!folded}
                  />
                </div>
              )}
            </div>
          </div>
        ) : null}
        {floatActions ? (
          <div
            className={cn(
              "absolute end-full top-1/2 me-2 hidden w-max max-w-[calc(20cqw-0.5rem)] -translate-y-1/2 @min-[37rem]:flex",
              ACTIONS_REVEAL_CLASS_NAME,
            )}
          >
            {messageActions}
          </div>
        ) : null}
      </div>
      {note ? (
        <div className="flex w-full max-w-[80%] min-w-0 flex-wrap-reverse items-center justify-end gap-x-2 pe-1">
          {footerActions}
          {note}
        </div>
      ) : (
        footerActions
      )}
    </div>
  );
}

// An open tooltip sets aria-describedby on its trigger; hovering its portaled popup ends group-hover.
const ACTIONS_REVEAL_CLASS_NAME =
  "items-center text-xs tabular-nums opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover:opacity-100 has-[[aria-describedby]]:opacity-100";

function UserMessageDeliveryMarker({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const gt = useGT();
  const intent = row.message.inputIntent;
  const delivery = resolveUserMessageDelivery({
    intent,
    status: row.projectedItem?.item.status,
    continuesSteer: row.continuesSteer === true,
  });
  if (delivery === null) return null;
  const failed = delivery.state === "failed";
  const cancelled = delivery.state === "cancelled";
  const unread = delivery.state === "unread";
  const className =
    "me-1 flex items-center justify-end gap-1 text-xs leading-none text-muted-foreground";
  const problem = failed ? (
    <span className="text-destructive">{gt`Not sent`}</span>
  ) : cancelled ? (
    <span className="text-destructive">{gt({ context: "steer status" })`Cancelled`}</span>
  ) : null;
  if (!delivery.isSteer) return <div className={className}>{problem}</div>;
  return (
    <SharedTooltipTrigger
      render={<div className={className} data-user-message-intent={intent} />}
      label={
        unread
          ? gt`Waiting for the agent to read this. It reads steers between steps, after a running command finishes.`
          : cancelled
            ? gt`Stopped before the agent confirmed reading this. It may not have been delivered.`
            : failed
              ? gt`Not sent`
              : intent === "promoted_queued_to_steer"
                ? gt`Originally queued, then promoted to steer the active turn`
                : gt`Steered the active turn`
      }
    >
      <Redo2Icon aria-hidden="true" className="size-3" />
      {unread
        ? gt`Steer · waiting to be read`
        : gt({ context: "noun, a message that steers the running turn" })`Steer`}
      {problem ? <span aria-hidden="true">·</span> : null}
      {problem}
    </SharedTooltipTrigger>
  );
}

function RevertUserMessageButton({
  turnCount,
  messageId,
}: {
  turnCount: number;
  messageId: MessageId;
}) {
  const ctx = use(TimelineRowCtx);
  const activity = use(TimelineRowActivityCtx);
  const gt = useGT();

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={activity.isRevertingCheckpoint || activity.isWorking}
          onClick={() => ctx.onRevertToTurnCount(turnCount, messageId)}
          aria-label={gt`Edit from here`}
        />
      }
      label={
        <>
          <T>Edit from here</T>
        </>
      }
    >
      <PencilIcon className="size-3" />
    </SharedTooltipTrigger>
  );
}

const COLLAPSED_USER_MESSAGE_FADE_HEIGHT_REM = 1.75;

const COLLAPSED_USER_MESSAGE_FADE_MASK = `linear-gradient(to bottom, black calc(100% - ${COLLAPSED_USER_MESSAGE_FADE_HEIGHT_REM}rem), transparent)`;

const CollapsibleUserMessageBody = memo(function CollapsibleUserMessageBody(props: {
  text: string;
  quotes: ReturnType<typeof splitUserMessageFileQuotes>["quotes"];
  renderContextReference: (reference: ChatMarkdownContextReference) => ReactNode;
  skills: ReadonlyArray<ProviderMentionSkill>;
  markdownCwd: string | undefined;
  collapsible?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const revealForFind = () => setExpanded(true);
  const revealRef = findRevealRef(revealForFind);
  const hasVisibleBody = props.text.trim().length > 0 || props.quotes.length > 0;
  const { ref: contentRef, tallEnough: canCollapse } = useTallEnoughToFold(
    props.collapsible !== false && hasVisibleBody,
  );
  const isCollapsed = canCollapse && !expanded;
  const showCollapseControl = canCollapse;

  return (
    <div>
      {hasVisibleBody ? (
        <div
          ref={revealRef}
          className={cn("relative", isCollapsed && "max-h-44 overflow-hidden")}
          data-user-message-body="true"
          data-thread-find-text="true"
          data-thread-find-fold={isCollapsed ? "" : undefined}
          data-user-message-collapsed={isCollapsed ? "true" : "false"}
          data-user-message-collapsible={canCollapse ? "true" : "false"}
          data-user-message-fade={isCollapsed ? "true" : "false"}
          style={
            isCollapsed
              ? {
                  WebkitMaskImage: COLLAPSED_USER_MESSAGE_FADE_MASK,
                  maskImage: COLLAPSED_USER_MESSAGE_FADE_MASK,
                }
              : undefined
          }
        >
          <div
            ref={contentRef}
            className={props.quotes.length ? "flex min-w-0 flex-col gap-2.5" : undefined}
          >
            <UserMessageBody
              text={props.text}
              renderContextReference={props.renderContextReference}
              skills={props.skills}
              markdownCwd={props.markdownCwd}
            />
            {props.quotes.map(({ record, start }) => (
              <div key={start} className="min-w-0">
                {props.renderContextReference(record)}
              </div>
            ))}
          </div>
        </div>
      ) : null}
      {showCollapseControl ? (
        <div className="mt-1.5 flex items-center justify-end gap-2" data-user-message-footer="true">
          {showCollapseControl ? (
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              aria-expanded={expanded}
              data-scroll-anchor-ignore
              onClick={() => setExpanded((value) => !value)}
              className="-ml-1"
            >
              {expanded ? <T>Show less</T> : <T>Show full message</T>}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

const USER_MESSAGE_MARKDOWN: MarkdownExtensions = { userMessage: true, leadingWhitespace: true };

const UserMessageBody = memo(function UserMessageBody(props: {
  text: string;
  renderContextReference?: (reference: ChatMarkdownContextReference) => ReactNode;
  skills: ReadonlyArray<ProviderMentionSkill>;
  markdownCwd: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  if (props.text.length === 0) {
    return null;
  }
  // Only the display copy uses context links. The actual prompt keeps its full file references.
  const { text, secrets } = linkPastedSecretReferences(props.text);
  const renderReference = (reference: ChatMarkdownContextReference) => {
    if (reference.kind === "secret") {
      const secret = secrets[Number(reference.contextId)];
      if (secret) {
        return (
          <SavedSecretChip
            name={secret.name}
            copyMarkdown={props.text.slice(secret.start, secret.end)}
          />
        );
      }
    }
    return props.renderContextReference ? props.renderContextReference(reference) : reference.label;
  };
  return (
    <ChatMarkdown
      text={text}
      cwd={props.markdownCwd}
      threadRef={ctx.threadRef ?? undefined}
      skills={props.skills}
      className="text-message-foreground user-message-markdown"
      lineBreaks
      parseRawHtml={false}
      extensions={USER_MESSAGE_MARKDOWN}
      renderContextReference={secrets.length ? renderReference : props.renderContextReference}
      headingLevelOffset={MESSAGE_HEADING_LEVEL}
    />
  );
});
