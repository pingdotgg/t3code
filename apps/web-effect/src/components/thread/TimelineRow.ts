import { Command, Component, UiSchema } from "effect/ui";
import { Html, HtmlFiles } from "effect/ui/html";
import {
  GUEST_RENDER_ROUTE,
  GUEST_SHARE_PARAM,
  EnvironmentId,
  GuestShareId,
  RunId,
  CheckpointId,
  ThreadId,
  CheckpointScopeId,
  RuntimeRequestId,
  type WorktreeSetupSnapshot,
} from "@t3tools/contracts";
import { turnItemOutputText } from "@t3tools/client-runtime/work-log/item-detail";
import { TimestampFormat } from "@t3tools/contracts/settings";
import {
  collectComposerContextReferences,
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
  type ComposerContextReferenceOccurrence,
} from "@t3tools/shared/composerContextReferences";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { buildNewThreadLink, PROMPT_LINK_MAX_PROMPT_LENGTH } from "@t3tools/shared/promptLinks";
import { proposedPlanTitle, stripDisplayedPlanMarkdown } from "@t3tools/shared/proposedPlanText";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";

import { msg } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import {
  AlarmClock,
  ArrowRight,
  Bot,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleStop,
  Download,
  Eye,
  GitFork,
  GitPullRequest,
  Hammer,
  Link,
  Smartphone,
  ChevronDown,
  ChevronRight,
  MessageCircle,
  MessagesSquare,
  Minimize2,
  RotateCcw,
  Video,
  Zap,
} from "lucide";
import { snoozeWakeLabel } from "@t3tools/client-runtime/state/thread-settled";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { formatDayAwareTimestamp, formatRelativeTimeLabel } from "../../lib/time.ts";
import { MountPierreDiff } from "../../lib/pierreDiff.ts";
import { ChatMarkdown, ChatMarkdownEvents } from "../../lib/wordsMarkdown.ts";
import { isThreadActiveStatus } from "../../model.ts";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  InlineButton,
  LucideIcon,
  PlainButton,
  Popover,
  Spinner,
  Toast,
} from "../../ui/index.ts";
import { FileTypeIcon } from "../panel/panelIcons.ts";
import { ExpandImages, OpenAttachment } from "./attachmentCommands.ts";
import {
  BUBBLE_CHIP_INK,
  CHIP,
  CHIP_ACCENT,
  CHIP_ICON,
  CHIP_LABEL,
  fileExtension,
  fileLabel,
  formatBytes,
  MEDIA_EDGE,
} from "./userMessageParts.ts";
import { Icons } from "../Icons.ts";
import { QuestionCard } from "../QuestionCard.ts";
import { AttachmentImage } from "./AttachmentImage.ts";
import { MountHtmlRender, MountMcpApp } from "./frames.ts";
import { McpSignIn } from "./McpSignIn.ts";
import { FeedbackRequestCard, LinkRequestCard, SecretRequestCard } from "./RequestCards.ts";
import { ThreadIcons } from "./threadIcons.ts";
import {
  ThreadRow,
  type ContextChip,
  type FileRef,
  workEntryLabel,
  workGroupSummary,
  type WorkEntry,
} from "../../domain/thread/timeline.ts";
import { WorkingTimer } from "./WorkingTimer.ts";
import { WorktreeSetupCard } from "./WorktreeSetupCard.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import { GetEntryDetail } from "../../queries/GetEntryDetail.ts";
import {
  CITATION_CARD_CLASS,
  citationCardLabel,
  citationPath,
  citationPreview,
  OpenCitationSource,
  splitCitations,
} from "../../lib/markdown/citations.ts";

// Opened only from a plan card; it loads on first use.
const SavePlanToWorkspace = Component.lazy("SavePlanToWorkspace", () =>
  import("./SavePlan.ts").then((module) => module.SavePlanToWorkspace),
);

export const TimelineRowProps = Schema.Struct({
  row: ThreadRow,
  /** False while the thread stays mounted but hidden: an MCP app closes until it shows again. */
  onScreen: Schema.optional(Schema.Boolean),
  threadId: ThreadId,
  theme: Schema.Literals(["dark", "light"]),
  busy: Schema.Boolean,
  /** The find query when this row matches it, else "": matched rows open what would hide it. */
  findQuery: Schema.String,
  /** A viewer that cannot act on the thread: every control that would reach it is left out. */
  readOnly: Schema.Boolean,
  /** Set on the guest page: files and published pages load through that share's guest routes. */
  guestShareId: Schema.NullOr(GuestShareId),
  timestampFormat: TimestampFormat,
  /** The thread's checkout, which relative file paths in its markdown resolve against. */
  cwd: Schema.String,
  /** Where a work entry's full output loads from; the guest page has none to read. */
  environmentId: Schema.optional(EnvironmentId),
  /**
   * Set while a citation jumps to this row: whether its plan shows. The timeline owns it, so a
   * row the list remounts keeps what the reader chose; the toggle emits `RequestedCitedPlanOpen`.
   */
  citedPlanOpen: Schema.optional(Schema.Boolean),
});
type TimelineRowProps = typeof TimelineRowProps.Type;

const ApprovalDecision = Schema.Literals(["accept", "acceptForSession", "decline"]);

export const TimelineRowMessage = UiSchema.TaggedEnum({
  ToggledItem: { disclosure: Schema.String, open: Schema.Boolean },
  ToggledCitedPlan: { open: Schema.Boolean },
  PressedCopy: { id: Schema.String, text: Schema.String },
  CompletedCopy: { id: Schema.String },
  ElapsedCopyFeedback: { id: Schema.String },
  PressedRewind: {},
  CancelledRewind: {},
  ConfirmedRewind: { restoreFiles: Schema.Boolean },
  PressedFork: { runId: RunId },
  PressedReply: { text: Schema.String },
  PressedImplementPlan: { markdown: Schema.String },
  PressedDownloadPlan: { markdown: Schema.String },
  PressedApproval: { requestId: RuntimeRequestId, decision: ApprovalDecision },
  SubmittedQuestion: {
    requestId: RuntimeRequestId,
    answers: Schema.Record(Schema.String, Schema.String),
  },
  DismissedQuestion: { requestId: RuntimeRequestId },
  PressedOpenThread: { threadId: ThreadId },
  PressedCitation: { path: Schema.String },
  PressedImage: { attachmentId: Schema.String },
  PressedVideo: { attachmentId: Schema.String, name: Schema.String },
  PressedAttachment: { attachmentId: Schema.String, name: Schema.String, download: Schema.Boolean },
  SettledAttachment: { name: Schema.String, download: Schema.Boolean, opened: Schema.Boolean },
  PressedStatusAction: { action: Schema.Literals(["unsettle", "unsnooze"]) },
  EmittedMarkdown: { event: ChatMarkdownEvents },
  PressedRetryWorkspacePreparation: { runId: RunId },
  RequestedOpenSetupTerminal: { terminalId: Schema.String },
});
type TimelineRowMessage = typeof TimelineRowMessage.Type;

/** The row events as fields, so a parent can extend them with its own. */
export const timelineRowEventFields = {
  RequestedFork: { runId: RunId },
  RequestedRewind: {
    checkpointId: CheckpointId,
    scopeId: CheckpointScopeId,
    restoreFiles: Schema.Boolean,
    text: Schema.String,
  },
  RequestedReply: { text: Schema.String },
  RequestedImplementPlan: { markdown: Schema.String },
  DecidedApproval: { requestId: RuntimeRequestId, decision: ApprovalDecision },
  AnsweredQuestion: {
    requestId: RuntimeRequestId,
    answers: Schema.Record(Schema.String, Schema.String),
  },
  DismissedQuestion: { requestId: RuntimeRequestId },
  RequestedOpenThread: { threadId: ThreadId },
  /** A stopped worktree preparation's Retry. */
  RequestedRetryWorkspacePreparation: { runId: RunId },
  RequestedOpenSetupTerminal: { terminalId: Schema.String },
  /** The status line's way out: un-settle or wake the thread. */
  RequestedStatusAction: { action: Schema.Literals(["unsettle", "unsnooze"]) },
  /** A markdown file or folder link: the right panel's Files tab opens it. */
  RequestedOpenFile: {
    path: Schema.String,
    line: Schema.NullOr(Schema.Number),
    column: Schema.NullOr(Schema.Number),
    isDirectory: Schema.Boolean,
  },
  RequestedOpenInEditor: {
    path: Schema.String,
    line: Schema.NullOr(Schema.Number),
    column: Schema.NullOr(Schema.Number),
  },
  RequestedRevealFile: { path: Schema.String },
  RequestedRunInTerminal: { command: Schema.String },
  RequestedFileDrag: { path: Schema.String },
  /** A pull request or issue link: it opens in the right panel, or in the browser. */
  RequestedOpenChangeRequest: { url: Schema.String },
} as const;

export const TimelineRowEvents = UiSchema.TaggedEnum({
  ...timelineRowEventFields,
  RequestedCitedPlanOpen: { open: Schema.Boolean },
  /** A section opened or closed; its growth must not pull the timeline to its end. */
  ToggledDisclosure: {},
});

const CopyText = Command.make(
  "t3/thread/CopyText",
  { args: { id: Schema.String, text: Schema.String } },
  ({ id, text }) =>
    Effect.sync(() => {
      if (typeof navigator !== "undefined" && navigator.clipboard) {
        void navigator.clipboard.writeText(text);
      }
      return TimelineRowMessage.CompletedCopy({ id });
    }),
);

const WaitBeforeCopyReset = Command.make(
  "t3/thread/WaitBeforeCopyReset",
  { args: { id: Schema.String } },
  ({ id }) =>
    Effect.sleep("1500 millis").pipe(Effect.as(TimelineRowMessage.ElapsedCopyFeedback({ id }))),
);

const DownloadPlan = Command.make(
  "t3/thread/DownloadPlan",
  { args: { markdown: Schema.String } },
  ({ markdown }) => {
    const slug =
      (proposedPlanTitle(markdown) ?? "plan")
        .toLowerCase()
        .replace(/[`'".,!?()[\]{}]+/g, "")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || "plan";
    return HtmlFiles.download(
      new File([`${markdown.trimEnd()}\n`], `${slug}.md`, {
        type: "text/markdown;charset=utf-8",
      }),
    ).pipe(Effect.as(Component.noop));
  },
);

type H = Html.H<TimelineRowMessage>;

interface EntryDetail {
  readonly state: "loading" | "loaded" | "gone" | "failed";
  readonly output: string;
  readonly error: string;
}

/** The Model with the opened entries' full items, by work entry, for output the wire left out. */
type Model = typeof TimelineRowModel.Type & {
  readonly details: Readonly<Record<string, EntryDetail>>;
};

const TimelineRowModel = Schema.Struct({
  expanded: Schema.Record(Schema.String, Schema.Boolean),
  copiedId: Schema.NullOr(Schema.String),
  confirmingRewind: Schema.Boolean,
});

const LONG_USER_MESSAGE_CHARS = 900;
const LONG_USER_MESSAGE_LINES = 14;
const LONG_PLAN_LINES = 24;

/** A row's timestamp, as apps/web TimelineRowTimestamp. */
export function formatTime(iso: string, format: TimestampFormat, m: M): string {
  return formatDayAwareTimestamp(iso, format, Date.now(), undefined, m);
}

/** apps/web promptLinkFor: a hosted-app link that starts a thread with this prompt. */
function promptLinkFor(prompt: string): string | null {
  const trimmed = isAttachmentOnlyBootstrapPrompt(prompt) ? "" : prompt.trim();
  if (trimmed.length === 0 || trimmed.length > PROMPT_LINK_MAX_PROMPT_LENGTH) return null;
  return buildNewThreadLink({ prompt: trimmed });
}

/** The opening lines of a response, quoted, which a reply starts the composer with. */
export function replyQuote(text: string): string {
  const lines = text.trim().split("\n").slice(0, 3);
  return `${lines.map((line) => `> ${line}`).join("\n")}\n\n`;
}

function markdown(
  h: H,
  source: string,
  row: Pick<TimelineRowProps, "theme" | "cwd" | "threadId" | "readOnly" | "guestShareId">,
  options: { readonly className?: string; readonly findText?: boolean } = {},
) {
  // Guests and read-only viewers get the copy items only; nothing reaches the host.
  const actions = !row.readOnly && row.guestShareId === null;
  return ChatMarkdown(h, {
    key: "markdown",
    props: {
      markdown: source,
      theme: row.theme,
      ...(row.cwd ? { cwd: row.cwd } : {}),
      className: `t3-words-markdown t3-chat-markdown ${options.className ?? ""}`.trim(),
      findText: options.findText ?? false,
      actions,
      ...(actions ? { threadId: row.threadId } : {}),
    },
    onEmit: (event) => TimelineRowMessage.EmittedMarkdown({ event }),
  });
}

/** The text a selection can cite, as apps/web's AssistantCitationSource marks it. */
const citationSource = (h: H, messageId: string, content: ReturnType<typeof markdown>) =>
  h.div.attr("data-assistant-citation-source", messageId).children(content);

function matches(props: TimelineRowProps, text: string) {
  const query = props.findQuery.trim().toLowerCase();
  return query.length > 0 && text.toLowerCase().includes(query);
}

function toggle(model: Model, id: string, fallback: boolean) {
  const open = model.expanded[id] ?? fallback;
  return { open, onPress: TimelineRowMessage.ToggledItem({ disclosure: id, open: !open }) };
}

function copyButton(
  h: H,
  m: M,
  model: Model,
  id: string,
  text: string,
  label: string,
  icon: "copy" | "link" = "copy",
) {
  const name = model.copiedId === id ? m(msg("Copied")) : label;
  return Button(h, {
    variant: "ghost-muted",
    size: "icon-xs",
    onPress: TimelineRowMessage.PressedCopy({ id, text }),
  })
    .attr("aria-label", name)
    .attr("title", name)
    .children(
      model.copiedId === id
        ? Icons.check(h, 12)
        : icon === "link"
          ? LucideIcon(h, Link, { size: 12 })
          : ThreadIcons.copy(h, 12),
    );
}

// apps/web ACTIONS_REVEAL_CLASS_NAME: row actions show on hover, focus or touch.
const hoverActions =
  "flex items-center text-xs tabular-nums opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover:opacity-100";
const timestamp = (h: H, time: string) =>
  time && h.p.class("text-xs tabular-nums text-muted-foreground").children(time);

type ReferenceChip<C> = (occurrence: ComposerContextReferenceOccurrence, key: string) => C;

/** Text with each context reference drawn as its chip, as apps/web's user message markdown does. */
function withReferenceChips<C>(text: string, keyPrefix: string, chip: ReferenceChip<C>) {
  const occurrences = collectComposerContextReferences(text);
  if (occurrences.length === 0) return [text];
  const parts: Array<string | C> = [];
  let at = 0;
  occurrences.forEach((occurrence, index) => {
    if (occurrence.start > at) parts.push(text.slice(at, occurrence.start));
    parts.push(chip(occurrence, `${keyPrefix}:${index}`));
    at = occurrence.end;
  });
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}

type CitationSegment = Extract<ReturnType<typeof splitCitations>[number], { _tag: "citation" }>;

/** apps/web's quote card for a citation link in the message. */
function citationCard(h: H, m: M, segment: CitationSegment, index: number) {
  const { citation, leading, trailing } = segment;
  const preview = citationPreview(citation);
  return h.span
    .key(`citation:${index}`)
    .class(
      CITATION_CARD_CLASS.outer,
      leading ? "" : CITATION_CARD_CLASS.leadingGap,
      trailing ? "" : CITATION_CARD_CLASS.trailingGap,
    )
    .children(
      h.a
        .attr("href", citationPath(citation))
        .attr("aria-label", citationCardLabel(citation, m))
        .attr("data-thread-find-ignore", "")
        .class(CITATION_CARD_CLASS.link)
        .on("click", () => TimelineRowMessage.PressedCitation({ path: citationPath(citation) }), {
          preventDefault: true,
        })
        .children(
          h.span
            .attr("dir", "auto")
            .class(CITATION_CARD_CLASS.preview)
            .children(
              preview.whole
                ? preview.text
                : [
                    preview.before,
                    h.mark.class(CITATION_CARD_CLASS.mark).children(preview.text),
                    preview.after,
                  ],
            ),
        ),
      citation.comment
        ? h.span.attr("dir", "auto").class(CITATION_CARD_CLASS.comment).children(citation.comment)
        : null,
    );
}

/** The message's text with apps/web's quote cards and context chips in place of their links. */
function userMessageText<C>(h: H, m: M, text: string, chip: ReferenceChip<C>) {
  const segments = splitCitations(text);
  return segments.flatMap<string | C | ReturnType<typeof citationCard>>((segment, index) =>
    segment._tag === "text"
      ? withReferenceChips(
          // The card is a block, so the line breaks beside it would add blank lines.
          segments.length === 1 ? segment.text : segment.text.replace(/^\n/, "").replace(/\n$/, ""),
          `text:${index}`,
          chip,
        )
      : [citationCard(h, m, segment, index)],
  );
}

const CHIP_ATTRS = { "data-slot": "context-chip", "data-thread-find-ignore": "" };

function downloadButton(h: H, m: M, file: FileRef) {
  const label = m(msg`Download ${{ label: fileLabel(file, m) }}`);
  return Button(h, {
    variant: "ghost-muted",
    size: "icon-xs",
    onPress: TimelineRowMessage.PressedAttachment({
      attachmentId: file.attachmentId,
      name: file.name,
      download: true,
    }),
  })
    .attr("aria-label", label)
    .attr("title", label)
    .children(LucideIcon(h, Download, { size: 14 }));
}

/** apps/web's preview annotation chip: its screenshot and comment in a popover. */
function annotationChip(
  h: H,
  m: M,
  model: Model,
  chip: ContextChip,
  key: string,
  guestShareId: GuestShareId | null,
) {
  const disclosure = `annotation:${chip.id}`;
  const open = model.expanded[disclosure] === true;
  const accessibleLabel = m(msg`Preview annotation, ${{ label: chip.label }}`);
  return Popover.Root<TimelineRowMessage, Component.Requirements<typeof AttachmentImage>>(h, {
    key,
    props: { open, side: "top", align: "center" },
    onEmit: Popover.events(h, {
      onOpen: () => TimelineRowMessage.ToggledItem({ disclosure, open: true }),
      onClose: () => TimelineRowMessage.ToggledItem({ disclosure, open: false }),
    }),
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({ element: h.button })
          .attr("type", "button")
          .attr("data-slot", "context-chip")
          .attr("data-thread-find-ignore", "")
          .attr("aria-label", m(msg`${{ label: accessibleLabel }}. Show details`))
          .class(CHIP, CHIP_ACCENT["preview-annotation"]!)
          .children(
            LucideIcon(h, CHIP_ICON["preview-annotation"]!, { size: 14 }),
            h.span.class(CHIP_LABEL).children(chip.label),
          ),
        popover.mounted &&
          Popover.Content(h, popover, {
            padding: "none",
            popupClass: "w-80",
            children: [
              h.div.class("p-2").children(
                popover.title(h.h2.class("sr-only")).children(accessibleLabel),
                h.div
                  .class(
                    "max-w-full overflow-hidden whitespace-normal rounded-lg border border-border/70 bg-background/70",
                  )
                  .children(
                    chip.screenshot === null
                      ? h.div
                          .class(
                            "border-b border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground",
                          )
                          .children(m(msg("Screenshot unavailable")))
                      : h.div
                          .class("max-h-64 overflow-hidden border-b border-border/70 bg-muted")
                          .children(
                            AttachmentImage(h, {
                              key: chip.screenshot.attachmentId,
                              props: { ...chip.screenshot, guestShareId, fit: "contain" },
                            }),
                          ),
                    h.div
                      .class("min-w-0 px-3 py-2.5")
                      .children(
                        h.div
                          .class("text-xs font-medium text-foreground")
                          .children(chip.heading || m(msg("Preview annotation"))),
                        chip.detail &&
                          h.div
                            .class("mt-1 whitespace-pre-wrap break-words text-sm")
                            .children(chip.detail),
                      ),
                  ),
              ),
            ],
          }),
      ),
  });
}

function renderUserMessage(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "UserMessage" }>,
  props: TimelineRowProps,
  model: Model,
) {
  const time = formatTime(row.createdAt, props.timestampFormat, m);
  const promptLink = props.readOnly ? null : promptLinkFor(row.text);
  const isLong =
    row.text.length > LONG_USER_MESSAGE_CHARS ||
    row.text.split("\n").length > LONG_USER_MESSAGE_LINES;
  const body = toggle(model, "body", false);
  const collapsed = isLong && !body.open && !matches(props, row.text);
  const isSteer = row.intent === "steer" || row.intent === "promoted_queued_to_steer";
  // apps/web: another agent's message folds to one line so the user's own stay easy to find.
  const folded = row.attribution === "agent";
  const fold = toggle(model, "fold", false);
  const foldOpen = fold.open || matches(props, row.text);
  const sender = row.sender ?? m(msg({ context: "sender of a message from another agent" })`Agent`);
  const contextById = new Map(row.context.map((chip) => [chip.id, chip]));
  const attachmentOf = (contextId: string) => {
    const chip = contextById.get(contextId);
    return (chip?.kind === "file" || chip?.kind === "image") && chip.attachmentId !== null
      ? chip.attachmentId
      : null;
  };
  const plainText = replaceComposerContextReferences(row.text, (reference) => reference.label);
  const summary =
    plainText
      .split(/\r?\n/)
      .find((line) => line.trim().length > 0)
      ?.trim() ?? "";

  // apps/web TimelineUserMessageRow's layout: what the message carries decides its shape.
  const images = row.images;
  const videos = row.attachments.filter((file) => file.media === "video");
  const audio = row.attachments.filter((file) => file.media === "audio");
  const files = row.attachments.filter((file) => file.media === "file");
  const unknown = row.attachments.filter((file) => file.media === "other");
  const chipped = new Set(
    collectComposerContextReferences(row.text).flatMap((reference) => {
      const id = attachmentOf(reference.contextId);
      return id === null ? [] : [id];
    }),
  );
  const unchippedFiles = files.filter((file) => !chipped.has(file.attachmentId));
  const ownShape = !folded && row.guest === null;
  const mediaCount = images.length + videos.length;
  const onlyReferencesTo = (only: ReadonlyArray<FileRef>) => {
    const ids = new Set(only.map((file) => file.attachmentId));
    return (
      replaceComposerContextReferences(row.text, (reference) => {
        const id = attachmentOf(reference.contextId);
        return id !== null && ids.has(id) ? "" : reference.label;
      }).trim() === ""
    );
  };
  // Images or videos sent without words show as media, not as a bubble around them.
  const mediaOnly =
    ownShape &&
    row.text.trim() === "" &&
    audio.length === 0 &&
    unchippedFiles.length === 0 &&
    unknown.length === 0 &&
    mediaCount > 0;
  // Media sent with words sits above the bubble as its own shape, like a chat app.
  const mediaAboveText = ownShape && !mediaOnly && mediaCount > 0;
  const standalone = mediaOnly || mediaAboveText;
  const loneImage = standalone && videos.length === 0 && images.length === 1;
  const collage = standalone && videos.length === 0 && images.length > 1;
  const fileCardsOnly =
    ownShape &&
    files.length > 0 &&
    mediaCount + audio.length + unknown.length === 0 &&
    onlyReferencesTo(files);
  const audioOnly =
    ownShape &&
    audio.length > 0 &&
    mediaCount + files.length + unknown.length === 0 &&
    onlyReferencesTo(audio);
  const bubbleless = mediaOnly || fileCardsOnly || audioOnly;

  const mediaBlock =
    mediaCount > 0 &&
    h.div
      .class(
        "grid",
        !standalone
          ? "mb-2 max-w-[210px] grid-cols-2 gap-2"
          : loneImage
            ? "max-w-full"
            : collage
              ? `${MEDIA_EDGE} w-80 max-w-full gap-px overflow-hidden rounded-2xl bg-black/9 dark:bg-white/12 ${
                  images.length === 2
                    ? "auto-rows-[12rem] grid-cols-2"
                    : images.length === 3
                      ? "auto-rows-[calc(6rem-0.5px)] grid-cols-[3fr_2fr]"
                      : "auto-rows-[6rem] grid-cols-2"
                }`
              : mediaCount === 1
                ? "w-80 max-w-full"
                : "w-80 max-w-full grid-cols-2 gap-2",
      )
      .children(
        images.map((image, index) =>
          h.div
            .key(`image:${image.attachmentId}`)
            .class(
              "bg-background/70",
              loneImage
                ? `${MEDIA_EDGE} overflow-hidden rounded-2xl`
                : collage
                  ? `overflow-hidden bg-background ${
                      images.length === 3 && index === 0
                        ? "row-span-2"
                        : images.length > 3 &&
                            images.length % 2 === 1 &&
                            index === images.length - 1
                          ? "col-span-2"
                          : ""
                    }`
                  : standalone
                    ? `${MEDIA_EDGE} aspect-[4/3] overflow-hidden rounded-2xl`
                    : "aspect-[4/3] overflow-hidden rounded-lg border border-border/80",
            )
            .children(
              AttachmentImage(h, {
                key: image.attachmentId,
                props: {
                  ...image,
                  guestShareId: props.guestShareId,
                  fit: loneImage ? "contain" : "cover",
                  gallery: images,
                },
              }),
            ),
        ),
        videos.map((file) =>
          h.div
            .key(`video:${file.attachmentId}`)
            .class(
              "overflow-hidden",
              standalone ? `${MEDIA_EDGE} rounded-2xl` : "rounded-lg border border-border/80",
            )
            .children(
              AttachmentImage(h, {
                key: file.attachmentId,
                props: { ...file, guestShareId: props.guestShareId, media: "video", fit: "cover" },
              }),
            ),
        ),
      );

  const referenceChip = (occurrence: ComposerContextReferenceOccurrence, key: string) => {
    const chip = contextById.get(occurrence.contextId);
    const label = occurrence.label;
    const chipClass = (kind: string) => `${CHIP} ${CHIP_ACCENT[kind] ?? CHIP_ACCENT.unresolved}`;
    const glyph = (kind: string) =>
      kind === "file" || kind === "mention"
        ? FileTypeIcon(h, label, 14)
        : LucideIcon(h, CHIP_ICON[kind] ?? CHIP_ICON.file!, { size: 14 });
    const chipLabel = (extra?: string) =>
      h.span
        .class(CHIP_LABEL)
        .children(label, extra ? h.span.class("ms-[0.33em] text-3xs").children(extra) : null);
    if (chip === undefined) {
      return h.span
        .key(key)
        .attrs(CHIP_ATTRS)
        .class(chipClass("unresolved"))
        .attr("title", m(msg("This context is no longer available.")))
        .attr("aria-label", m(msg`Unavailable context, ${{ label }}`))
        .children(LucideIcon(h, CircleDashed, { size: 14 }), chipLabel());
    }
    const attachmentId = chip.attachmentId;
    if (chip.kind === "image" && attachmentId !== null) {
      const image = images.find((candidate) => candidate.attachmentId === attachmentId);
      const size = formatAttachmentSize(image?.sizeBytes ?? 0, m);
      return h.button
        .key(key)
        .attrs(CHIP_ATTRS)
        .class(chipClass("image"))
        .attr("type", "button")
        .attr("aria-label", m(msg`Image attachment, ${{ name: label }}, ${{ size }}`))
        .on("click", TimelineRowMessage.PressedImage({ attachmentId }))
        .children(glyph("image"), chipLabel(size));
    }
    if (chip.kind === "file" && attachmentId !== null) {
      const file = row.attachments.find((candidate) => candidate.attachmentId === attachmentId);
      // The inline player stands in for an audio file's chip.
      if (file?.media === "audio") return null;
      if (file !== undefined) {
        const name = fileLabel(file, m);
        const size = formatAttachmentSize(file.sizeBytes, m);
        const video = file.media === "video";
        return h.button
          .key(key)
          .attrs(CHIP_ATTRS)
          .class(chipClass(video ? "video" : "file"))
          .attr("type", "button")
          .attr(
            "aria-label",
            video
              ? m(msg`Video attachment, ${{ label: name }}, ${{ size }}`)
              : m(msg`File attachment, ${{ label: name }}, ${{ size }}`),
          )
          .attr("title", `${name}\n${size}`)
          .on(
            "click",
            video
              ? TimelineRowMessage.PressedVideo({ attachmentId, name: file.name })
              : TimelineRowMessage.PressedAttachment({
                  attachmentId,
                  name: file.name,
                  download: false,
                }),
          )
          .children(
            video ? LucideIcon(h, Video, { size: 14 }) : FileTypeIcon(h, file.name, 14),
            chipLabel(size),
          );
      }
    }
    if (chip.kind === "thread" && chip.threadId !== null && !props.readOnly) {
      return h.button
        .key(key)
        .attrs(CHIP_ATTRS)
        .class(chipClass("thread"))
        .attr("type", "button")
        .attr("title", chip.detail)
        .on("click", TimelineRowMessage.PressedOpenThread({ threadId: chip.threadId }))
        .children(glyph("thread"), chipLabel());
    }
    if (chip.kind === "preview-annotation") {
      return annotationChip(h, m, model, chip, key, props.guestShareId);
    }
    return h.span
      .key(key)
      .attrs(CHIP_ATTRS)
      .class(chipClass(chip.kind))
      .attr("title", chip.detail || chip.label)
      .attr("data-context-kind", chip.kind)
      .children(glyph(chip.kind), chipLabel());
  };

  const fileRow = (file: FileRef) => {
    const name = fileLabel(file, m);
    return h.div
      .key(`file:${file.attachmentId}`)
      .class("flex min-w-0 items-center gap-1")
      .children(
        PlainButton(h, {
          onPress: TimelineRowMessage.PressedAttachment({
            attachmentId: file.attachmentId,
            name: file.name,
            download: false,
          }),
        })
          .attr("aria-label", m(msg`Preview ${{ label: name }}`))
          .class(
            "flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md py-1 text-left text-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
          )
          .children(
            FileTypeIcon(h, file.name, 16),
            h.span
              .class("min-w-0 flex-1")
              .children(
                h.span.class("block truncate").children(name),
                file.pastedText &&
                  h.span
                    .class("block text-xs tabular-nums text-muted-foreground")
                    .children(formatBytes(file.sizeBytes)),
              ),
            LucideIcon(h, Eye, { size: 16 }),
          ),
        downloadButton(h, m, file),
      );
  };

  const fileCard = (file: FileRef) => {
    const name = fileLabel(file, m);
    return h.div
      .key(`card:${file.attachmentId}`)
      .class(
        "flex w-64 max-w-full items-center gap-1 rounded-2xl bg-message py-2 ps-2 pe-1 text-message-foreground",
      )
      .children(
        PlainButton(h, {
          onPress: TimelineRowMessage.PressedAttachment({
            attachmentId: file.attachmentId,
            name: file.name,
            download: false,
          }),
        })
          .attr("aria-label", m(msg`Preview ${{ label: name }}`))
          .class(
            "group/file flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
          )
          .children(
            h.span
              .class("flex size-9 shrink-0 items-center justify-center rounded-lg bg-background/60")
              .children(FileTypeIcon(h, file.name, 16)),
            h.span
              .class("min-w-0 flex-1")
              .children(
                h.span
                  .class("block truncate text-sm font-medium group-hover/file:underline")
                  .children(name),
                h.span
                  .class("block text-xs tabular-nums text-muted-foreground")
                  .children(
                    file.pastedText
                      ? formatBytes(file.sizeBytes)
                      : `${fileExtension(file, m)} · ${formatBytes(file.sizeBytes)}`,
                  ),
              ),
          ),
        downloadButton(h, m, file),
      );
  };

  return h.div
    .attr("data-timeline-row", "user")
    .attr("data-timeline-row-id", row.id)
    .class("group flex flex-col items-end gap-1")
    .attr("data-user-message-attribution", folded ? "agent" : undefined)
    .children(
      row.attribution === "t3code" &&
        h.p.class("me-1 text-2xs text-muted-foreground/70").children(m(msg("Sent by T3 Code"))),
      (isSteer || row.guest !== null) &&
        h.div
          .class("flex items-center gap-1 pr-1 text-[11px] text-muted-foreground")
          .children(
            isSteer && Icons.rotateCcw(h, 10),
            h.span.children(
              row.guest !== null
                ? m(msg`${{ name: row.guest }} (guest)`)
                : m(msg({ context: "noun, a message that steers the running turn" })`Steer`),
            ),
          ),
      mediaAboveText && h.div.class("flex max-w-[80%] justify-end").children(mediaBlock),
      h.div
        .class(
          "relative min-w-0 max-w-[80%] rounded-2xl text-sm leading-relaxed text-message-foreground",
          BUBBLE_CHIP_INK,
          bubbleless ? "" : "bg-message",
          mediaAboveText ? "rounded-tr-md" : "",
          folded ? (foldOpen ? "w-full" : "") : bubbleless ? "" : "p-3",
        )
        .children(
          folded &&
            PlainButton(h, { onPress: fold.onPress })
              .attr("aria-expanded", foldOpen ? "true" : "false")
              .class(
                "flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-2xl px-3 py-2 text-left text-sm focus-visible:outline-2 focus-visible:outline-ring",
              )
              .children(
                h.span
                  .class("flex shrink-0 text-muted-foreground")
                  .children(LucideIcon(h, MessagesSquare, { size: 16 })),
                h.span
                  .class("shrink-0 text-muted-foreground", row.sender ? "max-w-1/2 truncate" : "")
                  .children(sender),
                h.span.class("min-w-0 flex-1 truncate").children(summary.normalize("NFC")),
                h.span
                  .class(
                    "flex shrink-0 text-muted-foreground transition-transform",
                    foldOpen ? "rotate-180" : "",
                  )
                  .children(LucideIcon(h, ChevronDown, { size: 14 })),
              ),
          h.div
            .attr("hidden", folded && !foldOpen ? "" : undefined)
            .class(folded ? "max-h-96 overflow-auto px-3 pb-3" : "")
            .children(
              !mediaAboveText && mediaBlock,
              audio.length > 0 &&
                h.div.class("flex max-w-full flex-col gap-1", audioOnly ? "" : "mb-2").children(
                  audio.map((file) =>
                    AttachmentImage(h, {
                      key: `audio:${file.attachmentId}`,
                      props: { ...file, guestShareId: props.guestShareId, media: "audio" },
                    }),
                  ),
                ),
              fileCardsOnly &&
                h.div.class("flex flex-col items-end gap-1").children(files.map(fileCard)),
              !fileCardsOnly &&
                (unchippedFiles.length > 0 || unknown.length > 0) &&
                h.div.class("mb-2 flex flex-col gap-1").children(
                  unchippedFiles.map(fileRow),
                  unknown.map((file) =>
                    h.div
                      .key(`other:${file.attachmentId}`)
                      .class("flex min-w-0 items-center gap-2 py-1 text-sm")
                      .children(
                        FileTypeIcon(h, file.name, 16),
                        h.span.class("min-w-0 flex-1 truncate").children(file.name),
                      ),
                  ),
                ),
              !fileCardsOnly &&
                !audioOnly &&
                row.text.trim().length > 0 &&
                h.div
                  .attr("data-thread-find-text", "true")
                  .class(
                    "whitespace-pre-wrap break-words",
                    collapsed ? "max-h-44 overflow-hidden" : "",
                  )
                  .attr(
                    "style",
                    collapsed
                      ? "mask-image:linear-gradient(to bottom,black calc(100% - 1.75rem),transparent);-webkit-mask-image:linear-gradient(to bottom,black calc(100% - 1.75rem),transparent)"
                      : "",
                  )
                  .children(userMessageText(h, m, row.text, referenceChip)),
              isLong &&
                h.div.class("mt-1.5 flex justify-end").children(
                  Button(h, { variant: "ghost-muted", size: "micro", onPress: body.onPress })
                    .attr("aria-expanded", body.open ? "true" : "false")
                    .children(body.open ? m(msg("Show less")) : m(msg("Show full message"))),
                ),
            ),
        ),
      model.confirmingRewind && row.rewind !== null
        ? Card.Root(h)
            .attr("role", "group")
            .attr("aria-label", m(msg("Rewind to this message")))
            .class("max-w-[82%] gap-2 p-3 text-xs")
            .children(
              h.p.children(
                m(msg("Rewind to this message? Everything after it is removed from the thread.")),
              ),
              h.div.class("flex flex-wrap justify-end gap-1.5").children(
                Button(h, {
                  variant: "ghost-muted",
                  size: "compact",
                  onPress: TimelineRowMessage.CancelledRewind(),
                }).children(m(msg("Cancel"))),
                Button(h, {
                  variant: "outline",
                  size: "compact",
                  onPress: TimelineRowMessage.ConfirmedRewind({ restoreFiles: false }),
                }).children(m(msg("Rewind conversation"))),
                row.rewind.canRestoreFiles &&
                  Button(h, {
                    variant: "default",
                    size: "compact",
                    onPress: TimelineRowMessage.ConfirmedRewind({ restoreFiles: true }),
                  }).children(m(msg("Rewind and restore files"))),
              ),
            )
        : h.div.class(hoverActions, "w-full max-w-[80%] justify-end gap-x-2 pe-1").children(
            timestamp(h, time),
            h.div.class("flex items-center gap-0.5").children(
              row.rewind !== null &&
                !props.readOnly &&
                Button(h, {
                  variant: "ghost",
                  size: "icon-xs",
                  disabled: props.busy,
                  onPress: TimelineRowMessage.PressedRewind(),
                })
                  .attr("aria-label", m(msg("Edit from here")))
                  .attr("title", m(msg("Edit from here")))
                  .children(ThreadIcons.pencil(h, 12)),
              copyButton(h, m, model, row.id, row.text, m(msg("Copy message"))),
              promptLink !== null &&
                copyButton(
                  h,
                  m,
                  model,
                  `${row.id}:prompt-link`,
                  promptLink,
                  m(msg("Copy prompt link")),
                  "link",
                ),
            ),
          ),
    );
}

function renderAssistantMessage(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "AssistantMessage" }>,
  props: TimelineRowProps,
  model: Model,
) {
  const time = formatTime(row.createdAt, props.timestampFormat, m);
  return h.div
    .attr("data-timeline-row", "assistant")
    .attr("data-timeline-row-id", row.id)
    .class("group min-w-0 px-1 py-0.5")
    .children(
      citationSource(
        h,
        row.messageId,
        markdown(h, row.text || (row.streaming ? "…" : ""), props, { findText: true }),
      ),
      // As apps/web, only a turn's answer carries the copy, fork and reply actions, not the
      // messages its fold hides.
      row.foldId === null &&
        !row.streaming &&
        row.text.length > 0 &&
        h.div.class(hoverActions, "mt-1.5 gap-2").children(
          copyButton(h, m, model, row.id, row.text, m(msg("Copy message"))),
          row.canFork &&
            !props.readOnly &&
            row.runId !== null &&
            Button(h, {
              variant: "ghost",
              size: "icon-xs",
              disabled: props.busy,
              onPress: TimelineRowMessage.PressedFork({ runId: row.runId }),
            })
              .attr("aria-label", m(msg("Fork from this response")))
              .attr("title", m(msg("Fork from this response")))
              .children(ThreadIcons.gitFork(h, 12)),
          !props.readOnly &&
            Button(h, {
              variant: "ghost-muted",
              size: "icon-xs",
              onPress: TimelineRowMessage.PressedReply({ text: row.text }),
            })
              .attr("aria-label", m(msg("Reply to this response")))
              .attr("title", m(msg("Reply to this response")))
              .children(ThreadIcons.reply(h, 12)),
          timestamp(h, time),
        ),
    );
}

function entryIcon(h: H, entry: WorkEntry) {
  if (entry.itemType === "reasoning") return ThreadIcons.brain(h, 16);
  if (entry.itemType === "user_input_request" || entry.itemType === "approval_request") {
    return LucideIcon(h, MessageCircle, { size: 16 });
  }
  if (entry.itemType === "todo_list") return ThreadIcons.listTodo(h, 16);
  switch (entry.action) {
    case "command":
      return Icons.terminal(h, 16);
    case "edit":
      return Icons.squarePen(h, 16);
    case "read":
      return ThreadIcons.eye(h, 16);
    case "search":
      return ThreadIcons.globe(h, 16);
    case "code-search":
      return Icons.search(h, 16);
    case "thread-create":
      return ThreadIcons.bot(h, 16);
    default:
      return ThreadIcons.wrench(h, 16);
  }
}

/** apps/web toolGroupSummaryIconName. */
function groupIcon(h: H, kind: string) {
  switch (kind) {
    case "pull-request":
    case "link-pr":
    case "unlink-pr":
    case "list-prs":
    case "watch-pr":
    case "unwatch-pr":
      return LucideIcon(h, GitPullRequest, { size: 16 });
    case "read":
      return ThreadIcons.eye(h, 16);
    case "edit":
      return Icons.squarePen(h, 16);
    case "command":
      return Icons.terminal(h, 16);
    case "thread-create":
    case "agent-tool":
      return ThreadIcons.bot(h, 16);
    case "browser":
    case "search":
      return ThreadIcons.globe(h, 16);
    case "device":
      return LucideIcon(h, Smartphone, { size: 16 });
    case "code-search":
      return Icons.search(h, 16);
    case "reasoning":
      return ThreadIcons.brain(h, 16);
    case "tone-tool":
      return LucideIcon(h, Zap, { size: 16 });
    case "other":
      return ThreadIcons.wrench(h, 16);
    default:
      return LucideIcon(h, Hammer, { size: 16 });
  }
}

function statusSuffix(h: H, m: M, entry: WorkEntry) {
  if (isThreadActiveStatus(entry.status)) {
    return h.span.class("shrink-0 text-[11px] text-muted-foreground").children(m(msg("Running…")));
  }
  if (entry.failed) {
    return h.span
      .attr("aria-label", m(msg("Tool call failed")))
      .class("shrink-0 text-error")
      .children(ThreadIcons.alert(h, 11));
  }
  if (entry.status === "cancelled" || entry.status === "interrupted") {
    return h.span
      .class("shrink-0 text-[11px] text-muted-foreground")
      .children(m(msg({ context: "tool call status" })`Stopped`));
  }
  return null;
}

// apps/web WorkLogButton / WorkLogLine.
// Entries sit in a grouped list (py-0); a group's own header keeps py-0.5.
const WORK_ROW =
  "group/timeline-row relative w-full min-w-0 rounded-md px-0.5 py-0 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";
const WORK_GROUP_HEADER = WORK_ROW.replace("py-0", "py-0.5");
const WORK_LINE = "flex min-h-6 min-w-0 select-none items-center gap-1.5 text-sm leading-relaxed";
const workIcon = (h: H, icon: ReturnType<typeof entryIcon>) =>
  h.span.class("flex size-6 shrink-0 items-center justify-center text-icon-muted").children(icon);

function entryHasDetail(entry: WorkEntry) {
  return (
    entry.fetch !== null ||
    entry.qa.length > 0 ||
    entry.links.length > 0 ||
    entry.output.trim().length > 0 ||
    entry.detail.trim().length > 0 ||
    entry.diffStr.length > 0 ||
    entry.newStr.length > 0 ||
    entry.steps.length > 0
  );
}

const DETAIL_PRE =
  "max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-code p-2.5 font-mono text-[11px] leading-relaxed text-muted-foreground";

function renderEntryDetail(h: H, m: M, entry: WorkEntry, props: TimelineRowProps, model: Model) {
  const theme = props.theme;
  if (entry.qa.length > 0) {
    return h.div.class("space-y-2 pt-1").children(
      entry.qa.map((pair, index) =>
        h.div
          .key(String(index))
          .class("space-y-1")
          .children(
            pair.question &&
              h.p
                .class("whitespace-pre-wrap text-sm text-muted-foreground")
                .children(pair.question),
            pair.answer &&
              h.p
                .class("ms-3 whitespace-pre-wrap text-sm text-muted-foreground")
                .children(pair.answer),
          ),
      ),
    );
  }
  if (entry.itemType === "web_search") {
    return h.div.class("space-y-1.5 py-1 text-xs").children(
      entry.output &&
        h.div.class("whitespace-pre-wrap font-mono text-foreground/85").children(entry.output),
      entry.links.length > 0 &&
        h.ul.class("space-y-1.5").children(
          entry.links.map((link, index) => {
            const href = /^https?:\/\//i.test(link.url) ? link.url : null;
            return h.li.key(String(index)).children(
              href
                ? h.a
                    .attr("href", href)
                    .attr("target", "_blank")
                    .attr("rel", "noreferrer")
                    .class(
                      "inline-flex items-center gap-1 font-medium text-foreground hover:underline",
                    )
                    .children(link.title || href)
                : h.p
                    .class("font-medium text-foreground")
                    .children(link.title || m(msg("Search result"))),
              link.snippet && h.p.class("text-muted-foreground").children(link.snippet),
            );
          }),
        ),
    );
  }
  if (entry.fetch !== null) {
    const fetched = model.details[entry.id];
    const shown = fetched?.state === "loaded" ? fetched.output : entry.output;
    return h.div
      .class("flex flex-col gap-1 text-xs")
      .children(
        entry.command && h.pre.class(DETAIL_PRE).children(`$ ${entry.command}`),
        shown
          ? h.pre.class(DETAIL_PRE).children(shown)
          : fetched === undefined || fetched.state === "loading"
            ? h.div.class("italic text-muted-foreground").children(m(msg("Loading output…")))
            : fetched.state === "failed"
              ? h.div
                  .class("text-destructive")
                  .children(m(msg`Couldn't load output: ${{ error: fetched.error }}`))
              : fetched.state === "gone"
                ? h.div.class("text-destructive").children(m(msg("Output is no longer available.")))
                : h.div.class("italic text-muted-foreground").children(m(msg("No output."))),
      );
  }
  if (entry.itemType === "file_change") {
    return h.div
      .class("max-h-80 overflow-auto rounded-lg border border-border bg-background")
      .onMount(
        MountPierreDiff({
          fileName: entry.fileName,
          diffStr: entry.diffStr,
          oldStr: entry.oldStr,
          newStr: entry.newStr,
          theme,
          diffStyle: "unified",
        }),
      );
  }
  if (entry.steps.length > 0) {
    return h.ul.class("flex flex-col gap-1 py-1 pl-1 text-xs").children(
      entry.steps.map((step, index) =>
        h.li
          .key(String(index))
          .class(
            "flex items-center gap-2",
            step.status === "completed" ? "text-muted-foreground line-through" : "text-foreground",
          )
          .children(
            h.span
              .class(
                "inline-flex size-3.5 items-center justify-center",
                step.status === "completed"
                  ? "text-success"
                  : step.status === "running"
                    ? "text-warning"
                    : "text-muted-foreground",
              )
              .children(
                step.status === "completed"
                  ? Icons.check(h, 11)
                  : h.span.class("size-1.5 rounded-full bg-current"),
              ),
            h.span.children(step.text),
          ),
      ),
    );
  }
  if (entry.itemType === "reasoning") {
    return markdown(h, entry.output, props, { className: "text-[13px] text-muted-foreground" });
  }
  const text = [entry.command ? `$ ${entry.command}` : "", entry.output || entry.detail]
    .filter((part) => part.length > 0)
    .join("\n\n");
  return h.pre.class(DETAIL_PRE).children(text || m(msg("No output.")));
}

function renderEntry(h: H, m: M, entry: WorkEntry, props: TimelineRowProps, model: Model) {
  const hasDetail = entryHasDetail(entry);
  const state = toggle(model, `entry:${entry.id}`, false);
  const open = state.open;
  const name = workEntryLabel(entry, m);
  const label = h.span
    .class(
      "min-w-0 flex-1 truncate text-left",
      entry.failed ? "text-error" : "text-secondary-label",
    )
    .attr("title", name)
    .children(name);
  const additions =
    entry.itemType === "file_change" &&
    (entry.additions > 0 || entry.deletions > 0) &&
    h.span
      .class("flex shrink-0 items-center gap-1 font-mono text-[11px]")
      .children(
        h.span.class("text-success").children(`+${entry.additions}`),
        h.span.class("text-error").children(`-${entry.deletions}`),
      );
  // apps/web: an answered question reads "question  answer", the answer in full colour.
  const answer =
    entry.answer.length > 0 &&
    h.span.class("min-w-0 truncate text-foreground").children(entry.answer);
  const content = [
    workIcon(h, entryIcon(h, entry)),
    answer ? label.class("flex-none max-w-[60%]") : label,
    answer,
    additions,
    statusSuffix(h, m, entry),
    // apps/web TimelineWorkEntryRow: an expandable row ends in a chevron that turns when open.
    hasDetail &&
      h.span
        .attr("aria-hidden", "true")
        .class("flex size-4 shrink-0 items-center justify-center")
        .children(
          LucideIcon(h, ChevronRight, { size: 12 }).attr(
            "class",
            `size-3 shrink-0 text-icon-muted opacity-70 transition-transform duration-200${open ? " rotate-90" : ""}`,
          ),
        ),
  ];
  return h.div
    .key(entry.id)
    .class("flex flex-col")
    .children(
      hasDetail
        ? PlainButton(h, { onPress: state.onPress })
            .attr("aria-expanded", open ? "true" : "false")
            .class(WORK_ROW, "cursor-pointer")
            .children(h.span.class(WORK_LINE).children(...content))
        : h.div.class(WORK_ROW).children(h.span.class(WORK_LINE).children(...content)),
      hasDetail &&
        open &&
        h.div.class("pb-1 pl-6").children(renderEntryDetail(h, m, entry, props, model)),
    );
}

function renderWorkGroup(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "WorkGroup" }>,
  props: TimelineRowProps,
  model: Model,
) {
  if (row.entries.length === 1) {
    return h.div
      .attr("data-timeline-row", "work")
      .children(renderEntry(h, m, row.entries[0]!, props, model));
  }
  const state = toggle(model, "group", row.live);
  const open = state.open;
  return h.section
    .attr("aria-label", m(msg("Activity")))
    .attr("data-timeline-row", "work")
    .class("flex flex-col")
    .children(
      // apps/web WorkGroupHeader: a failure shows only in the accessible name.
      PlainButton(h, { onPress: state.onPress })
        .attr("aria-expanded", open ? "true" : "false")
        .attr(
          "aria-label",
          row.hasFailure
            ? m(msg`${{ label: workGroupSummary(row, m) }}, tool call failed`)
            : workGroupSummary(row, m),
        )
        .class(WORK_GROUP_HEADER, "cursor-pointer")
        .children(
          h.span
            .class(WORK_LINE)
            .children(
              workIcon(h, groupIcon(h, row.kind)),
              h.span
                .class("min-w-0 flex-1 truncate text-secondary-label")
                .children(workGroupSummary(row, m)),
            ),
        ),
      open &&
        h.div
          .attr("role", "region")
          .attr("aria-label", m(msg("Tool calls")))
          .class(
            "scrollbar-gutter-stable ml-2.5 flex max-h-[min(24rem,60vh)] flex-col overflow-y-auto border-l border-border pl-2",
          )
          .children(row.entries.map((entry) => renderEntry(h, m, entry, props, model))),
    );
}

function renderPlan(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "ProposedPlan" }>,
  props: TimelineRowProps,
  model: Model,
) {
  const title = proposedPlanTitle(row.markdown) ?? "Plan";
  const body = stripDisplayedPlanMarkdown(row.markdown);
  const canCollapse = !row.streaming && body.split("\n").length > LONG_PLAN_LINES;
  const state =
    props.citedPlanOpen === undefined
      ? toggle(model, "plan", false)
      : {
          open: props.citedPlanOpen,
          onPress: TimelineRowMessage.ToggledCitedPlan({ open: !props.citedPlanOpen }),
        };
  const collapsed = canCollapse && !state.open && !matches(props, row.markdown);
  const actionable =
    !props.readOnly && !row.streaming && (row.status === "active" || row.status === "proposed");
  return Card.Root(h, { radius: "large" })
    .attr("data-timeline-row", "plan")
    .attr("data-timeline-row-id", row.id)
    .class("p-4 sm:p-5")
    .children(
      h.div.class("flex flex-wrap items-center justify-between gap-3").children(
        h.div
          .class("flex min-w-0 items-center gap-2")
          .children(
            Badge(h, { variant: "secondary" }).children(m(msg({ context: "badge, noun" })`Plan`)),
            Card.Title(h, { weight: "medium" })
              .attr("data-thread-find-text", "true")
              .class("truncate")
              .children(title),
            row.streaming &&
              h.span.class("text-[11px] text-muted-foreground").children(m(msg("Drafting…"))),
          ),
        !row.streaming &&
          h.div
            .attr("role", "group")
            .attr("aria-label", m(msg("Plan actions")))
            .class("flex items-center gap-1")
            .children(
              copyButton(
                h,
                m,
                model,
                row.id,
                `${row.markdown.trimEnd()}\n`,
                m(msg("Copy to clipboard")),
              ),
              Button(h, {
                variant: "ghost-muted",
                size: "micro",
                onPress: TimelineRowMessage.PressedDownloadPlan({ markdown: row.markdown }),
              })
                .attr("aria-label", m(msg("Download as markdown")))
                .attr("title", m(msg("Download as markdown")))
                .children(Icons.download(h, 11)),
              !props.readOnly &&
                props.guestShareId === null &&
                SavePlanToWorkspace(h, {
                  key: "save-plan",
                  props: { markdown: row.markdown, threadId: props.threadId, cwd: props.cwd },
                }),
            ),
      ),
      h.div.class("relative mt-4", collapsed ? "max-h-104 overflow-hidden" : "").children(
        // Only an expanded plan can be cited, as apps/web's.
        collapsed
          ? markdown(h, body, props, { findText: true })
          : citationSource(h, row.id, markdown(h, body, props, { findText: true })),
        collapsed &&
          h.div.class(
            "pointer-events-none absolute inset-x-0 bottom-0 h-24 bg-gradient-to-t from-card to-transparent",
          ),
      ),
      (canCollapse || actionable) &&
        h.div.class("mt-4 flex items-center justify-center gap-2").children(
          canCollapse &&
            Button(h, { variant: "outline", size: "compact", onPress: state.onPress }).children(
              state.open ? m(msg("Collapse plan")) : m(msg("Expand plan")),
            ),
          actionable &&
            Button(h, {
              variant: "default",
              size: "compact",
              disabled: props.busy,
              onPress: TimelineRowMessage.PressedImplementPlan({ markdown: row.markdown }),
            }).children(m(msg("Implement plan"))),
        ),
    );
}

// As apps/web TimelinePendingApprovalRow APPROVAL_PRESENTATION.
const APPROVAL_LABELS: Record<string, { readonly label: string; readonly detail: Marked }> = {
  command: {
    label: msg("Command approval"),
    detail: msg({ context: "noun, shell command awaiting approval" })`Command`,
  },
  "file-change": { label: msg("File change approval"), detail: msg("File change") },
  file_change: { label: msg("File change approval"), detail: msg("File change") },
  "file-read": { label: msg("File read approval"), detail: msg("File to read") },
  permission: { label: msg("App permission approval"), detail: msg("Permission request") },
  "mcp-elicitation": { label: msg("App access approval"), detail: msg("App access request") },
};

function renderApproval(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "ApprovalRequest" }>,
  props: TimelineRowProps,
) {
  const presentation = APPROVAL_LABELS[row.requestKind];
  const pending = row.status === "pending";
  const canAnswer = pending && !props.readOnly;
  const decide = (decision: typeof ApprovalDecision.Type) =>
    TimelineRowMessage.PressedApproval({ requestId: row.requestId, decision });
  return Alert(h, { variant: pending ? "warning" : "default", size: "card" })
    .attr("data-timeline-row", "approval")
    .attr("aria-label", m(presentation?.label ?? msg("Approval requested")))
    .children(
      AlertTitle(h)
        .class("mb-1.5 flex items-center justify-between")
        .children(
          h.span.children(m(presentation?.label ?? msg("Approval requested"))),
          Badge(h, { variant: pending ? "warning" : "secondary", size: "sm" })
            .class("uppercase")
            .children(row.status),
        ),
      presentation && AlertDescription(h).class("text-[11px]").children(m(presentation.detail)),
      row.prompt.length > 0 &&
        h.pre
          .class(
            "my-2 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-background p-2.5 font-mono text-[11px] text-foreground",
          )
          .children(row.prompt),
      row.reason.length > 0 && h.p.class("mb-2 text-muted-foreground").children(row.reason),
      canAnswer &&
        h.div.class("mt-3 flex flex-wrap gap-2").children(
          Button(h, { variant: "default", size: "compact", onPress: decide("accept") }).children(
            m(msg({ context: "verb, response to an approval request" })`Approve`),
          ),
          Button(h, {
            variant: "outline",
            size: "compact",
            onPress: decide("acceptForSession"),
          }).children(m(msg("Always allow this session"))),
          Button(h, {
            variant: "destructive-outline",
            size: "compact",
            onPress: decide("decline"),
          }).children(m(msg({ context: "verb, response to an approval request" })`Decline`)),
        ),
    );
}

function renderSubagent(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "Subagent" }>,
  props: TimelineRowProps,
  model: Model,
) {
  const state = toggle(model, "subagent", false);
  const open = state.open;
  const active = isThreadActiveStatus(row.status) || row.status === "pending";
  return Card.Root(h)
    .attr("data-timeline-row", "subagent")
    .class("text-xs")
    .children(
      h.div.class("flex items-center gap-2 px-3 py-2").children(
        h.span.class("text-muted-foreground").children(ThreadIcons.bot(h, 13)),
        PlainButton(h, { onPress: state.onPress })
          .attr("aria-expanded", open ? "true" : "false")
          .class("min-w-0 flex-1 truncate text-left text-[13px] text-foreground")
          .children(m(row.title)),
        Badge(h, {
          variant: row.status === "failed" ? "error" : active ? "info" : "secondary",
          size: "sm",
        })
          .class("font-mono")
          .children(active ? m(msg({ context: "subagent status" })`Running`) : row.status),
        row.childThreadId !== null &&
          !props.readOnly &&
          Button(h, {
            variant: "ghost-muted",
            size: "icon-micro",
            onPress: TimelineRowMessage.PressedOpenThread({ threadId: row.childThreadId }),
          })
            .attr("aria-label", m(msg("Open subagent thread")))
            .attr("title", m(msg("Open subagent thread")))
            .children(ThreadIcons.externalLink(h, 11)),
      ),
      open &&
        h.div
          .class("flex flex-col gap-2 border-t border-border px-3 py-2")
          .children(
            h.div
              .class("text-[11px] uppercase tracking-wide text-muted-foreground")
              .children(row.driver),
            h.pre
              .class(
                "max-h-40 overflow-auto whitespace-pre-wrap font-mono text-[11px] text-muted-foreground",
              )
              .children(row.prompt),
            row.result.length > 0 && markdown(h, row.result, props, { className: "text-[13px]" }),
          ),
    );
}

function renderNotice(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "Notice" }>,
  props: TimelineRowProps,
) {
  // apps/web SimpleWorkEntryRow for a system notice, with McpSignInAction when it asks for one.
  if (row.inline && row.tone !== "info") {
    return h.div
      .attr("data-timeline-row", "notice")
      .class(WORK_ROW)
      .children(
        h.span
          .class(WORK_LINE)
          .children(
            h.span
              .class("flex size-6 shrink-0 items-center justify-center text-warning")
              .children(LucideIcon(h, CircleAlert, { size: 14 })),
            h.span
              .class("min-w-0 flex-1 truncate text-warning")
              .attr("title", m(row.message))
              .children(m(row.message)),
            row.mcpSignIn !== null &&
              !props.readOnly &&
              McpSignIn(h, { key: `mcp-sign-in:${row.id}`, props: row.mcpSignIn }),
          ),
      );
  }
  if (row.tone === "info" && row.detail.length === 0) {
    return h.div
      .attr("data-timeline-row", "notice")
      .class("text-center text-[11px] text-muted-foreground")
      .children(m(row.message));
  }
  return Alert(h, { variant: row.tone === "info" ? "default" : row.tone })
    .attr("data-timeline-row", "notice")
    .class("flex gap-2")
    .children(
      h.span.class("mt-0.5").children(ThreadIcons.alert(h, 12)),
      h.div
        .class("flex min-w-0 flex-col gap-0.5")
        .children(
          AlertTitle(h).children(m(row.message)),
          row.detail.length > 0 &&
            AlertDescription(h).class("whitespace-pre-wrap break-words").children(row.detail),
          row.retryRunId !== undefined &&
            !props.readOnly &&
            h.div.class("pt-1").children(retryButton(h, m, row.retryRunId, true)),
        ),
    );
}

/** apps/web's Retry for a worktree preparation that failed or was stopped. */
function retryButton(h: H, m: M, runId: RunId, withIcon: boolean) {
  return Button(h, {
    size: "xs",
    variant: "outline",
    onPress: TimelineRowMessage.PressedRetryWorkspacePreparation({ runId }),
  }).children(withIcon && LucideIcon(h, RotateCcw), m(msg("Retry")));
}

function notificationIcon(h: H, icon: Extract<ThreadRow, { _tag: "Notification" }>["icon"]) {
  switch (icon) {
    case "eye":
      return ThreadIcons.eye(h, 16);
    case "bot":
      return ThreadIcons.bot(h, 16);
    case "terminal":
      return Icons.terminal(h, 16);
    case "alert":
      return ThreadIcons.alert(h, 16);
    case "t3":
      return Icons.wordmark(h, 10);
    default:
      return LucideIcon(h, Zap, { size: 16 });
  }
}

// apps/web SimpleWorkEntryRow for a notification; one from a child thread opens it.
function renderNotification(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "Notification" }>,
  props: TimelineRowProps,
) {
  const time = formatTime(row.createdAt, props.timestampFormat, m);
  const line = h.span
    .class(WORK_LINE)
    .children(
      h.span
        .class("flex size-6 shrink-0 items-center justify-center text-muted-foreground")
        .children(
          h.span
            .class("flex size-4 items-center justify-center opacity-70")
            .children(notificationIcon(h, row.icon)),
        ),
      h.span
        .attr("data-thread-find-text", "true")
        .class("min-w-0 flex-1 truncate text-left text-foreground/80")
        .children(row.summary),
      time &&
        h.span
          .class(
            "pointer-events-none absolute end-0 me-1 shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground opacity-0 group-hover/timeline-row:pointer-events-auto group-hover/timeline-row:static group-hover/timeline-row:opacity-100",
          )
          .children(time),
    );
  const open = row.childThreadId !== null && !props.readOnly;
  return h.div
    .attr("data-timeline-row", "notification")
    .attr("data-timeline-row-id", row.id)
    .children(
      open
        ? PlainButton(h, {
            onPress: TimelineRowMessage.PressedOpenThread({ threadId: row.childThreadId! }),
          })
            .class(WORK_GROUP_HEADER, "cursor-pointer hover:bg-accent/40")
            .children(line)
        : h.div.class(WORK_GROUP_HEADER).children(line),
    );
}

function compactedLabel(
  m: M,
  title: string,
  tokens: { readonly before: string; readonly after: string },
) {
  return title
    ? m(
        msg`${{ title: m(title) }} ${{ before: tokens.before }} → ${{ after: tokens.after }} tokens`,
      )
    : m(msg`Context compacted ${{ before: tokens.before }} → ${{ after: tokens.after }} tokens`);
}

/** apps/web draws the "→" of a token count as an arrow icon. */
function withArrow(h: H, text: string) {
  const [before, ...after] = text.split("→");
  return after.length === 0
    ? text
    : [before!.trimEnd(), LucideIcon(h, ArrowRight, { size: 12 }), after.join("→").trimStart()];
}

// apps/web ContextCompactionTimelineRow.
function renderCompaction(h: H, m: M, row: Extract<ThreadRow, { _tag: "Compaction" }>) {
  const failed = row.failure !== null;
  const tokens =
    row.before !== null && row.after !== null ? { before: row.before, after: row.after } : null;
  const label = row.title ? m(row.title) : m(row.label);
  const rule = () => h.span.class("h-px flex-1", failed ? "bg-destructive/30" : "bg-border/70");
  return h.div
    .attr("data-timeline-row", "compaction")
    .attr("role", "separator")
    .attr("aria-label", failed ? `${label}: ${row.failure}` : label)
    .class(
      "flex w-full items-center gap-3 py-1 text-xs",
      failed ? "text-destructive" : "text-muted-foreground",
    )
    .children(
      rule(),
      h.span
        .class("flex min-w-0 items-center gap-1.5")
        .children(
          LucideIcon(h, failed ? CircleAlert : Minimize2, { size: 12 }),
          tokens === null ? label : withArrow(h, compactedLabel(m, row.title, tokens)),
          failed && h.span.class("min-w-0 truncate opacity-80").children(`· ${row.failure}`),
        ),
      rule(),
    );
}

// apps/web TimelineSystemDivider.
function renderDivider(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "Divider" }>,
  props: TimelineRowProps,
) {
  const content = [
    h.span
      .class(
        "inline-flex shrink-0 items-baseline gap-1.5 whitespace-nowrap align-baseline font-medium",
      )
      .children(
        h.span
          .class("flex size-3 shrink-0 self-center")
          .children(
            LucideIcon(
              h,
              row.icon === "stop"
                ? CircleStop
                : row.icon === "sideChat"
                  ? MessagesSquare
                  : row.icon === "bot"
                    ? Bot
                    : GitFork,
              { size: 12 },
            ),
          ),
        m(row.label),
      ),
    row.detail.length > 0 &&
      h.span
        .class("ml-1.5 min-w-0 whitespace-pre-wrap opacity-70 wrap-anywhere")
        .children(`·\u00a0${row.detail}`),
  ];
  const rule = () => h.span.attr("aria-hidden", "true").class("h-px flex-1 bg-border/70");
  return h.div
    .attr("data-timeline-row", "divider")
    .class("flex min-w-0 items-center gap-2 py-2 text-2xs text-muted-foreground")
    .children(
      rule(),
      row.threadId !== null && !props.readOnly
        ? PlainButton(h, {
            onPress: TimelineRowMessage.PressedOpenThread({ threadId: row.threadId }),
          })
            .attr("aria-label", m(row.actionLabel))
            .class(
              "flex min-w-0 cursor-pointer items-center gap-1.5 rounded-full border border-border/70 bg-background px-2.5 py-1 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
            )
            .children(...content)
        : h.span.class("min-w-0 rounded-full px-2 py-1 text-center").children(...content),
      rule(),
    );
}

function renderDividerRow(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "Divider" }>,
  props: TimelineRowProps,
) {
  if (row.retryRunId === undefined || props.readOnly) return renderDivider(h, m, row, props);
  return h.div.children(
    renderDivider(h, m, row, props),
    h.div.class("flex justify-center pb-2").children(retryButton(h, m, row.retryRunId, false)),
  );
}

/** apps/web BackgroundWorktreeSetupChip: setup still running after the agent started. */
function backgroundSetupChip(
  h: H,
  m: M,
  snapshot: WorktreeSetupSnapshot,
  props: TimelineRowProps,
  model: Model,
) {
  const state = toggle(model, "background-setup", false);
  const scriptName = snapshot.setupScript?.name ?? m(msg("Setup script"));
  return Popover.Root(h, {
    key: "background-setup",
    props: { open: state.open, side: "bottom", align: "end" },
    onEmit: Popover.events(h, {
      onOpen: () => (state.open ? undefined : state.onPress),
      onClose: () => (state.open ? state.onPress : undefined),
    }),
    view: (popover) =>
      h.span.class("ml-auto flex min-w-0 shrink-0").children(
        Button(h, {
          size: "micro",
          variant: "ghost-muted",
          element: popover.trigger({ element: h.button }),
        })
          .attr(
            "aria-label",
            m(msg`Background setup is still running: ${{ scriptName }}. Show setup progress.`),
          )
          .class("min-w-0")
          .children(
            Spinner(h, { size: 12, resolve: m }),
            h.span.class("truncate").children(m(msg("Background setup"))),
          ),
        Popover.Content(h, popover, {
          popupClass: "w-[min(28rem,var(--available-width))] px-2 py-2",
          padding: "none",
          children: [
            WorktreeSetupCard(h, {
              key: "background-setup-card",
              props: { threadId: props.threadId, snapshot, embedded: true },
              onEmit: (event) =>
                TimelineRowMessage.RequestedOpenSetupTerminal({ terminalId: event.terminalId }),
            }),
          ],
        }),
      ),
  });
}

// apps/web ThreadStatusLine.
function renderStatus(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "Status" }>,
  props: TimelineRowProps,
) {
  const now = Date.now();
  const snoozed = row.snoozedUntil !== null && Date.parse(row.snoozedUntil) > now;
  if (!snoozed && row.settledAt === null) return null;
  const label = snoozed
    ? m(
        msg`Snoozed, ${{ remaining: snoozeWakeLabel(row.snoozedUntil!, { now: new Date(now).toISOString() }, m) }} left`,
      )
    : row.settledAt
      ? m(msg`Settled ${{ time: formatRelativeTimeLabel(row.settledAt, now, m) }}`)
      : m(msg({ context: "thread status" })`Settled`);
  return h.div
    .attr("data-chat-thread-status-line", "true")
    .class(
      "flex w-full min-w-0 items-center gap-1.5 px-1 pb-2 text-xs text-muted-foreground [&_svg]:size-3.5 [&_svg]:shrink-0",
    )
    .children(
      LucideIcon(h, snoozed ? AlarmClock : CircleCheck, { size: 14 }),
      h.span.class("min-w-0 truncate").children(label),
      !props.readOnly && h.span.attr("aria-hidden", "true").children("·"),
      !props.readOnly &&
        InlineButton(h, {
          disabled: props.busy,
          onPress: TimelineRowMessage.PressedStatusAction({
            action: snoozed ? "unsnooze" : "unsettle",
          }),
        }).children(snoozed ? m(msg("Wake now")) : m(msg("Un-settle"))),
    );
}

/** A request only the owner can answer shows, read only, as waiting. */
function readOnlyRequest<R extends { readonly pending: boolean; readonly statusLabel: string }>(
  row: R,
  props: TimelineRowProps,
): R {
  return props.readOnly && row.pending
    ? { ...row, pending: false, statusLabel: msg("Waiting for the owner") }
    : row;
}

function renderRow(h: H, m: M, props: TimelineRowProps, model: Model, locale: string | undefined) {
  const row = props.row;
  switch (row._tag) {
    case "UserMessage":
      return renderUserMessage(h, m, row, props, model);
    case "AssistantMessage":
      return renderAssistantMessage(h, m, row, props, model);
    case "SentMessage":
      return (
        h.div
          .attr("data-timeline-row", "assistant")
          .attr("data-timeline-row-id", row.id)
          .class("min-w-0 px-1 py-0.5")
          // Sent messages have no message id; citations name their turn item instead.
          .children(citationSource(h, row.id, markdown(h, row.text, props, { findText: true })))
      );
    case "WorkGroup":
      return renderWorkGroup(h, m, row, props, model);
    case "ProposedPlan":
      return renderPlan(h, m, row, props, model);
    case "ApprovalRequest":
      return renderApproval(h, m, row, props);
    case "UserInputRequest":
      return QuestionCard(h, {
        // A read-only viewer sees the questions with their options shut.
        props: {
          requestId: row.requestId,
          questions: row.questions,
          status: props.readOnly && row.status === "pending" ? "waiting" : row.status,
        },
        onEmit: (event) =>
          event._tag === "SubmittedAnswers"
            ? TimelineRowMessage.SubmittedQuestion({
                requestId: event.requestId,
                answers: event.answers,
              })
            : TimelineRowMessage.DismissedQuestion({ requestId: event.requestId }),
      });
    case "Subagent":
      return renderSubagent(h, m, row, props, model);
    case "Notice":
      return renderNotice(h, m, row, props);
    case "Notification":
      return renderNotification(h, m, row, props);
    case "Compaction":
      return renderCompaction(h, m, row);
    case "Divider":
      return renderDividerRow(h, m, row, props);
    case "HtmlRender":
      return h.div
        .attr("data-timeline-row", "html-render")
        .class("min-w-0 overflow-hidden rounded-xl border border-border px-1")
        .onMount(
          MountHtmlRender({
            locale: locale ?? "",
            src:
              props.guestShareId === null
                ? ""
                : `${GUEST_RENDER_ROUTE}?${GUEST_SHARE_PARAM}=${encodeURIComponent(props.guestShareId)}&item=${encodeURIComponent(row.id)}`,
            attachmentId: row.attachmentId,
            title: row.title,
            height: row.height,
            theme: props.theme,
          }),
        )
        .attr("aria-label", row.title);
    case "McpApp":
      if (props.readOnly) {
        return Card.Root(h, { tone: "muted" })
          .attr("data-timeline-row", "mcp-app")
          .class("px-3 py-2 text-xs")
          .children(m(msg`The ${{ server: row.server }} app opens in T3 Code.`));
      }
      return h.div
        .attr("data-timeline-row", "mcp-app")
        .class("min-w-0 overflow-hidden rounded-xl border border-border")
        .onMount(
          MountMcpApp({
            threadId: row.threadId,
            conversationThreadId: props.threadId,
            itemId: row.itemId,
            revision: row.revision,
            appJson: row.appJson,
            locale: locale ?? "",
            theme: props.theme,
            onScreen: props.onScreen !== false,
          }),
        )
        .attr("aria-label", `${row.server} app`);
    case "SecretRequest":
      return SecretRequestCard(h, { props: readOnlyRequest(row, props) });
    case "FeedbackRequest":
      return FeedbackRequestCard(h, { props: readOnlyRequest(row, props) });
    case "LinkRequest":
      return LinkRequestCard(h, { props: readOnlyRequest(row, props) });
    case "Working":
      return h.div
        .attr("data-timeline-row", "working")
        .attr("aria-live", "polite")
        .class("flex h-6 items-center gap-2 px-1 text-sm text-muted-foreground")
        .children(
          row.preparing === true
            ? h.span.class("shrink-0 whitespace-nowrap").children(m(msg("Setting up worktree…")))
            : WorkingTimer(h, { props: { startedAt: row.startedAt } }),
          row.backgroundSetup !== undefined &&
            !props.readOnly &&
            backgroundSetupChip(h, m, row.backgroundSetup, props, model),
        );
    case "WorktreeSetup":
      return h.div.attr("data-timeline-row", "worktree-setup").children(
        WorktreeSetupCard(h, {
          key: row.id,
          props: { threadId: props.threadId, snapshot: row.snapshot, embedded: row.embedded },
          onEmit: (event) =>
            props.readOnly
              ? undefined
              : TimelineRowMessage.RequestedOpenSetupTerminal({ terminalId: event.terminalId }),
        }),
      );
    case "Status":
      return renderStatus(h, m, row, props);
    case "TurnFold":
      return null;
  }
}

/**
 * One timeline row as its own component. A parent re-render skips a child whose props are
 * unchanged, and the projection keeps unchanged rows by identity, so a streamed token repaints
 * only the row it lands in. Its open sections, copy feedback and rewind prompt live here too.
 */
export const TimelineRow = Html.component({
  name: "TimelineRow",
  props: TimelineRowProps,
  model: TimelineRowModel,
  message: TimelineRowMessage,
  events: TimelineRowEvents,
  reads: { i18n: I18n },
  queries: {
    // apps/web useFetchedTurnItem: an opened entry's full item, read once per revision.
    details: {
      queryMany: GetEntryDetail,
      args: ({ props, model }) => {
        const environmentId = props.environmentId;
        return environmentId === undefined
          ? []
          : openedFetches(props.row, model.expanded).map((fetch) => ({ environmentId, ...fetch }));
      },
      restore: false,
    },
  },
})
  .make({
    init: () => ({ expanded: {}, copiedId: null, confirmingRewind: false }),
    update: {
      ToggledItem: ($, { disclosure, open }) =>
        $.evolve({ expanded: (map) => ({ ...map, [disclosure]: open }) }).emit(
          TimelineRowEvents.ToggledDisclosure(),
        ),
      EmittedMarkdown: ($, { event }) => {
        switch (event._tag) {
          case "RequestedOpenFile":
            return $.emit(TimelineRowEvents.RequestedOpenFile(event));
          case "RequestedOpenInEditor":
            return $.emit(TimelineRowEvents.RequestedOpenInEditor(event));
          case "RequestedRevealFile":
            return $.emit(TimelineRowEvents.RequestedRevealFile(event));
          case "RequestedRunInTerminal":
            return $.emit(TimelineRowEvents.RequestedRunInTerminal(event));
          case "RequestedFileDrag":
            return $.emit(TimelineRowEvents.RequestedFileDrag(event));
          case "RequestedOpenChangeRequest":
            return $.emit(TimelineRowEvents.RequestedOpenChangeRequest(event));
        }
      },
      PressedCopy: ($, { id, text }) => $.run(CopyText.make({ id, text })),
      CompletedCopy: ($, { id }) =>
        $.evolve({ copiedId: id }).run(WaitBeforeCopyReset.make({ id })),
      ElapsedCopyFeedback: ($, { id }) =>
        $.model.copiedId === id ? $.evolve({ copiedId: null }) : $,
      PressedRewind: ($) => $.evolve({ confirmingRewind: true }),
      CancelledRewind: ($) => $.evolve({ confirmingRewind: false }),
      ConfirmedRewind: ($, { restoreFiles }) => {
        const row = $.props.row;
        if (row._tag !== "UserMessage" || row.rewind === null) return $;
        return $.evolve({ confirmingRewind: false }).emit(
          TimelineRowEvents.RequestedRewind({
            checkpointId: row.rewind.checkpointId,
            scopeId: row.rewind.scopeId,
            restoreFiles,
            text: row.text,
          }),
        );
      },
      PressedFork: ($, { runId }) => $.emit(TimelineRowEvents.RequestedFork({ runId })),
      PressedReply: ($, { text }) =>
        $.emit(TimelineRowEvents.RequestedReply({ text: replyQuote(text) })),
      PressedImplementPlan: ($, { markdown }) =>
        $.emit(TimelineRowEvents.RequestedImplementPlan({ markdown })),
      PressedDownloadPlan: ($, { markdown }) => $.run(DownloadPlan.make({ markdown })),
      PressedApproval: ($, { requestId, decision }) =>
        $.emit(TimelineRowEvents.DecidedApproval({ requestId, decision })),
      SubmittedQuestion: ($, { requestId, answers }) =>
        $.emit(TimelineRowEvents.AnsweredQuestion({ requestId, answers })),
      DismissedQuestion: ($, { requestId }) =>
        $.emit(TimelineRowEvents.DismissedQuestion({ requestId })),
      PressedCitation: ($, { path }) => $.run(OpenCitationSource.make({ path })),
      PressedImage: ($, { attachmentId }) => {
        const images = $.props.row._tag === "UserMessage" ? $.props.row.images : [];
        const index = images.findIndex((image) => image.attachmentId === attachmentId);
        return index < 0
          ? $
          : $.run(ExpandImages.make({ images, index, guestShareId: $.props.guestShareId }));
      },
      PressedVideo: ($, { attachmentId, name }) =>
        $.run(
          ExpandImages.make({
            images: [{ attachmentId, name, sizeBytes: 0 }],
            index: 0,
            kind: "video",
            guestShareId: $.props.guestShareId,
          }),
        ),
      PressedAttachment: ($, { attachmentId, name, download }) =>
        $.run(
          OpenAttachment.make({
            attachmentId,
            name,
            download,
            guestShareId: $.props.guestShareId,
          }).pipe(
            Command.map((opened) =>
              TimelineRowMessage.SettledAttachment({ name, download, opened }),
            ),
          ),
        ),
      SettledAttachment: ($, { name, download, opened }) => {
        if (opened) return $;
        const m = messagesFor($.reads.i18n.locale);
        return $.send(
          Toast.Owner,
          Toast.add({
            id: `attachment:${name}`,
            variant: "error",
            title: download
              ? m(msg`Could not download ${{ name }}`)
              : m(msg("The attachment is unavailable.")),
            ...(download ? { description: m(msg("The attachment is unavailable.")) } : {}),
          }),
        );
      },
      ToggledCitedPlan: ($, { open }) => $.emit(TimelineRowEvents.RequestedCitedPlanOpen({ open })),
      PressedOpenThread: ($, { threadId }) =>
        $.emit(TimelineRowEvents.RequestedOpenThread({ threadId })),
      PressedStatusAction: ($, { action }) =>
        $.emit(TimelineRowEvents.RequestedStatusAction({ action })),
      PressedRetryWorkspacePreparation: ($, { runId }) =>
        $.emit(TimelineRowEvents.RequestedRetryWorkspacePreparation({ runId })),
      RequestedOpenSetupTerminal: ($, { terminalId }) =>
        $.emit(TimelineRowEvents.RequestedOpenSetupTerminal({ terminalId })),
    },
    view: (h, model) =>
      renderRow(
        h,
        messagesFor(h.reads.i18n.locale),
        h.props,
        { ...model, details: entryDetails(h.props, model.expanded, h.queries.details) },
        h.reads.i18n.locale,
      ) ?? h.div,
  })
  .pipe(Component.provide([GetEntryDetail.layer, ExpandImages.layer, OpenAttachment.layer]));

/** The work entries the reader opened whose output the wire left out. */
function openedFetches(row: ThreadRow, expanded: Readonly<Record<string, boolean>>) {
  if (row._tag !== "WorkGroup") return [];
  return row.entries.flatMap((entry) =>
    entry.fetch !== null && expanded[`entry:${entry.id}`] === true ? [entry.fetch] : [],
  );
}

function entryDetails(
  props: TimelineRowProps,
  expanded: Readonly<Record<string, boolean>>,
  results: Component.KeyedResults<typeof GetEntryDetail>,
): Readonly<Record<string, EntryDetail>> {
  const details: Record<string, EntryDetail> = {};
  if (props.row._tag !== "WorkGroup") return details;
  for (const entry of props.row.entries) {
    if (entry.fetch === null || expanded[`entry:${entry.id}`] !== true) continue;
    if (props.environmentId === undefined) {
      details[entry.id] = { state: "gone", output: "", error: "" };
      continue;
    }
    const found = results.get({ environmentId: props.environmentId, ...entry.fetch });
    if (Option.isNone(found)) continue;
    details[entry.id] = AsyncResult.match(found.value.result, {
      onInitial: () => ({ state: "loading", output: "", error: "" }),
      onFailure: ({ cause }) => ({
        state: "failed",
        output: "",
        error: Option.match(Cause.findErrorOption(cause), {
          onNone: () => "",
          onSome: ThreadApi.threadApiErrorText,
        }),
      }),
      onSuccess: ({ value }) =>
        value === null
          ? { state: "gone", output: "", error: "" }
          : { state: "loaded", output: turnItemOutputText(value) ?? "", error: "" },
    });
  }
  return details;
}
