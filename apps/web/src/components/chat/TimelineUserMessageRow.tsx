import { copySnapshot as copySnapshotToClipboard } from "./copySnapshot";
import { InlineAudioPreview } from "../files/InlineAudioPreview";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import type { MarkdownExtensions } from "~/markdown/wordsHast";
import { msg, part, plural, T, useGT, useMessages, Var, type Msg } from "gt-react";
import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { type TimelineRow, TimelineRowActivityCtx, TimelineRowCtx } from "./timelineRowContext";
import { SlashCommandTimelineRow } from "./TimelineWorkGroupRows";
import type { TimelineSlashCommand } from "./MessagesTimeline.logic";
import {
  MESSAGE_HEADING_LEVEL,
  MessageAuthorHeading,
  SlashCommandChip,
  TimelineRowTimestamp,
} from "./TimelineRowParts";
import {
  resolvePreviewAnnotationImage,
  userMessageFileLabel,
} from "./TimelineUserMessageRow.logic";
import { UserMessageContextReferenceChip } from "./UserMessageContextChips";
import { findRevealRef } from "./markdownFindContext";
import {
  type EnvironmentId,
  isThreadMoveMessage,
  type MessageId,
  type ScheduledTaskId,
  type ServerProviderSkill,
  ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { Link } from "@tanstack/react-router";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import {
  resolveSwitchNote,
  type SwitchNote as SwitchNotePresentation,
} from "@t3tools/client-runtime/handoff";
import {
  replaceComposerContextReferences,
  collectComposerContextReferences,
  formatComposerContextReference,
} from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { memo, use, useState, type ReactNode } from "react";
import {
  createMessageAttachmentPreviewProjector,
  selectMessageImageResources,
} from "../../session-logic";
import {
  type ChatFileAttachment,
  type ChatMessage,
  isFileAttachment,
  isImageAttachment,
  isVideoAttachment,
} from "../../types";
import ChatMarkdown, { type ChatMarkdownContextReference } from "../ChatMarkdown";
import {
  CalendarClockIcon,
  ChevronDownIcon,
  DownloadIcon,
  EyeIcon,
  type LucideIcon,
  MessagesSquareIcon,
  PencilIcon,
  LinkIcon,
  Redo2Icon,
} from "lucide-react";
import { Button, InlineButton } from "../ui/button";
import { FreshSessionRow, SwitchNote, ThreadMoveRow } from "./V2LifecycleRow";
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
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextClipboardHtml,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { chatMarkdownClipboardPayload } from "../../markdown-clipboard";
import { cn } from "~/lib/utils";
import { markdownProseDirection } from "~/textDirection";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../../timestampFormat";
import { WorkflowOpeningBlock } from "./WorkflowOpeningBlock";
import { useTallEnoughToFold } from "./useTallEnoughToFold";
import type { MessageResolver } from "~/i18n/messages";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

// Drawn inside the media so dark screenshots keep an edge on the dark background.
const MEDIA_EDGE_CLASS_NAME =
  "relative after:pointer-events-none after:absolute after:inset-0 after:z-10 after:rounded-[inherit] after:ring-1 after:ring-inset after:ring-black/9 dark:after:ring-white/12";

interface LoneImageSize {
  readonly width: number;
  readonly height: number;
}

// Keyed by attachment id, so a row the list mounts again starts at its final size.
const LONE_IMAGE_SIZE_CACHE_LIMIT = 512;
const loneImageSizeCache = new Map<string, LoneImageSize>();

function rememberLoneImageSize(id: string, size: LoneImageSize) {
  if (!loneImageSizeCache.has(id) && loneImageSizeCache.size >= LONE_IMAGE_SIZE_CACHE_LIMIT) {
    const oldestId = loneImageSizeCache.keys().next().value;
    if (oldestId !== undefined) loneImageSizeCache.delete(oldestId);
  }
  loneImageSizeCache.set(id, size);
}

/** A lone image is 12rem tall at most and shorter when the column caps its width. */
function LoneUserAttachmentImage({
  id,
  name,
  mimeType,
  src,
}: {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly src: string;
}) {
  const [size, setSize] = useState(() => loneImageSizeCache.get(id) ?? null);

  return (
    <AttachmentImage
      name={name}
      mimeType={mimeType}
      src={src}
      alt={name}
      decoding="async"
      loading="lazy"
      onLoad={(event) => {
        const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
        if (width <= 0 || height <= 0) return;
        rememberLoneImageSize(id, { width, height });
        setSize((current) =>
          current?.width === width && current.height === height ? current : { width, height },
        );
      }}
      className={cn(
        "block min-w-24 max-w-full transform-gpu object-contain",
        size === null ? "h-48 w-auto" : "h-auto max-h-48",
      )}
      style={
        size === null
          ? undefined
          : {
              aspectRatio: `${size.width} / ${size.height}`,
              width: `calc(12rem * ${size.width} / ${size.height})`,
            }
      }
    />
  );
}

const BUBBLE_CHIP_CLASS_NAME =
  "[&_[data-slot=context-chip]]:[--context-chip-message-ink:var(--context-chip-message)]";

function UserFilePreview(props: useRender.ComponentProps<"button">) {
  return useRender({
    defaultTagName: "button",
    props: mergeProps<"button">(
      {
        type: "button",
        className:
          "group/file hover:surface-ghost-hover focus-visible:ring-ring flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-control text-left focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-none",
      },
      props,
    ),
  });
}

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
  const label = userMessageFileLabel(file, m);
  const identity = (
    <>
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-background/60">
        <PierreEntryIcon pathValue={file.name} kind="file" theme={ctx.resolvedTheme} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-body group-hover/file:underline">{label}</span>
        <span className="block text-caption text-dim-foreground tabular-nums">
          {file.downloadable === false ? <T>Sending…</T> : <>{formatBytes(file.sizeBytes)}</>}
        </span>
      </span>
    </>
  );
  return (
    <div
      data-markdown-copy={copyMarkdown}
      className={cn(
        "flex w-64 max-w-full items-center gap-1 rounded-2xl surface-bubble py-2 ps-2 pe-1 text-foreground",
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
          <UserFilePreview
            aria-label={gt`Preview ${{ label }}`}
            onClick={() => ctx.onFileOpen(file)}
          >
            {identity}
          </UserFilePreview>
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
              <T>
                Download <Var>{label}</Var>
              </T>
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
  cornerClassName,
}: {
  readonly file: ChatFileAttachment;
  readonly standalone?: boolean;
  readonly cornerClassName?: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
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

  if (asset === null && src === null) {
    return (
      <div
        className={cn(
          "flex aspect-[4/3] w-full items-center justify-center bg-black px-2 py-3 text-center text-caption text-white/70",
          standalone
            ? cn(MEDIA_EDGE_CLASS_NAME, "rounded-2xl", cornerClassName)
            : "rounded-lg border border-border",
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
      className="block aspect-[4/3] w-full"
      videoClassName={cn("aspect-auto size-full", !standalone && "rounded-lg border border-border")}
      stateClassName={cn(
        "aspect-auto min-h-full bg-black text-white",
        !standalone && "rounded-lg border border-border",
      )}
      onRetry={asset ? refreshAssetUrl : undefined}
      actionsSource={asset ? { kind: "video", name: file.name, src, asset } : undefined}
    />
  );
  return standalone ? (
    <div className={cn(MEDIA_EDGE_CLASS_NAME, "overflow-hidden rounded-2xl", cornerClassName)}>
      {player}
    </div>
  ) : (
    player
  );
}

export function UserMessageRow({
  row,
  compactCommand,
}: {
  row: Extract<TimelineRow, { kind: "message" }>;
  compactCommand?: TimelineSlashCommand | undefined;
}) {
  const item = row.projectedItem?.item;
  return (
    <>
      {item?.type === "user_message" && item.freshContext ? <FreshSessionRow /> : null}
      <UserMessageContent row={row} compactCommand={compactCommand} />
    </>
  );
}

function UserMessageContent({
  row,
  compactCommand,
}: {
  row: Extract<TimelineRow, { kind: "message" }>;
  compactCommand?: TimelineSlashCommand | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  const item = row.projectedItem?.item;
  const source = row.switchHandoff
    ? { handoff: row.switchHandoff, runs: ctx.runs, shownRunIds: ctx.shownRunIds }
    : item?.type === "user_message"
      ? item.modelSwitch
      : undefined;
  const providers =
    useAtomValue(
      source
        ? serverEnvironment.providersValueAtom(ctx.activeThreadEnvironmentId)
        : noSwitchProviders,
    ) ?? EMPTY_SERVER_PROVIDERS;
  const note = source ? resolveSwitchNote(source, providers) : null;
  if (compactCommand)
    return <UserTimelineRow row={row} compactCommand={compactCommand} note={note} />;
  return ctx.workflowOpening?.messageId === row.message.id ? (
    <>
      <WorkflowOpeningBlock
        opening={ctx.workflowOpening}
        environmentId={ctx.activeThreadEnvironmentId}
        onOpenThread={(threadId, intent) =>
          ctx.onOpenThread(ThreadId.make(threadId), undefined, intent)
        }
      />
      {note ? (
        <div className="flex justify-end pe-1 pt-1">
          <SwitchNote environmentId={ctx.activeThreadEnvironmentId} note={note} />
        </div>
      ) : null}
    </>
  ) : isThreadMoveMessage(row.message) ? (
    <ThreadMoveRow
      fromEnvironmentId={row.message.linkedSender?.environmentId ?? null}
      toEnvironmentId={ctx.activeThreadEnvironmentId}
    />
  ) : resolveUserMessagePresentation(row.message).attribution === "automation" ? (
    <AutomationMessageRow row={row} note={note} />
  ) : (
    <UserTimelineRow row={row} note={note} />
  );
}

const noSwitchProviders = Atom.make(EMPTY_SERVER_PROVIDERS);

function AutomationMessageToggle(props: useRender.ComponentProps<"button">) {
  return useRender({
    defaultTagName: "button",
    props: mergeProps<"button">(
      {
        type: "button",
        className:
          "flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-pane px-3.5 py-2.5 text-left text-body hover:surface-ghost-hover focus-visible:outline-2 focus-visible:outline-ring",
      },
      props,
    ),
  });
}

/** Automation prompts are long, repeated runbooks; a folded bubble keeps them out of the way. */
function AutomationMessageRow({
  row,
  note,
}: {
  row: Extract<TimelineRow, { kind: "message" }>;
  note: SwitchNotePresentation | null;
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
  const userMessageMeta = resolveUserMessageMeta(row.message.inputIntent);

  return (
    <div
      className="group/user-row flex flex-col items-end gap-1"
      data-user-message-attribution="automation"
    >
      <div
        className={cn(
          "min-w-0 max-w-[80%] rounded-pane surface-bubble text-foreground",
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
          // `beforematch` does not bubble, so the reveal listener sits on the hidden fold itself.
          <div
            ref={revealRef}
            hidden={!expanded}
            className={cn("px-3 pb-3", !ctx.findActive && "max-h-96 overflow-auto")}
            data-thread-find-text="true"
          >
            <UserMessageBody
              text={text}
              skills={ctx.skills}
              markdownCwd={ctx.markdownCwd}
              leadingCommand={row.command?.sigil === "/" ? row.command.name : undefined}
            />
          </div>
        ) : null}
      </div>
      {userMessageMeta ? (
        <UserMessageMeta
          unread={row.projectedItem?.item.status === "pending"}
          intent={userMessageMeta.intent}
          label={userMessageMeta.label}
        />
      ) : null}
      <UserMessageProjectedStatus row={row} />
      {note ? (
        <div className="flex max-w-full justify-end pe-1">
          <SwitchNote environmentId={ctx.activeThreadEnvironmentId} note={note} />
        </div>
      ) : null}
      {expanded ? (
        <div className="flex items-center justify-end whitespace-nowrap text-meta tabular-nums opacity-0 transition-opacity duration-200 pointer-coarse:static pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/user-row:opacity-100 has-[button]:-me-1.5">
          <div className="flex shrink-0 items-center gap-2">
            {scheduledTaskId ? (
              <InlineButton
                tone="muted"
                render={
                  <Link
                    to="/settings/scheduled-tasks"
                    search={{
                      environmentId: ctx.activeThreadEnvironmentId,
                      taskId: scheduledTaskId,
                    }}
                  />
                }
              >
                <T>Open automation</T>
              </InlineButton>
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

function FoldedMessageHeader(props: {
  icon: LucideIcon;
  label: string;
  /** A generic label (not a thread title) never truncates, whatever its length in the UI language. */
  fitLabel?: boolean;
  summary: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  const Icon = props.icon;
  return (
    <AutomationMessageToggle
      aria-expanded={props.expanded}
      data-scroll-anchor-ignore
      onClick={props.onToggle}
    >
      <Icon className="size-4 shrink-0 stroke-2 text-muted-foreground" />
      <span
        className={cn(
          "shrink-0 text-muted-foreground",
          props.fitLabel !== true && "max-w-1/2 truncate",
        )}
      >
        {props.label}
      </span>
      {/* Mentioned macOS paths can be NFD; compose them like the chips in the body. */}
      <span className="min-w-0 flex-1 truncate">{props.summary.normalize("NFC")}</span>
      <ChevronDownIcon
        className={cn(
          "size-3.5 shrink-0 text-muted-foreground transition-transform",
          props.expanded && "rotate-180",
        )}
      />
    </AutomationMessageToggle>
  );
}

function UserMessageProjectedStatus({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const gt = useGT();
  const status = row.projectedItem?.item.status;
  if (status !== "cancelled" && status !== "interrupted" && status !== "failed") return null;
  const label =
    status === "failed"
      ? gt({ context: "status of a user message that failed to send" })`Failed`
      : status === "interrupted"
        ? gt({ context: "status of a user message that was interrupted" })`Interrupted`
        : gt({ context: "status of a user message that was cancelled" })`Cancelled`;
  return (
    <p
      data-user-message-status={status}
      className={cn(
        "pe-1 text-meta",
        status === "failed" ? "text-error-foreground" : "text-dim-foreground",
      )}
    >
      {label}
    </p>
  );
}

/** The "Sent by" line above a user message that someone other than the user sent. */
const USER_MESSAGE_ATTRIBUTION_CLASS_NAME = "text-2xs text-dim-foreground";

function UserTimelineRow({
  row,
  note,
  compactCommand,
}: {
  row: Extract<TimelineRow, { kind: "message" }>;
  compactCommand?: TimelineSlashCommand | undefined;
  note: SwitchNotePresentation | null;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const m = useMessages();
  const { onImageExpand, onFileOpen } = ctx;
  const coarsePointer = useMediaQuery({ pointer: "coarse" });
  // A linked environment's agent sent it from a thread there.
  const senderRef =
    row.message.linkedSender ??
    (row.message.senderThreadId === undefined
      ? null
      : scopeThreadRef(ctx.activeThreadEnvironmentId, row.message.senderThreadId));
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
    (file) => file.downloadable !== false && filePreviewKind(file) === "audio",
  );
  const otherUserFiles = userFiles.filter(
    (file) => !isVideoAttachment(file) && !userAudio.includes(file),
  );
  const unknownAttachments = (row.message.attachments ?? []).filter(
    (attachment) => !isImageAttachment(attachment) && !isFileAttachment(attachment),
  );
  const userMessage = resolveUserMessagePresentation(row.message);
  // Messages from other agents fold to one line so the user's own messages stay easy to find.
  const folded = userMessage.attribution === "agent";
  const [expanded, setExpanded] = useState(false);
  const revealFoldRef = findRevealRef(() => setExpanded(true));
  const senderShell = useQuietThreadShell(folded ? senderRef : null);
  const senderTitle = senderShell?.title.trim() || row.message.linkedSender?.title.trim();
  const senderLabel =
    senderTitle || gt({ context: "sender of a message from another agent" })`Agent`;
  // Only an environment this client is connected to can open the sender's thread there.
  const linkedSenderEnvironment = useEnvironment(row.message.linkedSender?.environmentId ?? null);
  const canOpenSender =
    senderRef !== null &&
    (row.message.linkedSender === undefined || linkedSenderEnvironment !== null);
  const resolvedContext = resolveUserMessageContext({ ...row.message, text: userMessage.text });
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
  // A lone image keeps its own shape; a 4:3 crop hides most of a wide screenshot.
  const loneImage = standaloneMedia && userVideos.length === 0 && regularImages.length === 1;
  // Several images share one rounded shape, split by hairlines.
  const collage =
    standaloneMedia &&
    userVideos.length === 0 &&
    regularImages.length > 1 &&
    regularImages.every((image) => image.source?.kind !== "snap-shot");
  const userMessageMeta = resolveUserMessageMeta(row.message.inputIntent);
  // A steer right under your previous message reads as its continuation, so only its tooltip says so.
  const steerLabelAbove = userMessageMeta !== null && !row.groupedWithPrevious;
  // Corners that touch the bubble, a neighbouring message or the steer label tighten.
  const mediaCornerClassName = cn(
    (row.groupedWithPrevious || steerLabelAbove) && "rounded-tr-joined",
    (mediaAboveText || row.groupedWithNext) && "rounded-br-joined",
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
  const plainText = replaceComposerContextReferences(
    resolvedContext.text,
    (reference) => reference.label,
  );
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
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) return;
    const copiedMarkdown: string[] = [];
    for (let index = 0; index < selection.rangeCount; index += 1) {
      const container = document.createElement("div");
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
          ? (userFiles.find((file) => file.id === record.attachmentId) ?? null)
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
              : collage
                ? cn(
                    MEDIA_EDGE_CLASS_NAME,
                    "w-64 max-w-full gap-px overflow-hidden rounded-2xl bg-black/9 dark:bg-white/12",
                    mediaCornerClassName,
                    regularImages.length === 2
                      ? "auto-rows-[154px] grid-cols-2"
                      : regularImages.length === 3
                        ? "auto-rows-[76.5px] grid-cols-[3fr_2fr]"
                        : "auto-rows-[77px] grid-cols-2",
                  )
                : regularImages.length + userVideos.length === 1
                  ? "w-80 max-w-full"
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
                      : "aspect-[4/3] overflow-hidden rounded-lg border border-border",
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
                  <LoneUserAttachmentImage
                    id={image.id}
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
                  "flex min-h-[72px] items-center justify-center px-2 py-3 text-center text-caption text-dim-foreground",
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
            key={file.id}
            file={file}
            standalone={standaloneMedia}
            cornerClassName={
              regularImages.length + userVideos.length === 1 ? mediaCornerClassName : undefined
            }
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
      {folded && senderRef && canOpenSender ? (
        <InlineButton
          onClick={() => ctx.onOpenThread(senderRef.threadId, senderRef.environmentId)}
          tone="muted"
        >
          <T>Open thread</T>
        </InlineButton>
      ) : null}
      <SharedTooltipTrigger
        render={<p className="text-dim-foreground text-meta tabular-nums" />}
        label={
          <>
            {formatChatTimestampTooltip(row.message.createdAt, ctx.timestampFormat, m)}
            {userMessageMeta && !steerLabelAbove ? (
              <span className="block">
                {userMessageIntentDescription(userMessageMeta.intent, m)}
              </span>
            ) : null}
          </>
        }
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
  if (compactCommand) {
    return (
      <div className="group/user-row flex min-w-0 flex-col gap-1">
        <SlashCommandTimelineRow
          command={compactCommand}
          actions={
            <div className={cn("flex shrink-0", ACTIONS_REVEAL_CLASS_NAME)}>{messageActions}</div>
          }
        />
        {userMessageMeta ? (
          <UserMessageMeta
            unread={row.projectedItem?.item.status === "pending"}
            intent={userMessageMeta.intent}
            label={userMessageMeta.label}
          />
        ) : null}
        <UserMessageProjectedStatus row={row} />
        {note ? (
          <div className="flex justify-end pe-1">
            <SwitchNote environmentId={ctx.activeThreadEnvironmentId} note={note} />
          </div>
        ) : null}
      </div>
    );
  }
  return (
    <div
      className="group/user-row @container relative flex flex-col items-end gap-1"
      data-user-message-attribution={folded ? "agent" : undefined}
    >
      {userMessage.attribution === "t3code" ? (
        <p className={USER_MESSAGE_ATTRIBUTION_CLASS_NAME} data-user-message-attribution="t3code">
          <T>Sent by T3 Code</T>
        </p>
      ) : null}
      {/* The row's heading already names the guest for screen readers. */}
      {userMessage.guestName !== undefined ? (
        <div aria-hidden>
          <GuestMessageName name={userMessage.guestName} />
        </div>
      ) : null}
      {userMessageMeta && steerLabelAbove ? (
        <UserMessageMeta
          unread={row.projectedItem?.item.status === "pending"}
          intent={userMessageMeta.intent}
          label={userMessageMeta.label}
        />
      ) : null}
      {mediaAboveText ? (
        <div className="flex max-w-[80%] justify-end">
          {/* The heading leads the media so screen readers reach it before the images. */}
          <MessageAuthorHeading>
            {gt({ context: "author of the user's own message" })`You`}
          </MessageAuthorHeading>
          {mediaBlock}
        </div>
      ) : null}
      {filesAboveText ? (
        <div
          className="flex max-w-[80%] flex-col items-end gap-1"
          onCopyCapture={onBodyCopyCapture}
        >
          {mediaAboveText ? null : (
            <MessageAuthorHeading>
              {gt({ context: "author of the user's own message" })`You`}
            </MessageAuthorHeading>
          )}
          <UserFileCards
            files={otherUserFiles}
            copyMarkdownFor={fileCopyMarkdown}
            lastCardClassName="rounded-br-joined"
          />
        </div>
      ) : null}
      <div
        className={cn(
          "relative min-w-0 max-w-[min(80%,32.5rem)] rounded-pane text-foreground",
          (mediaAboveText || filesAboveText || row.groupedWithPrevious || steerLabelAbove) &&
            "rounded-tr-joined",
          row.groupedWithNext && "rounded-br-joined",
          BUBBLE_CHIP_CLASS_NAME,
          userMessage.attribution === "guest"
            ? guestBubbleClassName(false)
            : !mediaOnly && !fileCardsOnly && !audioOnly && "surface-bubble",
          !folded && !mediaOnly && !fileCardsOnly && !audioOnly && "px-3.5 py-2.5",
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
                ? gt({ context: "author of the user's own message" })`You`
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
          />
        ) : null}
        {/* Find reads the DOM, so a folded message stays mounted but hidden while find is open. */}
        {!folded || expanded || ctx.findActive ? (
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
                    variant={audioOnly ? "bubble" : "chip"}
                    environmentId={ctx.activeThreadEnvironmentId}
                    resource={{
                      _tag: "attachment",
                      attachmentId: file.id,
                      fileName: file.name,
                      mimeType: file.mimeType,
                      disposition: "inline",
                    }}
                    onOpen={() => ctx.onFileOpen(file)}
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
                        <span className="block truncate">{label}</span>
                        {file.downloadable === false || pastedText ? (
                          <span className="block text-caption text-dim-foreground tabular-nums">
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
                        <InlineButton
                          aria-label={gt`Preview ${{ label }}`}
                          onClick={() => ctx.onFileOpen(file)}
                          className="min-w-0 flex-1 text-left"
                        >
                          <span className="flex min-w-0 flex-1 items-center gap-2 py-1 text-body">
                            {fileIdentity}
                            <EyeIcon className="size-4 shrink-0" />
                          </span>
                        </InlineButton>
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
                            <T>
                              Download <Var>{label}</Var>
                            </T>
                          }
                        >
                          <DownloadIcon />
                        </SharedTooltipTrigger>
                      </div>
                    );
                  }

                  return (
                    <div key={file.id} className="flex min-w-0 items-center gap-2 py-1 text-body">
                      {fileIdentity}
                    </div>
                  );
                })}
                {unknownAttachments.map((attachment) => (
                  <div
                    key={attachment.id}
                    className="flex min-w-0 items-center gap-2 py-1 text-body"
                  >
                    <PierreEntryIcon
                      pathValue={attachment.name}
                      kind="file"
                      theme={ctx.resolvedTheme}
                    />
                    <span className="min-w-0 flex-1 truncate">{attachment.name}</span>
                  </div>
                ))}
              </div>
            ) : null}
            {fileCardsOnly || audioOnly ? null : (
              <div onCopyCapture={onBodyCopyCapture}>
                <CollapsibleUserMessageBody
                  text={resolvedContext.text}
                  renderContextReference={renderContextReference}
                  skills={ctx.skills}
                  markdownCwd={ctx.markdownCwd}
                  leadingCommand={row.command?.sigil === "/" ? row.command.name : undefined}
                  collapsible={!folded}
                />
              </div>
            )}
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
      <UserMessageProjectedStatus row={row} />
      {!folded || expanded || note ? (
        <div
          className={cn(
            "flex w-full min-w-0 items-center justify-end gap-x-2 pe-1",
            floatActions && !note && "@min-[37rem]:hidden",
          )}
        >
          {!folded || expanded ? (
            <div
              className={cn(
                "flex shrink-0 justify-end",
                floatActions && "@min-[37rem]:hidden",
                ACTIONS_REVEAL_CLASS_NAME,
              )}
            >
              {messageActions}
            </div>
          ) : null}
          {note ? <SwitchNote environmentId={ctx.activeThreadEnvironmentId} note={note} /> : null}
        </div>
      ) : null}
    </div>
  );
}

const ACTIONS_REVEAL_CLASS_NAME =
  "items-center text-meta tabular-nums opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 group-focus-within/user-row:opacity-100 group-hover/user-row:opacity-100";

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
  renderContextReference: (reference: ChatMarkdownContextReference) => ReactNode;
  skills: ReadonlyArray<ServerProviderSkill>;
  markdownCwd: string | undefined;
  /** The provider command the prompt opens with, drawn as a chip in place of its `/name`. */
  leadingCommand?: string | undefined;
  collapsible?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const revealForFind = () => setExpanded(true);
  const revealRef = findRevealRef(revealForFind);
  const hasVisibleBody = props.text.trim().length > 0;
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
          <div ref={contentRef}>
            <UserMessageBody
              text={props.text}
              renderContextReference={props.renderContextReference}
              skills={props.skills}
              markdownCwd={props.markdownCwd}
              leadingCommand={props.leadingCommand}
            />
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
              className="-me-2"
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
  renderContextReference?: ((reference: ChatMarkdownContextReference) => ReactNode) | undefined;
  skills: ReadonlyArray<ServerProviderSkill>;
  markdownCwd: string | undefined;
  leadingCommand?: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  if (props.text.length === 0) {
    return null;
  }
  const token = props.leadingCommand === undefined ? null : `/${props.leadingCommand}`;
  const text = props.text.trimStart();
  if (token !== null && text.startsWith(token)) {
    const rest = text.slice(token.length).trimStart();
    return (
      <div className="flex items-baseline gap-1.5">
        <SlashCommandChip name={token.slice(1)} />
        {rest ? (
          <div className="min-w-0 flex-1">
            <UserMessageBody
              text={rest}
              renderContextReference={props.renderContextReference}
              skills={props.skills}
              markdownCwd={props.markdownCwd}
            />
          </div>
        ) : null}
      </div>
    );
  }
  return (
    <ChatMarkdown
      text={props.text}
      cwd={props.markdownCwd}
      threadRef={ctx.threadRef ?? undefined}
      skills={props.skills}
      className="text-message-foreground user-message-markdown"
      lineBreaks
      parseRawHtml={false}
      extensions={USER_MESSAGE_MARKDOWN}
      renderContextReference={props.renderContextReference}
      headingLevelOffset={MESSAGE_HEADING_LEVEL}
    />
  );
});

function UserMessageMeta({
  intent,
  label,
  unread,
}: {
  readonly unread: boolean;
  readonly intent: "steer" | "promoted_queued_to_steer";
  readonly label: string | Msg;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <SharedTooltipTrigger
      render={
        <p
          className="flex items-center gap-1 pe-1 text-caption text-dim-foreground tabular-nums"
          data-user-message-intent={intent}
        />
      }
      label={
        unread
          ? gt`Waiting for the agent to read this. It reads steers between steps, after a running command finishes.`
          : userMessageIntentDescription(intent, m)
      }
    >
      <Redo2Icon aria-hidden className="size-3" />
      {m(label)}
      {unread ? (
        <span className="ms-1">{gt({ context: "a steer message" })`waiting to be read`}</span>
      ) : null}
    </SharedTooltipTrigger>
  );
}

function userMessageIntentDescription(
  intent: "steer" | "promoted_queued_to_steer",
  resolve: MessageResolver,
): string {
  return intent === "promoted_queued_to_steer"
    ? resolve(msg("Originally queued, then promoted to steer the active turn"))
    : resolve(msg("Steered the active turn"));
}

function resolveUserMessageMeta(
  intent: ChatMessage["inputIntent"],
): { intent: "steer" | "promoted_queued_to_steer"; label: string | Msg } | null {
  if (intent !== "steer" && intent !== "promoted_queued_to_steer") return null;
  return {
    intent,
    label: msg({ context: "noun, a message that steers the running turn" })`steer`,
  };
}
