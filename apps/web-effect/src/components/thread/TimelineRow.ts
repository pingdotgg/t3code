import { htmlRenderCitation } from "@t3tools/client-runtime/html-render-citation";
import { shouldPreserveAssistantLineBreaks } from "@t3tools/shared/assistantInsights";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { imageMimeType } from "@t3tools/shared/image";
import { textDirection, type TextDirection } from "@t3tools/shared/textDirection";
import { trimMessageText } from "@t3tools/shared/model";
import {
  mediaFileReference,
  mediaReferenceFileName,
} from "@t3tools/client-runtime/media-reference";
import { videoMimeType } from "@t3tools/shared/video";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { subagentStatusLabel } from "./subagentStatus.ts";
import { formatTokens } from "@t3tools/shared/usageFormat";
import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlFiles from "effect/ui/html/HtmlFiles";
import { GUEST_RENDER_ROUTE, GUEST_SHARE_PARAM } from "@t3tools/contracts/guestShare";
import {
  EnvironmentId,
  GuestShareId,
  RunId,
  CheckpointId,
  ThreadId,
  CheckpointScopeId,
  RuntimeRequestId,
  MessageId,
  TurnItemId,
  ScheduledTaskId,
} from "@t3tools/contracts/baseSchemas";
import { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2TurnItemStatus,
  type OrchestrationV2MessageMediaSizes,
} from "@t3tools/contracts/orchestrationV2";
import {
  type ToolActivityIcon,
  type ToolActivityNativeAppReference,
} from "@t3tools/contracts/providerRuntime";
import { type PreviewAnnotationContextRecord } from "@t3tools/contracts/composerContext";
import { type WorktreeSetupSnapshot } from "@t3tools/contracts/worktreeSetup";
import { toolActivityFaviconUrl } from "@t3tools/shared/favicon";
import {
  resolveSubagentMetadata,
  subagentCardDetail,
  subagentCardPreview,
} from "@t3tools/client-runtime/state/subagent-display";
import { waitingOnSubagentsLabel } from "@t3tools/client-runtime/state/subagentRuntime";
import { resolveViewedImageAsset } from "@t3tools/client-runtime/work-log/presentation";
import { turnItemOutputText } from "@t3tools/client-runtime/work-log/item-detail";
import { runStopReasonLabel } from "@t3tools/client-runtime/contract-labels";
import { TimestampFormat } from "@t3tools/contracts/settings";
import { encodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import {
  collectComposerContextReferences,
  formatComposerContextHref,
  isAttachmentOnlyBootstrapPrompt,
  markdownLinkExclusionRanges,
  replaceComposerContextReferences,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import {
  pastedSecretReferenceFiles,
  secretRequestPrivacyNote,
} from "@t3tools/client-runtime/secret-request";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { buildNewThreadLink, PROMPT_LINK_MAX_PROMPT_LENGTH } from "@t3tools/shared/promptLinks";
import {
  proposedPlanFileName,
  proposedPlanTitle,
  stripDisplayedPlanMarkdown,
} from "@t3tools/shared/proposedPlanText";
import {
  createAssistantTextSelector,
  splitsSurrogatePair,
} from "@t3tools/shared/assistantCitations";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";

import { msg, plural, part as gtPart, select } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import {
  AlarmClock,
  ArrowRight,
  Bot,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleStop,
  CircleX,
  Code2,
  Download,
  Eye,
  GitFork,
  GitMerge,
  GitPullRequest,
  Hammer,
  LayoutGrid,
  Link,
  Lock,
  Minus,
  Smartphone,
  CalendarClock,
  Check,
  Paintbrush,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Ellipsis,
  Eraser,
  ExternalLink,
  MessageCircle,
  MessagesSquare,
  Minimize2,
  MonitorUp,
  Redo2,
  RotateCcw,
  Shield,
  Terminal,
  TriangleAlert,
  X,
  Zap,
  ArrowRightLeft,
  Workflow,
} from "lucide";
import {
  approvalTextParts,
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PROJECT_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
  pushHooksApprovalRows,
} from "@t3tools/client-runtime/state/thread-requests";
import { snoozeRemainingLabel } from "@t3tools/client-runtime/state/thread-settled";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { localeOf, messagesFor } from "../../i18n/messages.ts";
import {
  formatChatTimestampTooltip,
  formatDayAwareTimestamp,
  formatUpcomingTimestamp,
} from "../../lib/time.ts";
import { middleTruncateName } from "../../lib/attachmentName.ts";
import { MountPierreDiff, RenderReviewDiff } from "../../lib/pierreDiff.ts";
import {
  isFileQuoteReviewComment,
  isUserAuthoredReviewComment,
} from "@t3tools/shared/reviewCommentFormat";
import {
  buildReviewCommentRenderablePatch,
  formatReviewCommentFence,
  isPullRequestSummaryContext,
  reviewCommentRangeText,
  reviewCommentSectionText,
} from "../panel/reviewCommentContext.ts";
import {
  pullRequestChipKind,
  pullRequestChipLabel,
} from "../pullRequest/pullRequestContextChip.ts";
import { ChatMarkdown, ChatMarkdownEvents } from "../../lib/wordsMarkdown.ts";
import { ArtifactTemplate, CODEX_DIRECTIVE_CANDIDATE } from "../../lib/markdown/codexDirectives.ts";
import { ObserveVisibleAnimation } from "../../lib/visibleAnimation.ts";
import { isThreadActiveStatus } from "../../model.ts";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  Dialog,
  InlineButton,
  inlineButtonClass,
  LinkButton,
  LucideIcon,
  type LucideIconNode,
  Menu,
  PlainButton,
  Popover,
  Spinner,
  Toast,
  Tooltip,
} from "../../ui/index.ts";
import { mergeClasses } from "../../ui/internal.ts";
import { FileTypeIcon } from "../panel/panelIcons.ts";
import { AttachmentTarget, LinkedThreadTarget } from "../panel/panelRequest.ts";
import {
  linkedThreadOpenOf,
  LiveLinkedThreadOpen,
  SideThreadIntent,
  SideThreadMenu,
  SideThreadMenuAnchor,
  sideThreadTrigger,
} from "./sideThreadOpen.ts";
import { ExpandImages, OpenAttachment } from "./attachmentCommands.ts";
import { BUBBLE_CHIP_INK, fileExtension, fileLabel, MEDIA_EDGE } from "./userMessageParts.ts";
import { formatBytes } from "../settings/DataFormat.ts";
import { Icons } from "../Icons.ts";
import { AttachmentImage } from "./AttachmentImage.ts";
import { previewAnnotationTargetText } from "../preview/previewAnnotation.ts";
import { McpAppEvent, MountMcpApp } from "./frames.ts";
import { HtmlRenderFrame } from "./HtmlRenderFrame.ts";
import type { HandoffEndpoints } from "@t3tools/client-runtime/handoff";
import { McpSignIn } from "./McpSignIn.ts";
import { FeedbackRequestCard, LinkRequestCard, SecretRequestCard } from "./RequestCards.ts";
import { HandoffRequestCard } from "./ThreadHandoff.ts";
import { ThreadIcons } from "./threadIcons.ts";
import {
  assistantShowsMeta,
  dividerModelText,
  type DividerModel,
  formatWorkspaceRelativePath,
  ThreadRow,
  type ContextChip,
  type FileRef,
  liveThoughtPreview,
  liveWorkEntryLabel,
  ResponseSubagent,
  type SubagentMember,
  type ThreadRead,
  fileReadView,
  type FileReadView,
  workEntryFileRead,
  workEntryLabel,
  workEntryReadOutput,
  workEntryThreadRead,
  workGroupSummary,
  type WorkEntry,
  type WorkIconName,
} from "../../domain/thread/timeline.ts";
import { FileReadResult } from "./FileReadResult.ts";
import { FileSearchResults } from "./FileSearchResults.ts";
import type { WorkflowMember, WorkflowOpening } from "../../domain/thread/workflowOpening.ts";
import { AgentElapsed } from "./AgentElapsed.ts";
import { ProviderIcon, providerLogoColor } from "../composer/providerIcons.ts";
import { LightboxGallery, ShowLightbox } from "../../ui/ImageLightbox.ts";
import { GetViewedImageUrl } from "../../queries/GetViewedImageUrl.ts";
import { GetNativeAppIconUrl } from "../../queries/GetNativeAppIconUrl.ts";
import { LiveThreadTitle } from "../../queries/LiveThreadTitle.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import {
  driverBrand,
  providersOf,
  type SubagentBrand,
  SubagentHoverCard,
  subagentBrand,
  subagentAvatar,
  subagentMark,
  subagentStatusText,
} from "./SubagentHoverCard.ts";
import {
  activeAgentsLabel,
  type AgentRequest,
  SubagentRowView,
  workDisclosureId,
} from "./timelineAgents.ts";
import { WorkingTimer } from "./WorkingTimer.ts";
import { collapsedPlanPreview, planExportMarkdown } from "./proposedPlan.ts";
import { WorktreeSetupCard } from "./WorktreeSetupCard.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import { CommandOutputNotice } from "./commandOutputNotice.ts";
import { copyWithContext } from "../../services/SidebarApi.ts";
import { GetEntryDetail } from "../../queries/GetEntryDetail.ts";
import { LiveScheduledTaskTitles } from "../../queries/LiveScheduledTaskTitles.ts";
import { LiveMcpServerIcons } from "../../queries/LiveMcpServerIcons.ts";
import { GetTaskFolderProjectIsWorktree } from "../../queries/GetTaskFolderProjectIsWorktree.ts";
import type { MarkdownContextChip } from "../../lib/markdown/contextChips.ts";
import { ReadAloudButton, ReadAloudRoot, readAloudId, readAloudJumpFailed } from "./ReadAloud.ts";
import {
  escapeAsterisksOutsideMath,
  MountThoughtPreview,
  thoughtPreviewDirection,
  thoughtPreviewSource,
} from "../../lib/markdown/thoughtPreview.ts";

// Opened only from a plan card's menu; it loads on first use.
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
  /** The pane cannot fork, as a subagent's: the row's fork button is left out. */
  noFork: Schema.optional(Schema.Boolean),
  /** The session may change the environment's settings, so an approval can be remembered. */
  canRememberApproval: Schema.optional(Schema.Boolean),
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
  /** A steer straight after another of the user's steers: only the first carries the marker. */
  continuesSteer: Schema.optional(Schema.Boolean),
  /** apps/web groupedWithNext/Previous: the user's own messages in a row share their corners. */
  groupedWithNext: Schema.optional(Schema.Boolean),
  groupedWithPrevious: Schema.optional(Schema.Boolean),
  /** The thread waits on an approval or an answer: an MCP app leaves full screen for it. */
  awaitingUser: Schema.optional(Schema.Boolean),
  /** The owner can show HTML and PDF files in the thread's integrated browser. */
  canOpenInBrowser: Schema.optional(Schema.Boolean),
  /** Drawn in a thread pop-out, which has no side panel to open a linked thread in. */
  inPopout: Schema.optional(Schema.Boolean),
  /** The owner shows this thread's Diff beside it, which a file link's menu can open. */
  opensDiff: Schema.optional(Schema.Boolean),
  /** A published page's selection offers Cite, and with "cite-and-ask" Ask in side chat too. */
  htmlRenderSelection: Schema.optional(Schema.Literals(["cite", "cite-and-ask"])),
  /** The thread's host runs Windows, where bare commands run in cmd or PowerShell. */
  windowsHost: Schema.optional(Schema.Boolean),
  /** Model display names by slug, which a model divider names its models by. */
  modelNames: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /** The provider instances a handoff divider names, by instance id. */
  providerInstances: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({ driver: Schema.String, displayName: Schema.String }),
    ),
  ),
  /** False when Read Aloud is off: skips per-reply ReadAloudButton/ReadAloudRoot mounts. */
  readAloudEnabled: Schema.optional(Schema.Boolean),
  /** A subagent row's agents its turn folds away, and its "Show N more" toggle. */
  subagentView: Schema.optional(SubagentRowView),
  /** A Working row over a turn that launched agents: whether the turn's work is folded. */
  workCollapsed: Schema.optional(Schema.Boolean),
});
type TimelineRowProps = typeof TimelineRowProps.Type;

/**
 * apps/web's buildAttachmentVideoAsset: a sent video's asset, which its media actions mint afresh.
 * The guest page has no environment to mint it from.
 */
const videoAssetOf = (
  props: Pick<TimelineRowProps, "environmentId" | "guestShareId" | "row">,
  attachmentId: string,
  name: string,
) => {
  if (props.environmentId === undefined || props.guestShareId !== null) return {};
  const file =
    props.row._tag === "UserMessage"
      ? props.row.attachments.find((entry) => entry.attachmentId === attachmentId)
      : undefined;
  const mimeType =
    file === undefined
      ? undefined
      : (videoMimeType({ name: file.name, mimeType: file.mimeType }) ?? file.mimeType);
  return {
    videoAsset: {
      environmentId: props.environmentId,
      resource: {
        _tag: "attachment" as const,
        attachmentId,
        fileName: name,
        ...(mimeType ? { mimeType } : {}),
      },
    },
  };
};

/** apps/web's timeline media: what the lightbox's Add to chat attaches to, for an owner who acts. */
const attachToOf = (props: Pick<TimelineRowProps, "threadId" | "readOnly" | "guestShareId">) =>
  !props.readOnly && props.guestShareId === null ? { attachTo: props.threadId } : {};

const ApprovalDecision = ProviderApprovalDecision;

/** The thread a subagent row opens: this environment's, or a remote task's (`remote`). */
const SubagentTarget = Schema.Struct({
  threadId: ThreadId,
  remote: Schema.NullOr(
    Schema.Struct({ environmentId: EnvironmentId, label: Schema.String, title: Schema.String }),
  ),
});
type SubagentTarget = typeof SubagentTarget.Type;

export const TimelineRowMessage = UiSchema.TaggedEnum({
  FailedReadAloud: { id: Schema.String, error: Schema.String },
  ToggledItem: { disclosure: Schema.String, open: Schema.Boolean },
  PressedAgentDisclosure: { groupId: Schema.String, stored: Schema.Boolean },
  ToggledCitedPlan: { open: Schema.Boolean },
  PressedCopy: {
    id: Schema.String,
    text: Schema.String,
    kind: Schema.Literals(["text", "plan"]),
    renderDirectives: Schema.optional(Schema.Boolean),
  },
  SucceededCopyText: { id: Schema.String },
  FailedCopyText: { kind: Schema.Literals(["text", "plan"]), message: Schema.String },
  ElapsedCopyFeedback: { id: Schema.String },
  PressedRewind: {},
  CancelledRewind: {},
  ConfirmedRewind: { restoreFiles: Schema.Boolean },
  PressedFork: { runId: RunId },
  PressedOpenToolDiff: { itemId: Schema.String, path: Schema.String },
  PressedReply: {},
  OpenedPlanMenu: {},
  DismissedPlanMenu: {},
  PickedPlanAction: { action: Schema.String },
  ClosedSavePlan: { lastPath: Schema.String },
  OpenedApprovalMenu: {},
  DismissedApprovalMenu: {},
  PressedApproval: { requestId: RuntimeRequestId, decision: ApprovalDecision },
  PressedOpenThread: { threadId: ThreadId },
  /**
   * apps/web's subagent rows: a subagent opens beside the thread or in its place, as `intent` and
   * the setting say; a remote task's opens on its machine, or read-only through this one's link.
   */
  PressedOpenSubagent: { target: SubagentTarget, intent: SideThreadIntent },
  RightClickedSubagent: { target: SubagentTarget, x: Schema.Number, y: Schema.Number },
  DismissedSubagentMenu: {},
  PressedImage: { attachmentId: Schema.String },
  PressedVideo: { attachmentId: Schema.String, name: Schema.String },
  PressedAttachment: { attachmentId: Schema.String, name: Schema.String, download: Schema.Boolean },
  SettledAttachment: { name: Schema.String, download: Schema.Boolean, opened: Schema.Boolean },
  PressedStatusAction: { action: Schema.Literals(["unsettle", "unsnooze"]) },
  EmittedMarkdown: { event: ChatMarkdownEvents },
  PressedRetryWorkspacePreparation: { runId: RunId },
  RequestedOpenSetupTerminal: { terminalId: Schema.String },
  EmittedMcpApp: { event: McpAppEvent },
  MeasuredMessageBody: { tall: Schema.Boolean },
  PressedOpenAutomation: { taskId: ScheduledTaskId },
  ClosedChipPopover: {},
  /** apps/web FileQuoteCard: the card under a message opens the quote's details. */
  PressedFileQuote: { contextId: Schema.String },
  ChangedAppFullscreen: { fullscreen: Schema.Boolean },
  SelectedHtmlRenderText: { text: Schema.String, action: Schema.Literals(["cite", "ask"]) },
  PressedViewedImage: LightboxGallery.fields,
  LoadedToolIcon: { src: Schema.String },
  FailedToolIcon: { src: Schema.String },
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
    /** The message rewound to, whose attachments go back in the draft. */
    messageId: Schema.String,
  },
  /** apps/web replyToResponse: the next message replies to this response. */
  RequestedReply: {
    citation: AssistantCitation,
    itemId: TurnItemId,
    subagents: Schema.Array(ResponseSubagent),
  },
  DecidedApproval: { requestId: RuntimeRequestId, decision: ApprovalDecision },
  /** With `intent`, the thread is a subagent the user asked to open beside or in place. */
  RequestedOpenThread: { threadId: ThreadId, intent: Schema.optional(SideThreadIntent) },
  /** A remote task's thread on an environment this client is connected to: open it there. */
  RequestedOpenRemoteThread: { environmentId: EnvironmentId, threadId: ThreadId },
  /** A remote task's thread, read-only through this environment's link. */
  RequestedOpenLinkedThread: { target: LinkedThreadTarget, intent: SideThreadIntent },
  /** A stopped worktree preparation's Retry. */
  RequestedRetryWorkspacePreparation: { runId: RunId },
  RequestedOpenSetupTerminal: { terminalId: Schema.String },
  /** The status line's way out: un-settle or wake the thread. */
  RequestedStatusAction: { action: Schema.Literals(["unsettle", "unsnooze"]) },
  /** "Preview media" on a relative chat link, and the row it is in, for apps/web's lookup. */
  RequestedPreviewMedia: {
    path: Schema.String,
    kind: Schema.Literals(["image", "video"]),
    lookupPath: Schema.String,
    rowId: Schema.String,
  },
  /** A markdown file or folder link: the right panel's Files tab opens it. */
  RequestedOpenFile: {
    path: Schema.String,
    line: Schema.NullOr(Schema.Number),
    column: Schema.NullOr(Schema.Number),
    isDirectory: Schema.Boolean,
    /** The link as written when relative, and the row it is in, for apps/web's file lookup. */
    lookupPath: Schema.optional(Schema.String),
    rowId: Schema.optional(Schema.String),
  },
  RequestedOpenInEditor: {
    path: Schema.String,
    line: Schema.NullOr(Schema.Number),
    column: Schema.NullOr(Schema.Number),
  },
  RequestedRevealFile: { path: Schema.String },
  RequestedRunInTerminal: { command: Schema.String },
  RequestedUseArtifactTemplate: { template: ArtifactTemplate },
  RequestedFileDrag: { path: Schema.String },
  /** A pull request or issue link: it opens in the right panel, or in the browser. */
  RequestedOpenChangeRequest: { url: Schema.String },
  /** An HTML or PDF file link shown in the thread's integrated browser. */
  RequestedOpenInBrowser: { path: Schema.String },
  /** A file link's file in the thread's Diff, in the turn (`scope`) that last changed it. */
  RequestedOpenInDiff: { path: Schema.String, scope: Schema.String },
  /** A message an MCP app wrote and the user approved: the thread sends it as theirs. */
  RequestedSendAppMessage: { text: Schema.String },
  /** An app or page row entered or left full screen; the list keeps it rendered meanwhile. */
  ChangedAppFullscreen: { rowId: Schema.String, fullscreen: Schema.Boolean },
  /** Cite or Ask in side chat on text selected in a published page. */
  SelectedHtmlRenderText: {
    citation: AssistantCitation,
    action: Schema.Literals(["cite", "ask"]),
  },
  /** An automation's message: Settings opens its scheduled task. */
  RequestedOpenAutomation: { taskId: ScheduledTaskId },
  /** apps/web's "Open diff" on a file edit: the Diff tab on that one tool call. */
  RequestedToolCallDiff: { itemId: Schema.String, path: Schema.String },
  /** A sent file's preview: the right panel's attachment tab. */
  RequestedOpenAttachment: { attachment: AttachmentTarget },
} as const;

export const TimelineRowEvents = UiSchema.TaggedEnum({
  ...timelineRowEventFields,
  RequestedCitedPlanOpen: { open: Schema.Boolean },
  /** A section opened or closed; its growth must not pull the timeline to its end. */
  ToggledDisclosure: {},
  /** A turn's agent list or work fold, which the timeline keeps, was toggled to `stored`. */
  ToggledAgentDisclosure: { groupId: Schema.String, stored: Schema.Boolean },
});

const CopyText = Command.make(
  "t3/thread/CopyText",
  {
    args: {
      id: Schema.String,
      text: Schema.String,
      kind: Schema.Literals(["text", "plan"]),
      /** A sent message's records, for a paste into a composer to bring back. */
      fragment: Schema.optional(Schema.String),
      /** Assistant replies may contain Codex directives that copy as plain links/labels. */
      renderDirectives: Schema.optional(Schema.Boolean),
    },
  },
  ({ id, text, kind, fragment, renderDirectives }) =>
    (renderDirectives === true && CODEX_DIRECTIVE_CANDIDATE.test(text)
      ? Effect.promise(() =>
          import("@t3tools/shared/codexMarkdownDirectives").then((m) =>
            m.renderCodexDirectivesForCopy(text),
          ),
        )
      : Effect.succeed(text)
    ).pipe(
      Effect.flatMap((resolved) => copyWithContext(resolved, fragment ?? null)),
      Effect.mapError(({ cause }) => (cause instanceof Error ? cause.message : String(cause))),
      Effect.match({
        onSuccess: () => TimelineRowMessage.SucceededCopyText({ id }),
        onFailure: (message) => TimelineRowMessage.FailedCopyText({ kind, message }),
      }),
    ),
);

// apps/web useCopyToClipboard with ANCHORED_COPY_TOAST_TIMEOUT_MS.
const WaitBeforeCopyReset = Command.make(
  "t3/thread/WaitBeforeCopyReset",
  { args: { id: Schema.String } },
  ({ id }) =>
    Effect.sleep("1 second").pipe(Effect.as(TimelineRowMessage.ElapsedCopyFeedback({ id }))),
);

const DownloadPlan = Command.make(
  "t3/thread/DownloadPlan",
  { args: { markdown: Schema.String } },
  ({ markdown }) =>
    HtmlFiles.download(
      new File([planExportMarkdown(markdown)], proposedPlanFileName(markdown), {
        type: "text/markdown;charset=utf-8",
      }),
    ).pipe(Effect.as(Component.noop)),
);

type H = Html.H<TimelineRowMessage>;

interface EntryDetail {
  readonly state: "loading" | "loaded" | "gone" | "failed";
  readonly output: string;
  readonly error: string;
  readonly fileRead: FileReadView | null;
}

/** The Model with the opened entries' full items, by work entry, for output the wire left out. */
type Model = typeof TimelineRowModel.Type & {
  readonly details: Readonly<Record<string, EntryDetail>>;
  /** An automation's scheduled task title, once read. */
  readonly taskTitle: string | null;
  /** While rewinding: whether the task folder keeps the project as a worktree, once read. */
  readonly taskFolderIsProject: boolean | null;
  /** Titles of threads the row's entries read, by thread id, once looked up. */
  readonly threadTitles: Readonly<Record<string, string>>;
  /** Minted URLs of the images the row's reads opened, by path; null when unavailable. */
  readonly viewedImageUrls: Readonly<Record<string, string | null>>;
  /** A subagent row's provider branding, by member id, from its machine's providers. */
  readonly subagentBrands: Readonly<Record<string, SubagentBrand>>;
  /** The environment's MCP server icons by lowercased name, for tools whose provider sent none. */
  readonly mcpIcons: Readonly<Record<string, string>>;
  /** Minted URLs of the app icons the row's tools drove, by `nativeAppKey`; null when unavailable. */
  readonly nativeAppIconUrls: Readonly<Record<string, string | null>>;
};

const TimelineRowModel = Schema.Struct({
  expanded: Schema.Record(Schema.String, Schema.Boolean),
  /** Tool icons whose image loaded or failed, by src: a loading one shows its glyph. */
  toolIconLoads: Schema.Record(Schema.String, Schema.Literals(["loaded", "failed"])),
  copiedId: Schema.NullOr(Schema.String),
  confirmingRewind: Schema.Boolean,
  planMenuOpen: Schema.Boolean,
  approvalMenuOpen: Schema.Boolean,
  /** The save-to-workspace dialog shows; the path is where it last saved, for the next opening. */
  savingPlan: Schema.Boolean,
  lastPlanPath: Schema.String,
  /** apps/web useTallEnoughToFold: the message's body is tall enough to fold. */
  bodyTall: Schema.Boolean,
  /** A context chip in the message's markdown whose details show, over its element. */
  chipPopover: Schema.NullOr(Schema.Struct({ contextId: Schema.String, anchorId: Schema.String })),
  /** A subagent's right-click menu: where to open its thread. */
  subagentMenu: Schema.NullOr(
    Schema.Struct({ target: SubagentTarget, anchor: SideThreadMenuAnchor }),
  ),
});

// apps/web useTallEnoughToFold: a body folds once it is twice the fold's 11rem.
const FOLDED_HEIGHT_REM = 11;
// apps/web ProposedPlanCard: plans past these fold to a ten-line preview.
const LONG_PLAN_CHARS = 900;
const LONG_PLAN_LINES = 20;
const PLAN_PREVIEW_LINES = 10;

/** A row's timestamp, as apps/web TimelineRowTimestamp. */
export function formatTime(iso: string, format: TimestampFormat, m: M): string {
  return formatDayAwareTimestamp(iso, format, Date.now(), undefined, m);
}

/** apps/web TimelineRowTimestamp / the message meta timestamp: the full date on hover. */
function timestampText(
  h: H,
  m: M,
  iso: string,
  props: Pick<TimelineRowProps, "timestampFormat">,
  locale: string | undefined,
) {
  const time = formatTime(iso, props.timestampFormat, m);
  return (
    time &&
    h.p
      .attr("title", formatChatTimestampTooltip(iso, props.timestampFormat, locale, m))
      .class("text-xs tabular-nums text-muted-foreground")
      .children(time)
  );
}

/** apps/web promptLinkFor: a hosted-app link that starts a thread with this prompt. */
function promptLinkFor(prompt: string): string | null {
  const trimmed = isAttachmentOnlyBootstrapPrompt(prompt) ? "" : trimMessageText(prompt);
  if (trimmed.length === 0 || trimmed.length > PROMPT_LINK_MAX_PROMPT_LENGTH) return null;
  return buildNewThreadLink({ prompt: trimmed });
}

// apps/web RESPONSE_OPENING_LENGTH: enough of a response to recognise it, not to resend it.
const RESPONSE_OPENING_LENGTH = 300;

/**
 * apps/web captureAssistantMessageOpening, from the message's text: the rendered text is the
 * DOM's, which a row's update does not read, and apps/web falls back to the same text.
 */
export function responseOpening(text: string) {
  const rawStart = text.length - text.trimStart().length;
  let rawEnd = Math.min(text.trimEnd().length, rawStart + RESPONSE_OPENING_LENGTH);
  if (splitsSurrogatePair(text, rawEnd)) rawEnd -= 1;
  return createAssistantTextSelector(text, rawStart, rawEnd);
}

function markdown(
  h: H,
  source: string,
  row: Pick<
    TimelineRowProps,
    | "theme"
    | "cwd"
    | "threadId"
    | "readOnly"
    | "guestShareId"
    | "canOpenInBrowser"
    | "opensDiff"
    | "environmentId"
  >,
  options: {
    readonly className?: string;
    readonly findText?: boolean;
    readonly userMessage?: boolean;
    readonly contextChips?: ReadonlyArray<MarkdownContextChip>;
    readonly insights?: boolean;
    /** apps/web's `lineBreaks`: single newlines break. */
    readonly lineBreaks?: boolean;
    /** apps/web passes a plan card no skills, and a workflow script no thread. */
    readonly mentionKinds?: "models" | "none";
    readonly mediaSizes?: OrchestrationV2MessageMediaSizes | undefined;
    readonly streaming?: boolean;
  } = {},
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
      ...(actions && row.environmentId !== undefined ? { environmentId: row.environmentId } : {}),
      ...(actions && row.canOpenInBrowser === true ? { canOpenInBrowser: true } : {}),
      ...(actions && row.opensDiff === true ? { opensDiff: true } : {}),
      ...(actions ? { previewLookup: true } : {}),
      ...(options.userMessage === true ? { userMessage: true } : {}),
      ...(options.insights === true ? { insights: true } : {}),
      ...(options.lineBreaks === true ? { lineBreaks: true } : {}),
      ...(options.contextChips && options.contextChips.length > 0
        ? { contextChips: options.contextChips }
        : {}),
      ...(options.mentionKinds ? { mentionKinds: options.mentionKinds } : {}),
      ...(options.mediaSizes ? { mediaSizes: options.mediaSizes } : {}),
      ...(options.streaming === true ? { streaming: true } : {}),
    },
    onEmit: (event) => TimelineRowMessage.EmittedMarkdown({ event }),
  });
}

/**
 * apps/web's collapsed thought: its Markdown as one inline line, formulas drawn; `text` shows
 * until the mount draws it.
 */
const thoughtPreview = (h: H, markdown: string, fallback: string, text: string, html?: "text") =>
  h.span
    .onMount(
      MountThoughtPreview(
        html === undefined ? { markdown, fallback } : { markdown, fallback, html },
      ),
    )
    .children(text);

/** The text a selection can cite, as apps/web's AssistantCitationSource marks it. */
const citationSource = (h: H, messageId: string, content: ReturnType<typeof markdown>) =>
  h.div.attr("data-assistant-citation-source", messageId).children(content);

function matches(props: TimelineRowProps, text: string) {
  const query = props.findQuery.trim().toLowerCase();
  return query.length > 0 && text.toLowerCase().includes(query);
}

const USER_FILE_CARDS_FOLD_AT = 4;

function toggle(model: Model, id: string, fallback: boolean) {
  const open = model.expanded[id] ?? fallback;
  return { open, onPress: TimelineRowMessage.ToggledItem({ disclosure: id, open: !open }) };
}

/** apps/web MessageCopyButton: it rests on a check while copied, and its label says so. */
function copyButton(
  h: H,
  model: Model,
  id: string,
  text: string,
  idleLabel: string,
  copiedLabel: string,
  icon: "copy" | "link" = "copy",
  renderDirectives = false,
) {
  const copied = model.copiedId === id;
  const label = copied ? copiedLabel : idleLabel;
  return Button(h, {
    variant: "ghost-muted",
    size: "icon-xs",
    onPress: TimelineRowMessage.PressedCopy({
      id,
      text,
      kind: "text",
      ...(renderDirectives ? { renderDirectives: true } : {}),
    }),
  })
    .attr("aria-label", label)
    .attr("title", label)
    .children(
      copied
        ? h.span.class("inline-flex text-primary").children(LucideIcon(h, Check, { size: 12 }))
        : icon === "link"
          ? LucideIcon(h, Link, { size: 12 })
          : ThreadIcons.copy(h, 12),
    );
}

// apps/web ACTIONS_REVEAL_CLASS_NAME: row actions show on hover, focus or touch, and while one's
// tooltip is open: hovering its portaled popup ends the row's hover.
const ACTIONS_REVEAL =
  "items-center text-xs tabular-nums opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover:opacity-100 has-[[data-popup-open]]:opacity-100";
const hoverActions = `flex ${ACTIONS_REVEAL}`;

// apps/web's SNAP_SHOT_ATTACHMENT_FRAME_CLASS: a capture beside the message's words.
const SNAP_SHOT_FRAME =
  "relative h-28 w-52 max-w-full overflow-hidden rounded-lg border border-border/80";
// apps/web's guest timeline names this environment in a copied snapshot.
const GUEST_ENVIRONMENT_ID = EnvironmentId.make("guest");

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

const annotationLabel = (m: M, chip: ContextChip) =>
  m(msg`Preview annotation, ${{ label: chip.label }}`);

/** apps/web's preview annotation details: what the annotation marks, then its selected elements. */
function annotationTargets(h: H, m: M, record: PreviewAnnotationContextRecord) {
  const targetText = previewAnnotationTargetText(record, m);
  const styleChanges = record.styleChanges.length;
  const elements = record.elements ?? [];
  return [
    h.div
      .class("mt-1 flex items-center gap-2 text-3xs text-muted-foreground")
      .children(
        targetText && h.span.attr("dir", "auto").class("truncate").children(targetText),
        styleChanges > 0 &&
          h.span
            .class("inline-flex shrink-0 items-center gap-1")
            .children(LucideIcon(h, Paintbrush, { size: 12 }), String(styleChanges)),
      ),
    elements.length > 0 &&
      h.div.class("mt-2 space-y-2 border-t border-border/60 pt-2").children(
        elements.map((element, index) => {
          const source = element.source;
          const sourceLabel = source?.fileName
            ? `${source.fileName}${source.lineNumber === null ? "" : `:${source.lineNumber}`}`
            : null;
          return h.div
            .key(`element:${index}`)
            .class("min-w-0")
            .children(
              h.div
                .class("flex min-w-0 items-center gap-2 text-xs")
                .children(
                  h.code
                    .class("truncate text-foreground")
                    .children(element.selector || `<${element.tagName}>`),
                  sourceLabel &&
                    h.span.class("ml-auto shrink-0 text-muted-foreground").children(sourceLabel),
                ),
              element.htmlPreview.trim() &&
                h.pre
                  .class(
                    "mt-1 max-h-24 overflow-auto whitespace-pre-wrap rounded bg-muted/60 px-2 py-1.5 text-3xs leading-relaxed",
                  )
                  .children(element.htmlPreview.trim()),
            );
        }),
      ),
  ];
}

/** apps/web's preview annotation chip details: its screenshot and comment, over the chip. */
function annotationPopover(
  h: H,
  m: M,
  chip: ContextChip,
  anchorId: string,
  guestShareId: GuestShareId | null,
  attach: ReturnType<typeof attachToOf>,
) {
  const pageLabel =
    chip.annotation?.pageTitle?.trim() || chip.annotation?.pageUrl || m(msg("Preview annotation"));
  return Popover.Root<TimelineRowMessage, Component.Requirements<typeof AttachmentImage>>(h, {
    key: `annotation:${anchorId}`,
    props: { open: true, anchor: anchorId, side: "top", align: "center" },
    onEmit: Popover.events(h, {
      onOpen: () => undefined,
      onClose: () => TimelineRowMessage.ClosedChipPopover(),
    }),
    view: (popover) =>
      h.span.class("contents").children(
        popover.mounted &&
          Popover.Content(h, popover, {
            padding: "none",
            popupClass: "w-80",
            children: [
              h.div.class("p-2").children(
                popover.title(h.h2.class("sr-only")).children(annotationLabel(m, chip)),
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
                              props: {
                                ...chip.screenshot,
                                guestShareId,
                                fit: "contain",
                                ...attach,
                              },
                            }),
                          ),
                    h.div
                      .class("min-w-0 px-3 py-2.5")
                      .children(
                        h.div
                          .class("text-xs font-medium text-foreground")
                          .attr("dir", textDirection(pageLabel))
                          .children(pageLabel),
                        chip.detail &&
                          h.div
                            .class("mt-1 whitespace-pre-wrap break-words text-sm")
                            .attr("dir", textDirection(chip.detail))
                            .children(chip.detail),
                        chip.annotation !== null && annotationTargets(h, m, chip.annotation),
                      ),
                  ),
              ),
            ],
          }),
      ),
  });
}

const reviewLabel = (m: M, chip: ContextChip) =>
  chip.review !== null && isFileQuote(chip.review)
    ? m(msg`File excerpt, ${{ label: chip.label }}`)
    : m(msg`Review comment, ${{ label: chip.label }}`);

/** apps/web isFileQuoteReviewComment: file lines quoted without a comment, not a pull request. */
const isFileQuote = (review: NonNullable<ContextChip["review"]>) =>
  review.pullRequest === undefined && isFileQuoteReviewComment(review);

const fileQuoteAnchorId = (rowId: string, contextId: string) =>
  `file-quote-${rowId}-${contextId}`.replace(/[^\w-]/g, "_");

/**
 * apps/web UserMessageBody: a saved key's file reference shows as its lock chip, by name. Only the
 * shown copy changes; a copy of the chip carries the whole reference.
 */
function withSavedKeyChips(text: string) {
  const secrets = pastedSecretReferenceFiles(text);
  const chips = new Map<string, string>();
  if (secrets.length === 0) return { text, chips };
  const excluded = markdownLinkExclusionRanges(text);
  let shown = text;
  for (let index = secrets.length - 1; index >= 0; index--) {
    const { name, start, end } = secrets[index]!;
    if (excluded.some((range) => range.start <= start && start < range.end)) continue;
    const contextId = toComposerContextId(`secret-${index}`);
    chips.set(contextId, text.slice(start, end));
    shown =
      shown.slice(0, start) +
      `[${name}](${formatComposerContextHref("secret", contextId)})` +
      shown.slice(end);
  }
  return { text: shown, chips };
}

/**
 * apps/web splitUserMessageFileQuotes: a file quote leaves the message's text and shows as a card
 * under it, with the space after it when nothing else separates the text around it.
 */
function splitFileQuotes(text: string, contextById: ReadonlyMap<string, ContextChip>) {
  const quotes: Array<ContextChip & { readonly review: NonNullable<ContextChip["review"]> }> = [];
  let body = "";
  let cursor = 0;
  for (const reference of collectComposerContextReferences(text)) {
    const chip = contextById.get(reference.contextId);
    if (chip?.kind !== "review-comment" || chip.review === null || !isFileQuote(chip.review)) {
      continue;
    }
    quotes.push({ ...chip, review: chip.review });
    body += text.slice(cursor, reference.start);
    cursor = reference.end;
    if (text[cursor] === " " && (body === "" || body.endsWith(" "))) cursor++;
  }
  return { text: body + text.slice(cursor), quotes };
}

/** apps/web FileQuoteCard: the quote's place and its first two lines, numbered. */
function fileQuoteCard(
  h: H,
  m: M,
  rowId: string,
  chip: ContextChip & { readonly review: NonNullable<ContextChip["review"]> },
) {
  const first = Number(/^L(\d+)/u.exec(chip.review.rangeLabel)?.[1]) || 1;
  const lines = chip.review.diff.split(/\r?\n/, 2);
  return PlainButton(h, { onPress: TimelineRowMessage.PressedFileQuote({ contextId: chip.id }) })
    .key(`file-quote:${chip.id}`)
    .attr("id", fileQuoteAnchorId(rowId, chip.id))
    .attr("data-file-quote", "true")
    .attr("aria-label", m(msg`${{ label: reviewLabel(m, chip) }}. Show details`))
    .class(
      "block w-full min-w-0 cursor-pointer rounded-lg bg-black/10 px-2.5 py-1.5 text-start text-sm text-muted-foreground wrap-break-word hover:bg-black/14 focus-visible:outline-2 focus-visible:outline-ring dark:bg-black/35 dark:hover:bg-black/50",
    )
    .children(
      h.span
        .attr("dir", "auto")
        .class("block truncate text-xs font-medium text-foreground/80")
        .children(chip.label),
      h.span
        .attr("dir", "ltr")
        .class("mt-0.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 text-left font-mono text-xs")
        .children(
          h.span
            .attr("aria-hidden", "true")
            .class("whitespace-pre text-right tabular-nums opacity-80 select-none")
            .children(lines.map((_, offset) => String(first + offset)).join("\n")),
          h.span
            .class("min-w-0 opacity-90 saturate-65 *:block *:min-h-lh *:truncate *:whitespace-pre")
            .children(lines.map((line, offset) => h.span.key(String(offset)).children(line))),
        ),
    );
}

/** A sent review comment the card shows, not a pull request named as a whole. */
const reviewOf = (chip: ContextChip) =>
  chip.kind === "review-comment" &&
  chip.review !== null &&
  !isPullRequestSummaryContext(chip.review)
    ? chip.review
    : null;

/** apps/web's UserMessageReviewCommentCard, in the review comment chip's details. */
function reviewPopover(
  h: H,
  m: M,
  chip: ContextChip,
  review: NonNullable<ContextChip["review"]>,
  anchorId: string,
  props: TimelineRowProps,
) {
  const patch = buildReviewCommentRenderablePatch(review);
  const commentMarkdown = (key: string, source: string, userMessage: boolean, className = "") =>
    ChatMarkdown(h, {
      key,
      props: {
        markdown: source,
        theme: props.theme,
        ...(props.cwd ? { cwd: props.cwd } : {}),
        className: `t3-words-markdown t3-chat-markdown ${className}`.trim(),
        findText: false,
        actions: false,
        ...(userMessage ? { userMessage: true } : {}),
      },
      onEmit: (event) => TimelineRowMessage.EmittedMarkdown({ event }),
    });
  return Popover.Root(h, {
    key: `review:${anchorId}`,
    props: { open: true, anchor: anchorId, side: "top", align: "center" },
    onEmit: Popover.events(h, {
      onOpen: () => undefined,
      onClose: () => TimelineRowMessage.ClosedChipPopover(),
    }),
    view: (popover) =>
      h.span.class("contents").children(
        popover.mounted &&
          Popover.Content(h, popover, {
            padding: "none",
            popupClass: "w-[min(32rem,calc(100vw-2rem))]",
            children: [
              h.div.class("p-2").children(
                popover.title(h.h2.class("sr-only")).children(reviewLabel(m, chip)),
                h.div
                  .class("space-y-2 rounded-lg border border-border/70 bg-background/70 p-3")
                  .children(
                    h.div
                      .class("space-y-1")
                      .children(
                        h.div
                          .class("text-xs font-medium text-foreground")
                          .children(
                            formatWorkspaceRelativePath(review.filePath, props.cwd || undefined),
                          ),
                        h.div
                          .class("text-2xs text-muted-foreground")
                          .children(
                            `${reviewCommentSectionText(review.sectionTitle, m)} · ${reviewCommentRangeText(review.rangeLabel, m)}`,
                          ),
                      ),
                    review.text.length > 0 &&
                      h.div
                        .class("wrap-break-word text-sm")
                        .children(
                          commentMarkdown(
                            "review-text",
                            review.text,
                            isUserAuthoredReviewComment(review),
                          ),
                        ),
                    patch.length === 0 &&
                      review.diff.trim().length > 0 &&
                      h.div
                        .attr("data-review-lines", "fence")
                        .children(
                          commentMarkdown(
                            "review-lines",
                            formatReviewCommentFence(review.fenceLanguage ?? "diff", review.diff),
                            false,
                            "text-foreground",
                          ),
                        ),
                    patch.length > 0 &&
                      h.div
                        .attr("data-review-lines", "patch")
                        .class(
                          "t3-pierre-diff min-w-0 overflow-hidden rounded-md border border-border/60",
                        )
                        .children(
                          h.div.key(`review-diff:${props.theme}`).onMount(
                            RenderReviewDiff({
                              fileName: review.filePath,
                              diffStr: patch,
                              theme: props.theme,
                              diffStyle: "unified",
                              wrap: false,
                              commentable: false,
                              emptyLabel: m(msg("No patch available for this file.")),
                            }).pipe(Mount.map(() => Component.noop)),
                          ),
                        ),
                  ),
              ),
            ],
          }),
      ),
  });
}

/**
 * apps/web findRevealRef: thread find sends `beforematch` to a fold that hides its match, which
 * does not bubble, so each fold listens on itself.
 */
export const RevealOnFindMatch = Mount.makeStream(
  "RevealOnFindMatch",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<void>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const reveal = () => Queue.offerUnsafe(queue, undefined);
          node.addEventListener("beforematch", reveal);
          return reveal;
        }),
        (reveal) => Effect.sync(() => node.removeEventListener("beforematch", reveal)),
      ),
    ),
);

const revealOnFindMatch = (message: TimelineRowMessage) =>
  RevealOnFindMatch().pipe(Mount.map(() => message));

/**
 * apps/web useTallEnoughToFold: whether the unclipped body is at least twice the fold's height,
 * so opening a fold always at least doubles what was on screen.
 */
export const MeasureTallEnoughToFold = Mount.makeStream(
  "MeasureTallEnoughToFold",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<boolean>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const view = node.ownerDocument.defaultView;
          if (view === null || typeof view.ResizeObserver !== "function") return null;
          let last: boolean | null = null;
          const observer = new view.ResizeObserver((entries) => {
            const height = entries.at(-1)?.borderBoxSize[0]?.blockSize ?? node.offsetHeight;
            const remPx =
              Number.parseFloat(
                view.getComputedStyle(node.ownerDocument.documentElement).fontSize,
              ) || 16;
            const tall = height >= FOLDED_HEIGHT_REM * 2 * remPx;
            if (tall === last) return;
            last = tall;
            Queue.offerUnsafe(queue, tall);
          });
          observer.observe(node);
          return observer;
        }),
        (observer) => Effect.sync(() => observer?.disconnect()),
      ),
    ),
);

/** apps/web UserMessageIntentMarker: a steer, and whether the agent has read it yet. */
function steerMarker(h: H, m: M, row: Extract<ThreadRow, { _tag: "UserMessage" }>) {
  const label = row.unread
    ? m(
        msg`Waiting for the agent to read this. It reads steers between steps, after a running command finishes.`,
      )
    : row.intent === "promoted_queued_to_steer"
      ? m(msg`Originally queued, then promoted to steer the active turn`)
      : m(msg`Steered the active turn`);
  return h.div
    .attr("data-user-message-intent", row.intent)
    .attr("title", label)
    .class("me-1 flex items-center justify-end gap-1 text-xs leading-none text-muted-foreground")
    .children(
      LucideIcon(h, Redo2, { size: 12 }),
      row.unread
        ? m(msg`Steer · waiting to be read`)
        : m(msg({ context: "noun, a message that steers the running turn" })`Steer`),
    );
}

/** apps/web RevertConfirmHost: "Edit from here?", reverting files or the task's repositories. */
function rewindDialog(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "UserMessage" }>,
  fileRestore: "files" | "repositories" | null,
) {
  return Dialog.AlertRoot(h, {
    key: `rewind:${row.id}`,
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => TimelineRowMessage.CancelledRewind() }),
    view: (dialog) =>
      Dialog.AlertContent(h, dialog, {
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(m(msg("Edit from here?"))),
            Dialog.Description(h, dialog).children(
              fileRestore === "repositories"
                ? m(
                    msg`Rewind chat to before this message. Your prompt and attachments return to the composer. “Revert repositories too” also undoes your own edits in this thread’s repository worktrees. Files in the project folder itself stay as they are.`,
                  )
                : m(
                    msg`Rewind chat to before this message. Your prompt and attachments return to the composer. “Revert files too” also undoes your own edits.`,
                  ),
            ),
          ),
          Dialog.Footer(h).children(
            Button(h, {
              variant: "outline",
              onPress: TimelineRowMessage.CancelledRewind(),
            }).children(m(msg("Cancel"))),
            Button(h, {
              variant: "destructive-outline",
              disabled: fileRestore === null,
              onPress: TimelineRowMessage.ConfirmedRewind({ restoreFiles: true }),
            }).children(
              fileRestore === "repositories"
                ? m(msg("Revert repositories too"))
                : m(msg("Revert files too")),
            ),
            Button(h, {
              onPress: TimelineRowMessage.ConfirmedRewind({ restoreFiles: false }),
            }).children(m(msg("Revert and keep changes"))),
          ),
        ],
      }),
  });
}

function renderUserMessage(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "UserMessage" }>,
  props: TimelineRowProps,
  model: Model,
  locale: string | undefined,
) {
  if (row.workflowOpening !== undefined) {
    return h.div
      .attr("data-timeline-row", "user")
      .attr("data-timeline-row-id", row.id)
      .children(
        renderWorkflowOpening(h, m, row.workflowOpening, props, model),
        row.modelSwitch !== undefined &&
          h.div
            .class("flex justify-end pe-1 pt-1")
            .children(modelSwitchNote(h, row.modelSwitch, props.modelNames)),
      );
  }
  const promptLink = props.readOnly ? null : promptLinkFor(row.text);
  const isSteer = row.intent === "steer" || row.intent === "promoted_queued_to_steer";
  // apps/web: another agent's message folds to one line so the user's own stay easy to find.
  // apps/web AutomationMessageRow folds an automation's runbook the same way, under its icon.
  const automation = row.attribution === "automation";
  const folded = row.attribution === "agent" || automation;
  const fold = toggle(model, "fold", false);
  const foldOpen = fold.open || matches(props, row.text);
  // apps/web CollapsibleUserMessageBody: a body twice the fold's height folds, not a folded one.
  const canCollapse = !folded && model.bodyTall;
  const body = toggle(model, "body", false);
  const collapsed = canCollapse && !body.open && !matches(props, row.text);
  const sender = automation
    ? m(msg`Automation`)
    : (row.sender ?? m(msg({ context: "sender of a message from another agent" })`Agent`));
  const contextById = new Map(row.context.map((chip) => [chip.id, chip]));
  const savedKeys = withSavedKeyChips(row.text);
  const fileQuotes = splitFileQuotes(savedKeys.text, contextById);
  const attachmentOf = (contextId: string) => {
    const chip = contextById.get(contextId);
    return (chip?.kind === "file" || chip?.kind === "image") && chip.attachmentId !== null
      ? chip.attachmentId
      : null;
  };
  const plainText = replaceComposerContextReferences(row.text, (reference) => reference.label);
  const summary =
    (automation ? model.taskTitle : null) ??
    plainText
      .split(/\r?\n/)
      .find((line) => line.trim().length > 0)
      ?.trim() ??
    "";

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
  // A lone image or video keeps its own shape; a 4:3 frame letterboxes or crops wide clips.
  const loneVideo = standalone && images.length === 0 && videos.length === 1;
  // apps/web keeps captures out of a collage: each shows at its own shape with its details.
  const collage =
    standalone &&
    videos.length === 0 &&
    images.length > 1 &&
    images.every((image) => image.snapShot === undefined);
  const sentIn = {
    environmentId: props.environmentId ?? GUEST_ENVIRONMENT_ID,
    messageId: row.messageId,
  };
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
  // Files sent with words sit above the bubble as cards, as media does; the words keep their names.
  const filesAboveText = ownShape && !fileCardsOnly && !audioOnly && files.length > 0;

  const mediaBlock =
    mediaCount > 0 &&
    h.div
      .class(
        loneVideo ? "" : "grid",
        !standalone
          ? "mb-2 max-w-[210px] grid-cols-2 gap-2"
          : loneImage
            ? "max-w-full"
            : loneVideo
              ? "min-w-0 max-w-full"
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
              image.snapShot !== undefined
                ? `col-span-2 ${
                    standalone
                      ? `${MEDIA_EDGE} min-h-16 justify-self-end overflow-hidden rounded-2xl`
                      : SNAP_SHOT_FRAME
                  }`
                : loneImage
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
                  fit:
                    standalone && image.snapShot !== undefined
                      ? "snap-shot"
                      : loneImage
                        ? "lone"
                        : "cover",
                  gallery: images,
                  sentIn,
                  ...attachToOf(props),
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
              loneVideo && "w-fit max-w-full",
            )
            .children(
              AttachmentImage(h, {
                key: file.attachmentId,
                props: {
                  ...file,
                  guestShareId: props.guestShareId,
                  media: "video",
                  fit: loneVideo ? "lone" : "cover",
                  ...attachToOf(props),
                },
              }),
            ),
        ),
      );

  // apps/web renderContextReference: how each context reference draws in the markdown.
  const chipView = (contextId: string, label: string): MarkdownContextChip => {
    const savedKey = savedKeys.chips.get(contextId);
    if (savedKey !== undefined) {
      return {
        contextId,
        kind: "neutral",
        icon: "lock",
        fileIcon: null,
        title: secretRequestPrivacyNote({ delivery: "file" }, m),
        ariaLabel: null,
        pressable: false,
        hidden: false,
        copyMarkdown: savedKey,
      };
    }
    const chip = contextById.get(contextId);
    const plain = {
      contextId,
      kind: chip?.kind ?? "unresolved",
      icon: chip?.kind ?? "unresolved",
      fileIcon: null,
      title: null,
      ariaLabel: null,
      pressable: false,
      hidden: false,
    };
    if (chip === undefined) {
      return {
        ...plain,
        title: m(msg("This context is no longer available.")),
        ariaLabel: m(msg`Unavailable context, ${{ label }}`),
      };
    }
    const attachmentId = chip.attachmentId;
    // apps/web ImageChipButton and FileChip: an attachment where it sits in the text is its name in
    // the text's own color; the file itself shows as a tile or card.
    if (chip.kind === "image" && attachmentId !== null) {
      const image = images.find((candidate) => candidate.attachmentId === attachmentId);
      const size = formatAttachmentSize(image?.sizeBytes ?? 0, m, locale);
      return {
        ...plain,
        kind: "neutral",
        icon: "image",
        displayLabel: middleTruncateName(label),
        ariaLabel: m(msg`Image attachment, ${{ name: label }}, ${{ size }}`),
        pressable: true,
      };
    }
    const file =
      chip.kind === "file" && attachmentId !== null
        ? row.attachments.find((candidate) => candidate.attachmentId === attachmentId)
        : undefined;
    // The inline player stands in for an audio file's chip.
    if (file?.media === "audio") return { ...plain, hidden: true };
    if (file !== undefined) {
      const name = fileLabel(file, m);
      const size = formatAttachmentSize(file.sizeBytes, m, locale);
      const video = file.media === "video";
      return {
        ...plain,
        kind: "neutral",
        icon: video ? "film" : "paperclip",
        displayLabel: middleTruncateName(label),
        title: `${name}\n${size}`,
        ariaLabel: video
          ? m(msg`Video attachment, ${{ label: name }}, ${{ size }}`)
          : m(msg`File attachment, ${{ label: name }}, ${{ size }}`),
        pressable: true,
      };
    }
    if (chip.kind === "thread" && chip.threadId !== null) {
      // apps/web's ThreadContextChip: a rest shows the thread's card, in place of a title.
      const thread = { environmentId: chip.threadEnvironmentId ?? "", threadId: chip.threadId };
      return { ...plain, thread, pressable: !props.readOnly };
    }
    if (chip.kind === "preview-annotation") {
      return {
        ...plain,
        ariaLabel: m(msg`${{ label: annotationLabel(m, chip) }}. Show details`),
        pressable: true,
      };
    }
    if (reviewOf(chip) !== null) {
      return {
        ...plain,
        ariaLabel: m(msg`${{ label: reviewLabel(m, chip) }}. Show details`),
        pressable: true,
      };
    }
    // apps/web's PullRequestChip: a press opens the pull request, a rest shows its card.
    const pullRequest = chip.review?.pullRequest;
    if (chip.kind === "review-comment" && pullRequest !== undefined) {
      const kind = pullRequestChipKind(pullRequest);
      return {
        ...plain,
        kind,
        icon: kind,
        ariaLabel: pullRequestChipLabel(pullRequest, label, m),
        pressable: true,
        pullRequest,
      };
    }
    return {
      ...plain,
      fileIcon: chip.kind === "file" || chip.kind === "mention" ? label : null,
      title: chip.detail || chip.label,
    };
  };
  const contextChips = [
    ...new Map(
      collectComposerContextReferences(savedKeys.text).map((occurrence) => [
        occurrence.contextId,
        chipView(occurrence.contextId, occurrence.label),
      ]),
    ).values(),
  ];
  const popoverChip =
    model.chipPopover === null ? undefined : contextById.get(model.chipPopover.contextId);
  const popoverReview = popoverChip === undefined ? null : reviewOf(popoverChip);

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
                h.span.class("block truncate").attr("dir", textDirection(name)).children(name),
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

  const fileCard = (file: FileRef, className?: string) => {
    const name = fileLabel(file, m);
    return h.div
      .key(`card:${file.attachmentId}`)
      .class(
        "flex w-64 max-w-full items-center gap-1 rounded-2xl bg-message py-2 ps-2 pe-1 text-message-foreground",
        className,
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
                  .attr("dir", textDirection(name))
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

  // apps/web UserFileCards: past four files a message shows three and folds the rest.
  const filesFold = toggle(model, "files", false);
  const fileCards = (lastCardClassName?: string) => {
    const foldable = files.length > USER_FILE_CARDS_FOLD_AT;
    const shown = foldable && !filesFold.open ? files.slice(0, USER_FILE_CARDS_FOLD_AT - 1) : files;
    const hiddenCount = files.length - shown.length;
    return [
      ...shown.map((file, index) =>
        fileCard(file, index === shown.length - 1 && !foldable ? lastCardClassName : undefined),
      ),
      foldable &&
        Button(h, { variant: "ghost-muted", size: "xs", onPress: filesFold.onPress })
          .key("files-fold")
          .attr("aria-expanded", filesFold.open ? "true" : "false")
          .attr("data-scroll-anchor-ignore", "")
          .children(
            filesFold.open
              ? m(msg("Show less"))
              : m(
                  msg`${plural(
                    { count: hiddenCount },
                    {
                      one: gtPart`Show ${{ count: hiddenCount }} more`,
                      other: gtPart`Show ${{ count: hiddenCount }} more`,
                    },
                  )}`,
                ),
          ),
    ];
  };

  // apps/web: touch shows actions all the time and a narrow lane has no room beside the bubble,
  // so both keep the actions on their own line.
  const floatActions = props.groupedWithNext === true;
  const messageActions = (float: boolean) =>
    h.div
      .class("flex items-center justify-end gap-x-2 gap-y-0.5", float ? "flex-wrap" : "shrink-0")
      .children(
        folded &&
          !automation &&
          row.senderThreadId !== undefined &&
          !props.readOnly &&
          InlineButton(h, {
            tone: "muted",
            onPress: TimelineRowMessage.PressedOpenThread({ threadId: row.senderThreadId }),
          }).children(m(msg("Open thread"))),
        // apps/web AutomationMessageRow's link to the scheduled task.
        automation &&
          row.scheduledTaskId !== undefined &&
          !props.readOnly &&
          props.guestShareId === null &&
          PlainButton(h, {
            onPress: TimelineRowMessage.PressedOpenAutomation({ taskId: row.scheduledTaskId }),
          })
            .class(
              "rounded-sm text-xs text-muted-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring",
            )
            .children(m(msg("Open automation"))),
        timestampText(h, m, row.createdAt, props, locale),
        h.div.class("flex items-center gap-0.5", float ? "flex-wrap justify-end" : "").children(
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
          copyButton(h, model, row.id, row.text, m(msg("Copy message")), m(msg("Copied"))),
          promptLink !== null &&
            copyButton(
              h,
              model,
              `${row.id}:prompt-link`,
              promptLink,
              m(msg("Copy prompt link")),
              m(msg("Copied")),
              "link",
            ),
        ),
      );

  const guest = row.attribution === "guest";
  const note =
    row.modelSwitch === undefined ? null : modelSwitchNote(h, row.modelSwitch, props.modelNames);
  const footerActions =
    (!folded || foldOpen) &&
    h.div
      .class(
        hoverActions,
        "justify-end",
        note === null ? "w-full max-w-[80%] pe-1" : "max-w-full shrink-0",
        floatActions ? "@min-[37rem]:pointer-fine:hidden" : "",
      )
      .children(messageActions(false));
  return h.div
    .attr("data-timeline-row", "user")
    .attr("data-timeline-row-id", row.id)
    .class("group @container flex flex-col items-end gap-1")
    .attr(
      "data-user-message-attribution",
      folded ? (automation ? "automation" : "agent") : undefined,
    )
    .children(
      row.attribution === "t3code" &&
        h.p.class("me-1 text-2xs text-muted-foreground/70").children(m(msg("Sent by T3 Code"))),
      // apps/web GuestMessageName, where "Sent by T3 Code" sits for server messages.
      row.guest !== null &&
        // Keeps the absolute sr-only label inside the timeline, so it cannot extend the chat column.
        h.p
          .class("relative me-1 text-2xs text-guest-foreground")
          .children(
            row.guest,
            h.span
              .class("sr-only")
              .children(
                ` ${m(msg({ context: "marks the sender of a message as a guest" })`(guest)`)}`,
              ),
          ),
      isSteer && props.continuesSteer !== true && steerMarker(h, m, row),
      mediaAboveText && h.div.class("flex max-w-[80%] justify-end").children(mediaBlock),
      filesAboveText &&
        h.div
          .class("flex max-w-[80%] flex-col items-end gap-1")
          .children(fileCards("rounded-br-md")),
      h.div
        .attr("data-user-message-bubble", "")
        .class(
          "relative min-w-0 max-w-[80%] rounded-2xl text-message-foreground",
          BUBBLE_CHIP_INK,
          mediaAboveText || filesAboveText || props.groupedWithPrevious === true
            ? "rounded-tr-md"
            : "",
          props.groupedWithNext === true ? "rounded-br-md" : "",
          guest ? "bg-guest-surface" : bubbleless ? "" : "bg-message",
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
                  .children(
                    LucideIcon(h, automation ? CalendarClock : MessagesSquare, { size: 16 }),
                  ),
                h.span
                  .class(
                    "shrink-0 text-muted-foreground",
                    row.sender && !automation ? "max-w-1/2 truncate" : "",
                  )
                  .attr("dir", row.sender && !automation ? textDirection(sender) : undefined)
                  .children(sender),
                h.span
                  .class("min-w-0 flex-1 truncate")
                  .attr("dir", textDirection(summary))
                  .children(summary.normalize("NFC")),
                h.span
                  .class(
                    "flex shrink-0 text-muted-foreground transition-transform",
                    foldOpen ? "rotate-180" : "",
                  )
                  .children(LucideIcon(h, ChevronDown, { size: 14 })),
              ),
          // A scroller's own border-radius does not clip its classic scrollbar; an ancestor's clip does.
          h.div.class(folded ? "overflow-hidden rounded-b-2xl" : "").children(
            (folded && !foldOpen
              ? h.div.onMount(
                  revealOnFindMatch(
                    TimelineRowMessage.ToggledItem({ disclosure: "fold", open: true }),
                  ),
                )
              : h.div
            )
              .attr("hidden", folded && !foldOpen ? "" : undefined)
              .class(folded ? "max-h-96 overflow-auto px-3 pb-3" : "")
              .children(
                !mediaAboveText && mediaBlock,
                audio.length > 0 &&
                  h.div.class("flex max-w-full flex-col gap-1", audioOnly ? "" : "mb-2").children(
                    audio.map((file) => {
                      // apps/web's voice note: a recording plays with its waveform and time left.
                      const seconds = voiceMessageDuration(file);
                      return AttachmentImage(h, {
                        key: `audio:${file.attachmentId}`,
                        props: {
                          ...file,
                          guestShareId: props.guestShareId,
                          media: "audio",
                          ...(seconds === null
                            ? {}
                            : { voice: { seconds, variant: audioOnly ? "bubble" : "chip" } }),
                        },
                        onEmit: (event) =>
                          event._tag === "RequestedOpen"
                            ? TimelineRowMessage.PressedAttachment({
                                attachmentId: file.attachmentId,
                                name: file.name,
                                download: false,
                              })
                            : undefined,
                      });
                    }),
                  ),
                fileCardsOnly && h.div.class("flex flex-col items-end gap-1").children(fileCards()),
                !fileCardsOnly &&
                  ((!filesAboveText && unchippedFiles.length > 0) || unknown.length > 0) &&
                  h.div.class("mb-2 flex flex-col gap-1").children(
                    (filesAboveText ? [] : unchippedFiles).map(fileRow),
                    unknown.map((file) =>
                      h.div
                        .key(`other:${file.attachmentId}`)
                        .class("flex min-w-0 items-center gap-2 py-1 text-sm")
                        .children(
                          FileTypeIcon(h, file.name, 16),
                          h.span
                            .class("min-w-0 flex-1 truncate")
                            .attr("dir", textDirection(file.name))
                            .children(file.name),
                        ),
                    ),
                  ),
                // apps/web CollapsibleUserMessageBody.
                !fileCardsOnly &&
                  !audioOnly &&
                  (fileQuotes.text.trim().length > 0 || fileQuotes.quotes.length > 0) &&
                  (collapsed
                    ? h.div.onMount(
                        revealOnFindMatch(
                          TimelineRowMessage.ToggledItem({ disclosure: "body", open: true }),
                        ),
                      )
                    : h.div
                  )
                    .attr("data-user-message-body", "true")
                    .attr("data-thread-find-fold", collapsed ? "" : undefined)
                    .class("relative", collapsed ? "max-h-44 overflow-hidden" : "")
                    .attr(
                      "style",
                      collapsed
                        ? "mask-image:linear-gradient(to bottom,black calc(100% - 1.75rem),transparent);-webkit-mask-image:linear-gradient(to bottom,black calc(100% - 1.75rem),transparent)"
                        : "",
                    )
                    .children(
                      h.div
                        .onMount(
                          MeasureTallEnoughToFold().pipe(
                            Mount.map((tall) => TimelineRowMessage.MeasuredMessageBody({ tall })),
                          ),
                        )
                        .class(fileQuotes.quotes.length > 0 ? "flex min-w-0 flex-col gap-2.5" : "")
                        .children(
                          fileQuotes.text.trim().length > 0 &&
                            markdown(h, fileQuotes.text, props, {
                              className: "text-message-foreground user-message-markdown",
                              findText: true,
                              userMessage: true,
                              contextChips,
                            }),
                          fileQuotes.quotes.map((chip) => fileQuoteCard(h, m, row.id, chip)),
                        ),
                    ),
                canCollapse &&
                  h.div.class("mt-1.5 flex items-center justify-end gap-2").children(
                    Button(h, { variant: "ghost-muted", size: "xs", onPress: body.onPress })
                      .attr("aria-expanded", body.open ? "true" : "false")
                      .attr("data-scroll-anchor-ignore", "")
                      .class("-ml-1")
                      .children(body.open ? m(msg("Show less")) : m(msg("Show full message"))),
                  ),
              ),
          ),
          floatActions &&
            h.div
              .class(
                "absolute end-full top-1/2 me-2 hidden w-max max-w-[calc(20cqw-0.5rem)] -translate-y-1/2 @min-[37rem]:pointer-fine:flex",
                ACTIONS_REVEAL,
              )
              .children(messageActions(true)),
        ),
      popoverChip?.kind === "preview-annotation" &&
        model.chipPopover !== null &&
        annotationPopover(
          h,
          m,
          popoverChip,
          model.chipPopover.anchorId,
          props.guestShareId,
          attachToOf(props),
        ),
      popoverChip !== undefined &&
        popoverReview !== null &&
        model.chipPopover !== null &&
        reviewPopover(h, m, popoverChip, popoverReview, model.chipPopover.anchorId, props),
      // apps/web UserMessageProjectedStatus.
      row.projectedStatus !== undefined &&
        h.div
          .class("me-1 flex items-center gap-1.5")
          .children(
            h.span
              .class(
                "rounded-full border border-destructive/25 bg-destructive/8 px-1.5 py-0.5 text-3xs font-medium text-destructive",
              )
              .children(row.projectedStatus),
          ),
      model.confirmingRewind &&
        row.rewind !== null &&
        rewindDialog(
          h,
          m,
          row,
          row.rewind.canRestoreFiles
            ? "files"
            : row.rewind.repositoriesFrom !== undefined && model.taskFolderIsProject === false
              ? "repositories"
              : null,
        ),
      note === null
        ? footerActions
        : h.div
            .class(
              "flex w-full max-w-[80%] min-w-0 flex-wrap-reverse items-center justify-end gap-x-2 pe-1",
            )
            .children(footerActions, note),
    );
}

/** apps/web AssistantStatusBadge: a reply that did not complete says how it ended. */
const statusBadge = (h: H, status: string) =>
  h.span
    .class(
      "rounded-full border border-border/70 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground",
    )
    .children(status);

function renderAssistantMessage(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "AssistantMessage" }>,
  props: TimelineRowProps,
  model: Model,
  locale: string | undefined,
) {
  const empty = row.text.trim().length === 0;
  // apps/web: a finished reply with no text says so, unless its run drew a render or an app.
  const text = row.streaming
    ? row.text || "…"
    : empty && !row.embedsResult
      ? m(msg`(empty response)`)
      : row.text;
  const meta = assistantShowsMeta(row);
  const readAloudEnabled = props.readAloudEnabled !== false;
  const speechId = readAloudId(readAloudThreadKey(props), row.messageId);
  const bodyRoot = readAloudEnabled
    ? h.div.onMount(
        ReadAloudRoot({ id: speechId, markdown: row.text }).pipe(
          Mount.map((error) => TimelineRowMessage.FailedReadAloud({ id: speechId, error })),
        ),
      )
    : h.div;
  return h.div
    .attr("data-timeline-row", "assistant")
    .attr("data-timeline-row-id", row.id)
    .class("group min-w-0 px-1 py-0.5")
    .children(
      bodyRoot.children(
        citationSource(
          h,
          row.messageId,
          markdown(h, text, props, {
            findText: true,
            insights: true,
            // A reply with an insight breaks at single newlines, as the server searches it.
            lineBreaks: shouldPreserveAssistantLineBreaks(text),
            ...(row.mediaSizes ? { mediaSizes: row.mediaSizes } : {}),
            ...(row.streaming ? { streaming: true } : {}),
          }),
        ),
      ),
      !meta &&
        row.metaBelow !== true &&
        row.status === "interrupted" &&
        h.div.class("mt-1.5 flex").children(statusBadge(h, row.status)),
      meta && assistantMeta(h, m, row, props, model, locale, false),
    );
}

/** apps/web AssistantMessageMeta: a reply's status, copy, fork, reply and read-aloud row. */
function assistantMeta(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "AssistantMeta" }>["reply"],
  props: TimelineRowProps,
  model: Model,
  locale: string | undefined,
  alwaysVisible: boolean,
) {
  const empty = row.text.trim().length === 0;
  const readAloudEnabled = props.readAloudEnabled !== false;
  const speechId = readAloudId(readAloudThreadKey(props), row.messageId);
  return h.div
    .class(
      alwaysVisible
        ? "mt-0.5 flex items-center gap-2 text-xs tabular-nums"
        : `${hoverActions} mt-1.5 gap-2`,
    )
    .children(
      row.status !== "completed" && statusBadge(h, row.status),
      !empty &&
        copyButton(
          h,
          model,
          row.id,
          // apps/web: a citation copies as its link, a follow-up as its label, a template as its name.
          row.text,
          m(msg("Copy message")),
          m(msg("Copied")),
          "copy",
          true,
        ),
      row.canFork &&
        !props.readOnly &&
        props.noFork !== true &&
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
        !empty &&
        props.environmentId !== undefined &&
        Button(h, {
          variant: "ghost-muted",
          size: "icon-xs",
          onPress: TimelineRowMessage.PressedReply(),
        })
          .attr("aria-label", m(msg("Reply to this response")))
          .attr("title", m(msg("Reply to this response")))
          .children(ThreadIcons.reply(h, 12)),
      !empty &&
        readAloudEnabled &&
        ReadAloudButton(h, {
          key: "read-aloud",
          props: { id: speechId, text: row.text },
        }),
      timestampText(h, m, row.updatedAt, props, locale),
    );
}

/** The thread a reply is read aloud in, as apps/web's route thread key. */
const readAloudThreadKey = (props: Pick<TimelineRowProps, "environmentId" | "threadId">) =>
  `${props.environmentId ?? ""}:${props.threadId}`;

// apps/web loadedToolActivityIconSrcs: icons this page has loaded, so a row the timeline mounts
// again shows its icon at once rather than its glyph until the image loads.
const loadedToolIconSrcs = new Set<string>();

export const RememberToolIcon = Command.make(
  "t3/thread/RememberToolIcon",
  { args: { src: Schema.String, loaded: Schema.Boolean } },
  ({ src, loaded }) =>
    Effect.sync(() => {
      if (loaded) loadedToolIconSrcs.add(src);
      else loadedToolIconSrcs.delete(src);
      return Component.noop;
    }),
);

type IconModel = Pick<Model, "mcpIcons" | "nativeAppIconUrls" | "toolIconLoads">;

const nativeAppKey = (app: ToolActivityNativeAppReference) => JSON.stringify(app);

/** A row's tool icon: the one its provider sent, else T3's for its MCP server (apps/web's chain). */
interface RowToolIcon {
  readonly icon: ToolActivityIcon | undefined;
  readonly mcpServer: string | undefined;
}

/** apps/web toolIconAcceptsTint's inverse: the row draws an icon, not a tinted glyph. */
const hasToolIcon = (icon: RowToolIcon, model: IconModel) =>
  icon.icon !== undefined ||
  (icon.mcpServer !== undefined && model.mcpIcons[icon.mcpServer] !== undefined);

/** apps/web ToolActivityIconView: the image an icon shows in `theme`, or null for the glyph. */
function toolIconSrc(icon: RowToolIcon, theme: "dark" | "light", model: IconModel) {
  const value = icon.icon;
  if (value === undefined) {
    return icon.mcpServer === undefined ? null : (model.mcpIcons[icon.mcpServer] ?? null);
  }
  switch (value._tag) {
    case "website":
      return toolActivityFaviconUrl(value, theme, 32);
    case "themed-logo":
      return theme === "dark" ? (value.logoUrlDark ?? value.logoUrl) : value.logoUrl;
    case "native-app":
      return model.nativeAppIconUrls[nativeAppKey(value.app)] ?? null;
  }
}

/**
 * apps/web ToolActivityImageIcon: the glyph until the image loads, which a hidden copy watches
 * for, then the image; the glyph again if it fails. `muted` dims it as apps/web's does.
 */
function toolIconView(
  h: H,
  icon: RowToolIcon,
  props: Pick<TimelineRowProps, "theme">,
  model: IconModel,
  glyph: () => ReturnType<typeof glyphIcon>,
  muted: boolean,
) {
  const src = toolIconSrc(icon, props.theme, model);
  if (src === null) return glyph();
  const state = model.toolIconLoads[src] ?? (loadedToolIconSrcs.has(src) ? "loaded" : "loading");
  if (state === "failed") return glyph();
  const size = icon.icon?._tag === "native-app" ? "size-5" : "size-4";
  if (state === "loaded") {
    return h.span
      .key(`tool-icon:${src}`)
      .class(
        "inline-block shrink-0 overflow-hidden rounded-xs bg-background",
        size,
        muted ? "dark:opacity-70" : "",
      )
      .children(
        h.img
          .attr("src", src)
          .attr("alt", "")
          .attr("aria-hidden", "true")
          .attr("decoding", "async")
          .attr("referrerpolicy", "no-referrer")
          .class("block size-full object-contain", muted ? "light:brightness-70" : "")
          .on("error", TimelineRowMessage.FailedToolIcon({ src })),
      );
  }
  return h.span
    .class("contents")
    .children(
      glyph(),
      h.img
        .key(`tool-icon-probe:${src}`)
        .attr("src", src)
        .attr("alt", "")
        .attr("aria-hidden", "true")
        .attr("decoding", "async")
        .attr("referrerpolicy", "no-referrer")
        .class("hidden")
        .on("load", TimelineRowMessage.LoadedToolIcon({ src }))
        .on("error", TimelineRowMessage.FailedToolIcon({ src })),
    );
}

const entryToolIcon = (entry: WorkEntry): RowToolIcon => ({
  icon: entry.toolIcon,
  mcpServer: entry.mcpServer,
});

/** apps/web WorkEntryLogRow's icon: a destructive row keeps its glyph. */
function entryIcon(
  h: H,
  entry: WorkEntry,
  props: Pick<TimelineRowProps, "theme">,
  model: IconModel,
  options: { readonly muted: boolean; readonly own: boolean } = { muted: true, own: true },
) {
  if (options.own && entry.destructive === true) return namedGlyph(h, "circle-alert");
  return toolIconView(
    h,
    entryToolIcon(entry),
    props,
    model,
    () => glyphIcon(h, entry),
    options.muted,
  );
}

/** apps/web WorkEntryIcon: the glyph a client-runtime WorkEntryIconName names. */
function namedGlyph(h: H, name: WorkIconName) {
  switch (name) {
    case "pull-request":
      return LucideIcon(h, GitPullRequest, { size: 16 });
    case "bot":
      return ThreadIcons.bot(h, 16);
    case "brain":
      return ThreadIcons.brain(h, 16);
    case "browser":
    case "computer":
      return browserAppIcon(h);
    case "code":
      return LucideIcon(h, Code2, { size: 16 });
    case "device":
      return LucideIcon(h, Smartphone, { size: 16 });
    case "t3-code":
      return Icons.wordmark(h, 10);
    case "check":
      return LucideIcon(h, Check, { size: 16 });
    case "list-todo":
      return ThreadIcons.listTodo(h, 16);
    case "circle-alert":
      return LucideIcon(h, CircleAlert, { size: 16 });
    case "eye":
      return ThreadIcons.eye(h, 16);
    case "globe":
      return ThreadIcons.globe(h, 16);
    case "hammer":
      return LucideIcon(h, Hammer, { size: 16 });
    case "search":
      return Icons.search(h, 16);
    case "message-circle":
      return LucideIcon(h, MessageCircle, { size: 16 });
    case "square-pen":
      return Icons.squarePen(h, 16);
    case "terminal":
      return Icons.terminal(h, 16);
    case "wrench":
      return ThreadIcons.wrench(h, 16);
    case "x":
      return LucideIcon(h, X, { size: 16 });
    case "zap":
      return LucideIcon(h, Zap, { size: 16 });
  }
}

/** apps/web workToneIcon's colour, for a row that isn't a tool call's. */
function toneIconClass(tone: WorkEntry["tone"]) {
  switch (tone) {
    case "thinking":
      return "text-icon-muted";
    case "info":
      return "text-muted-foreground";
    case "error":
      return "text-foreground/92";
    default:
      return "text-icon-muted";
  }
}

function glyphIcon(h: H, entry: WorkEntry) {
  if (entry.icon !== undefined) return namedGlyph(h, entry.icon);
  if (entry.itemType === "reasoning") return ThreadIcons.brain(h, 16);
  if (entry.itemType === "user_input_request" || entry.itemType === "approval_request") {
    return LucideIcon(h, MessageCircle, { size: 16 });
  }
  if (entry.itemType === "todo_list") return ThreadIcons.listTodo(h, 16);
  if (entry.surface !== undefined) return browserAppIcon(h);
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

// A running entry says so in its group's live row, as apps/web's, not in a suffix.
function statusSuffix(h: H, m: M, entry: WorkEntry) {
  if (entry.failed || isThreadActiveStatus(entry.status)) return null;
  if (entry.status === "cancelled" || entry.status === "interrupted") {
    return h.span
      .class("shrink-0 text-[11px] text-muted-foreground")
      .children(m(msg({ context: "tool call status" })`Stopped`));
  }
  return null;
}

// apps/web WorkLogButton / WorkLogLine: a row on its own keeps py-0.5; entries listed in an open
// group sit close (py-0).
const WORK_ROW =
  "group/timeline-row relative w-full min-w-0 rounded-md px-0.5 py-0.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";
const WORK_ROW_TIGHT = WORK_ROW.replace("py-0.5", "py-0");
const WORK_LINE = "flex min-h-6 min-w-0 select-none items-center gap-1.5 text-sm leading-relaxed";
const workIcon = (
  h: H,
  icon: ReturnType<typeof entryIcon>,
  failed: boolean | "destructive" = false,
  tone: WorkEntry["tone"] = "tool",
) =>
  h.span
    .class(
      "flex size-6 shrink-0 items-center justify-center",
      // apps/web's iconWrapperClass: a destructive row in red, a failed one in
      // failedToolIconClassName, else its tone's colour.
      failed === "destructive"
        ? "text-destructive"
        : failed
          ? "text-tool-error-icon/40"
          : toneIconClass(tone),
    )
    .children(icon);

// apps/web BrowserAppIcon, the glyph of a tool that drives a browser or the computer.
const BROWSER_APP_ICON: LucideIconNode = [
  [
    "path",
    { d: "M8.5 19H7.2C4.4 19 3 17.5 3 14.6V7.4C3 4.5 4.5 3 7.4 3h8.2C18.5 3 20 4.5 20 7.4v2.4" },
  ],
  ["circle", { cx: "7.4", cy: "7.2", r: "0.75", fill: "currentColor", stroke: "none" }],
  ["path", { d: "M11.2 7.2h4.3" }],
  ["path", { d: "m12.4 11.4 7.5 2.6-3.4 1.6-1.5 3.6z", fill: "currentColor", stroke: "none" }],
];
const browserAppIcon = (h: H) => LucideIcon(h, BROWSER_APP_ICON, { size: 16, strokeWidth: 1.9 });

/** apps/web TimelineRowTimestamp: shows while its row is hovered or focused, unless `always`. */
function rowTimestamp(
  h: H,
  m: M,
  iso: string,
  props: Pick<TimelineRowProps, "timestampFormat">,
  locale: string | undefined,
  always = false,
) {
  const time = iso === "" ? "" : formatTime(iso, props.timestampFormat, m);
  return (
    time &&
    h.span
      .attr("title", formatChatTimestampTooltip(iso, props.timestampFormat, locale, m))
      .class(
        "me-1 shrink-0 whitespace-nowrap rounded-md text-xs tabular-nums text-muted-foreground",
        always
          ? "static opacity-100"
          : "pointer-events-none absolute opacity-0 group-hover/timeline-row:pointer-events-auto group-hover/timeline-row:static group-hover/timeline-row:opacity-100 group-focus-within/timeline-row:pointer-events-auto group-focus-within/timeline-row:static group-focus-within/timeline-row:opacity-100",
      )
      .children(time)
  );
}

const qaText = (pair: WorkEntry["qa"][number], m: M) =>
  pair.noneSelected ? m(msg("None selected")) : pair.text;

const qaAnswer = (pair: WorkEntry["qa"][number], m: M) =>
  [qaText(pair, m), ...pair.files].filter(Boolean).join(", ");

/** `entry.answer` is English; an empty optional choice reads in the view's language. */
function answerPreview(entry: WorkEntry, m: M): string {
  if (!entry.qa.some((pair) => pair.noneSelected)) return entry.answer;
  const preview =
    entry.qa
      .map((pair) => qaText(pair, m))
      .filter(Boolean)
      .join(" · ") || entry.qa.flatMap((pair) => pair.files).join(", ");
  return preview.replace(/\s+/g, " ").trim();
}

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

// apps/web: Space and Shift+Space scroll focused output rather than type into the composer.
const SCROLL_KEYS = "Space Shift+Space";
const detailPre = (h: H) => h.pre.attr("aria-keyshortcuts", SCROLL_KEYS).class(DETAIL_PRE);

function renderEntryDetail(h: H, m: M, entry: WorkEntry, props: TimelineRowProps, model: Model) {
  const theme = props.theme;
  if (entry.qa.length > 0) {
    return h.div
      .attr("data-thread-find-text", "true")
      .class("space-y-2 pt-1")
      .children(
        entry.qa.map((pair, index) =>
          h.div
            .key(String(index))
            .class("space-y-1")
            .children(
              pair.question &&
                h.p
                  .class("whitespace-pre-wrap text-sm text-muted-foreground")
                  .children(pair.question),
              qaAnswer(pair, m) &&
                h.p
                  .class("ms-3 whitespace-pre-wrap text-sm text-muted-foreground")
                  .children(qaAnswer(pair, m)),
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
  // apps/web V2ItemInspector: a search's pattern when its title leaves it out, then its results.
  if (entry.fileSearch !== undefined) {
    return h.div.class("flex flex-col gap-1.5 py-1").children(
      entry.fileSearch.showPattern &&
        h.div
          .class("font-mono text-(length:--font-size-code,var(--text-2xs)) text-foreground/85")
          .children(entry.fileSearch.pattern),
      FileSearchResults(h, m, {
        pattern: entry.fileSearch.pattern,
        results: entry.fileSearch.results,
        workspaceRoot: props.cwd,
      }),
    );
  }
  if (entry.itemType === "file_search" && entry.failed && entry.output) {
    return h.pre
      .attr("aria-keyshortcuts", SCROLL_KEYS)
      .class(
        "max-h-80 overflow-auto font-mono text-(length:--font-size-code,var(--text-2xs)) whitespace-pre-wrap text-destructive",
      )
      .children(entry.output);
  }
  // apps/web ReasoningTraceEntry: settled reasoning arrives as a preview, its full text on opening.
  if (entry.itemType === "reasoning") {
    const fetched = entry.fetch === null ? undefined : model.details[entry.id];
    const text = fetched?.state === "loaded" ? fetched.output : entry.output;
    return h.div
      .class("flex flex-col gap-1")
      .children(
        text && markdown(h, text, props, { className: "text-[13px] text-muted-foreground" }),
        entry.fetch !== null &&
          (fetched === undefined || fetched.state === "loading"
            ? h.div
                .class("text-xs italic text-muted-foreground")
                .children(m(msg("Loading output…")))
            : fetched.state === "gone"
              ? h.div
                  .class("text-xs italic text-muted-foreground")
                  .children(m(msg("Output is no longer available.")))
              : fetched.state === "failed" &&
                h.div
                  .class("text-xs text-destructive")
                  .children(m(msg`Couldn't load output: ${{ error: fetched.error }}`))),
      );
  }
  // apps/web FetchedToolOutput: a read opens in a code viewer, or names the file it missed.
  const fileRead =
    entry.fetch !== null
      ? (model.details[entry.id]?.fileRead ?? null)
      : workEntryFileRead(entry, props.cwd);
  if (fileRead?._tag === "Excerpt") {
    return FileReadResult(h, m, {
      excerpt: fileRead.excerpt,
      workspaceRoot: props.cwd,
      appearance: theme,
    });
  }
  if (fileRead?._tag === "Missing") {
    return h.p
      .class(
        "font-mono text-(length:--font-size-code,var(--text-2xs)) leading-relaxed whitespace-pre-wrap wrap-anywhere select-text text-destructive",
      )
      .children(fileRead.text);
  }
  if (entry.fetch !== null) {
    const fetched = model.details[entry.id];
    const shown = fetched?.state === "loaded" ? fetched.output : entry.output;
    return h.div
      .class("flex flex-col gap-1 text-xs")
      .children(
        entry.command && detailPre(h).children(`$ ${entry.command}`),
        shown
          ? detailPre(h).children(shown)
          : fetched === undefined || fetched.state === "loading"
            ? h.div.class("italic text-muted-foreground").children(m(msg("Loading output…")))
            : fetched.state === "failed"
              ? h.div
                  .class("text-destructive")
                  .children(m(msg`Couldn't load output: ${{ error: fetched.error }}`))
              : fetched.state === "gone"
                ? h.div
                    .class("italic text-muted-foreground")
                    .children(m(msg("Output is no longer available.")))
                : h.div.class("italic text-muted-foreground").children(m(msg("No output."))),
        entry.savedOutputPath === undefined
          ? null
          : CommandOutputNotice(h, m, entry.savedOutputPath),
      );
  }
  if (entry.itemType === "file_change") {
    return h.div.class("space-y-1").children(
      h.div.class("flex items-center gap-2").children(
        Button(h, {
          variant: "outline",
          size: "xs",
          onPress: TimelineRowMessage.PressedOpenToolDiff({
            itemId: entry.id,
            path: entry.fileName,
          }),
        }).children(m(msg("Open diff"))),
      ),
      h.div.class("max-h-80 overflow-auto rounded-lg border border-border bg-background").onMount(
        MountPierreDiff({
          fileName: entry.fileName,
          diffStr: entry.diffStr,
          oldStr: entry.oldStr,
          newStr: entry.newStr,
          theme,
          diffStyle: "unified",
        }),
      ),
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
  const read = workEntryReadOutput(entry, props.cwd);
  if (read !== null) return detailPre(h).children(read);
  const text = [entry.command ? `$ ${entry.command}` : "", entry.output || entry.detail]
    .filter((part) => part.length > 0)
    .join("\n\n");
  const output = detailPre(h).children(text || m(msg("No output.")));
  return entry.savedOutputPath === undefined
    ? output
    : h.div.class("text-xs").children(output, CommandOutputNotice(h, m, entry.savedOutputPath));
}

function renderEntry(
  h: H,
  m: M,
  entry: WorkEntry,
  props: TimelineRowProps,
  model: Model,
  locale: string | undefined,
  grouped = true,
) {
  const rowClass = grouped ? WORK_ROW_TIGHT : WORK_ROW;
  const hasDetail =
    entryHasDetail(entry) ||
    (entry.action === "read" && workEntryReadOutput(entry, props.cwd) !== null);
  const state = toggle(model, `entry:${entry.id}`, false);
  // apps/web: find reaches into an answered question card, so a match opens it.
  const open =
    state.open ||
    entry.qa.some((pair) => matches(props, pair.question) || matches(props, qaAnswer(pair, m)));
  const read = threadReadOf(entry, props, model, false);
  // apps/web: a thought reads as the start of its text while shut, as Thought once open.
  const thoughtHeading = isThreadActiveStatus(entry.status)
    ? m(msg("Thinking"))
    : m(msg("Thought"));
  const name =
    entry.itemType === "reasoning"
      ? open
        ? thoughtHeading
        : liveThoughtPreview(entry) || thoughtHeading
      : read === null
        ? workEntryLabel(entry, m, props.cwd)
        : threadReadText(m, read);
  // apps/web: an open edit row wraps a cut-off file name, which its panel no longer repeats.
  const wrapsFileName = open && entry.itemType === "file_change";
  const label = h.span
    .class(
      "min-w-0 flex-1 text-left",
      wrapsFileName ? "whitespace-pre-wrap wrap-anywhere" : "truncate",
      // apps/web's headingClass.
      entry.destructive === true
        ? "font-medium text-destructive-foreground"
        : entry.toolLike === false
          ? "text-foreground/80"
          : "text-secondary-label",
    )
    .attr("title", name)
    .attr(
      "dir",
      entry.itemType === "reasoning" && !open
        ? thoughtPreviewDirection(thoughtPreviewSource(entry.output))
        : undefined,
    )
    .children(
      entry.itemType === "reasoning" && !open
        ? thoughtPreview(h, thoughtPreviewSource(entry.output), thoughtHeading, name)
        : // A row that opens on press cannot hold another control, so its title stays text.
          read !== null
          ? threadReadLabel(h, m, read, props, !hasDetail)
          : name,
    );
  const additions =
    entry.itemType === "file_change" &&
    (entry.additions > 0 || entry.deletions > 0) &&
    h.span
      .class("flex shrink-0 items-center gap-1 font-mono text-[11px]")
      .children(
        h.span.class("text-success").children(`+${entry.additions.toLocaleString(localeOf(m))}`),
        h.span.class("text-error").children(`-${entry.deletions.toLocaleString(localeOf(m))}`),
      );
  // apps/web: an answered question reads "question  answer", the answer in full colour.
  const answer =
    entry.answer.length > 0 &&
    h.span
      .attr("dir", "auto")
      // apps/web: the answer reads in full colour while the row is shut.
      .class("min-w-0 truncate", open ? "text-muted-foreground" : "text-foreground")
      .children(answerPreview(entry, m));
  const content = [
    entry.failed
      ? workIcon(
          h,
          entryIcon(h, entry, props, model),
          entry.destructive === true ? "destructive" : true,
        )
          .attr("role", "img")
          .attr("aria-label", m(msg("Tool call failed")))
      : workIcon(h, entryIcon(h, entry, props, model), false, entry.tone),
    answer ? label.class("flex-none max-w-[60%]") : label,
    answer,
    additions,
    statusSuffix(h, m, entry),
    rowTimestamp(h, m, entry.createdAt, props, locale),
    // apps/web: a created thread opens from its entry. The row is no button then, so the
    // action never nests in one.
    entry.createdThread !== undefined &&
      !hasDetail &&
      !props.readOnly &&
      PlainButton(h, {
        onPress: TimelineRowMessage.PressedOpenThread({ threadId: entry.createdThread.threadId }),
      })
        .attr(
          "aria-label",
          entry.createdThread.title !== null
            ? m(msg`Open ${{ title: entry.createdThread.title }}`)
            : m(msg`Open created thread`),
        )
        .class(
          "shrink-0 rounded-sm text-sm text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        )
        .children(m(msg("Open chat"))),
    // apps/web: a failed tool call whose icon can't take the failure's tint ends in a faint X.
    entry.failed &&
      entry.destructive !== true &&
      hasToolIcon(entryToolIcon(entry), model) &&
      h.span
        .attr("aria-hidden", "true")
        .class("flex shrink-0 text-tool-error-icon/40")
        .children(LucideIcon(h, X, { size: 12 })),
    // apps/web TimelineWorkEntryRow: an expandable row ends in a chevron that turns when open,
    // shown on hover, focus, touch, or while open.
    hasDetail &&
      h.span
        .attr("aria-hidden", "true")
        .attr("data-work-chevron", "")
        .class(
          "flex size-4 shrink-0 items-center justify-center",
          open
            ? ""
            : "opacity-0 transition-opacity group-hover/timeline-row:opacity-100 group-focus-within/timeline-row:opacity-100 pointer-coarse:opacity-100",
        )
        .children(
          LucideIcon(h, ChevronRight, { size: 12 }).attr(
            "class",
            `size-3 shrink-0 text-icon-muted opacity-70 transition-transform duration-200${open ? " rotate-90" : ""}`,
          ),
        ),
  ];
  return h.div
    .key(entry.id)
    .class("flex flex-col", grouped ? "min-h-7" : "")
    .children(
      hasDetail
        ? PlainButton(h, { onPress: state.onPress })
            .attr("aria-expanded", open ? "true" : "false")
            .attr(
              "aria-label",
              entry.failed ? m(msg`${{ label: name }}, tool call failed`) : undefined,
            )
            .class(rowClass, "cursor-pointer")
            .children(
              h.span
                .class(wrapsFileName ? WORK_LINE.replace("items-center", "items-start") : WORK_LINE)
                .children(...content),
            )
        : h.div.class(rowClass).children(h.span.class(WORK_LINE).children(...content)),
      hasDetail &&
        open &&
        h.div.class("pb-1 pl-8").children(renderEntryDetail(h, m, entry, props, model)),
    );
}

function renderWorkGroup(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "WorkGroup" }>,
  props: TimelineRowProps,
  model: Model,
  locale: string | undefined,
) {
  const group = renderWorkGroupBody(h, m, row, props, model, locale);
  const strip = viewedImageStrip(h, m, row, props, model);
  return strip === null ? group : h.div.children(group, strip);
}

/** apps/web threadReadLabel's text. */
function threadReadText(m: M, read: ThreadRead & { readonly title: string }) {
  const { status, title } = read;
  return m(
    msg`${select(
      { status },
      {
        inProgress: gtPart`Reading thread “${{ title }}”`,
        completed: gtPart`Read thread “${{ title }}”`,
        failed: gtPart`Failed to read thread “${{ title }}”`,
        declined: gtPart`Declined to read thread “${{ title }}”`,
        stopped: gtPart`Stopped reading thread “${{ title }}”`,
        other: gtPart`Reading thread “${{ title }}”`,
      },
    )}`,
  );
}

/**
 * apps/web ThreadReadLabel: the read thread's title links to it. Only a thread in this
 * environment opens from here, and only from a row that is no button itself.
 */
function threadReadLabel(
  h: H,
  m: M,
  read: ThreadRead & { readonly title: string },
  props: TimelineRowProps,
  linkable: boolean,
) {
  const text = threadReadText(m, read);
  const at = text.indexOf(read.title);
  if (at < 0) return text;
  const dir = textDirection(read.title);
  const title =
    linkable && !props.readOnly && read.environmentId === props.environmentId
      ? PlainButton(h, {
          onPress: TimelineRowMessage.PressedOpenThread({ threadId: read.threadId }),
        })
          .class(
            "min-w-0 cursor-pointer truncate rounded-sm text-foreground underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring",
          )
          .attr("dir", dir)
          .children(read.title)
      : h.span.class("min-w-0 truncate").attr("dir", dir).children(read.title);
  return h.span
    .class("flex min-w-0")
    .children(
      h.span.class("shrink-0").children(text.slice(0, at)),
      title,
      h.span.class("shrink-0").children(text.slice(at + read.title.length)),
    );
}

/** apps/web useThreadReadTarget: the thread an entry read, titled, or null. */
function threadReadOf(entry: WorkEntry, props: TimelineRowProps, model: Model, live: boolean) {
  const read = workEntryThreadRead(entry, props.environmentId ?? GUEST_ENVIRONMENT_ID, live);
  if (read === null) return null;
  const title = model.threadTitles[read.threadId]?.trim() || read.title?.trim() || "";
  return title === "" ? null : { ...read, title };
}

/** apps/web viewedImageAssets: each opened image's asset, in this thread's workspace. */
function viewedImageAssets(row: ThreadRow, props: TimelineRowProps) {
  if (row._tag !== "WorkGroup" || props.environmentId === undefined) return [];
  return (row.viewedImages ?? []).flatMap(({ path, pending }) => {
    const asset = resolveViewedImageAsset(path, {
      threadId: props.threadId,
      workspaceRoot: props.cwd || null,
    });
    return asset === null ? [] : [{ path, pending, asset }];
  });
}

/** apps/web ViewedImagesTimelineRow: the images a group's reads opened, under it. */
function viewedImageStrip(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "WorkGroup" }>,
  props: TimelineRowProps,
  model: Model,
) {
  const images = viewedImageAssets(row, props);
  if (images.length === 0) return null;
  const environmentId = props.environmentId;
  const shown = images.flatMap(({ path, asset }) => {
    const url = model.viewedImageUrls[path];
    if (typeof url !== "string" || environmentId === undefined) return [];
    const { resource } = asset;
    // apps/web assetMediaActionsSource: the file's own name, from its path.
    const filePath =
      resource._tag === "media-file"
        ? resource.path
        : resource._tag === "workspace-file" && props.cwd
          ? `${props.cwd.replace(/[\\/]+$/, "")}/${resource.path}`
          : undefined;
    const fileName =
      filePath === undefined
        ? undefined
        : mediaReferenceFileName(mediaFileReference(filePath, props.cwd || undefined));
    return [
      {
        src: `${url}${asset.srcFragment}`,
        name: asset.alt,
        asset: { environmentId, resource },
        ...(fileName === undefined ? {} : { fileName }),
      },
    ];
  });
  return h.div
    .attr("data-image-gallery", "")
    .class("flex flex-wrap items-start gap-2 px-0.5 pt-2")
    .children(
      images.map(({ path, pending, asset }) => {
        const url = pending ? undefined : model.viewedImageUrls[path];
        if (url === null) {
          return h.span
            .key(path)
            .class(
              "inline-flex items-center gap-1.5 rounded-md border border-border/40 bg-muted/40 px-2 py-1 text-xs text-muted-foreground",
            )
            .children(
              LucideIcon(h, TriangleAlert, { size: 14 }),
              [m(msg("Image unavailable")), asset.alt].filter(Boolean).join(" · "),
            );
        }
        if (url === undefined) {
          return h.span
            .key(path)
            .attr("aria-hidden", "true")
            .class("inline-block h-24 w-32 rounded-lg border border-border/40 bg-muted/60");
        }
        const src = `${url}${asset.srcFragment}`;
        return PlainButton(h, {
          onPress: TimelineRowMessage.PressedViewedImage({
            items: shown.map((item) => ({ ...item, kind: "image" as const, remote: false })),
            index: Math.max(
              0,
              shown.findIndex((item) => item.src === src),
            ),
          }),
        })
          .key(path)
          .attr("aria-label", m(msg`Preview ${{ name: asset.alt }}`))
          .class("cursor-zoom-in rounded-lg")
          .children(
            h.img
              .attr("src", src)
              .attr("alt", asset.alt)
              .attr("loading", "lazy")
              .class(
                "block h-auto max-h-40 w-auto max-w-full rounded-lg border border-border/40 object-contain",
              ),
          );
      }),
    );
}

function renderWorkGroupBody(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "WorkGroup" }>,
  props: TimelineRowProps,
  model: Model,
  locale: string | undefined,
) {
  if (row.live) return renderLiveWorkGroup(h, m, row, props, model, locale);
  const [first] = row.entries;
  if (first !== undefined && row.entries.length === 1) {
    return h.div
      .attr("data-timeline-row", "work")
      .children(renderEntry(h, m, first, props, model, locale, false));
  }
  const state = toggle(model, "group", false);
  const open = state.open;
  const headerIcon = { icon: row.toolIcon, mcpServer: row.mcpServer };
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
        .class(WORK_ROW, "cursor-pointer")
        .children(
          h.span.class(WORK_LINE).children(
            workIcon(
              h,
              toolIconView(
                h,
                headerIcon,
                props,
                model,
                // apps/web: the group's surface, else its summary kind, names the glyph.
                () =>
                  row.surface !== undefined
                    ? browserAppIcon(h)
                    : row.icon !== undefined
                      ? namedGlyph(h, row.icon)
                      : groupIcon(h, row.kind),
                true,
              ),
            ),
            h.span
              .class("min-w-0 flex-1 truncate text-secondary-label")
              .children(workGroupSummary(row, m)),
            first !== undefined && rowTimestamp(h, m, first.createdAt, props, locale),
          ),
        ),
      open &&
        h.div
          .attr("role", "region")
          .attr("aria-label", m(msg("Tool calls")))
          .attr("aria-keyshortcuts", "Space Shift+Space")
          .class(
            "scrollbar-gutter-stable flex max-h-[min(24rem,60vh)] flex-col overflow-y-auto ps-4",
          )
          .children(row.entries.map((entry) => renderEntry(h, m, entry, props, model, locale))),
    );
}

/** apps/web LiveActivityRow: a live line that shimmers, or whose label shines while it runs. */
function liveActivityRow(
  h: H,
  options: {
    readonly icon: () => ReturnType<typeof entryIcon>;
    readonly label: string;
    /** Drawn in place of `label`, such as a thought's inline Markdown preview. */
    readonly labelContent?: () => ReturnType<typeof thoughtPreview>;
    /** The direction of a label the agent wrote. */
    readonly dir?: TextDirection | undefined;
    readonly active: boolean;
    readonly shimmer: boolean;
    /** apps/web LiveActivityContent's `failed`: the icon takes the failure's tint. */
    readonly failed?: boolean;
    /** A failed step whose icon can't take the tint ends in a faint X instead. */
    readonly failureMark?: boolean;
  },
) {
  // apps/web LiveActivityContent draws a WorkLogRow, padded as a row on its own.
  const line = (highlighted: boolean) =>
    h.span.class("block", WORK_ROW).children(
      h.span.class(WORK_LINE).children(
        h.span
          .class(
            "flex size-6 shrink-0 items-center justify-center",
            options.failed === true
              ? "text-tool-error-icon/40"
              : highlighted
                ? "text-foreground"
                : "text-icon-muted",
          )
          .children(options.icon()),
        h.span
          .class(
            "block min-w-0 truncate",
            highlighted ? "text-foreground" : "text-secondary-label",
            options.active && !options.shimmer ? "live-tool-shine relative" : "",
          )
          .attr("dir", options.dir)
          .children(
            options.labelContent?.() ?? options.label,
            // apps/web ActivityShimmerOverlay over the label alone: a sweep moved by transform,
            // where a `background-clip: text` shine repainted the text on every step.
            options.active &&
              !options.shimmer &&
              h.span
                .key("shimmer")
                .attr("aria-hidden", "true")
                .class("live-activity-focus pointer-events-none absolute inset-y-0 select-none")
                .children(
                  h.span
                    .class("live-activity-focus-counter block")
                    .children(
                      h.span
                        .class("live-activity-focus-aligned block truncate text-foreground")
                        .children(options.labelContent?.() ?? options.label),
                    ),
                ),
          ),
        options.failureMark === true &&
          h.span
            .attr("aria-hidden", "true")
            .class("flex shrink-0 text-tool-error-icon/40")
            .children(LucideIcon(h, X, { size: 12 })),
      ),
    );
  // Block, as apps/web's div: an inline box ignores overflow, so the moving shimmer band would
  // spill past the lane and scroll the timeline sideways.
  const holder =
    "relative block min-h-6 w-fit max-w-full min-w-0 overflow-hidden rounded-md text-sm leading-relaxed";
  if (options.active && options.shimmer) {
    return withShimmer(h, holder, (copy) => [line(copy === "shimmer")]);
  }
  const box = h.span.class(holder);
  return (options.active ? box.onMount(ObserveVisibleAnimation({})) : box).children(line(false));
}

/** apps/web ThinkingTimelineRow; while the provider starts, its logo and the step it reports. */
function renderThinking(h: H, m: M, row: Extract<ThreadRow, { _tag: "Thinking" }>) {
  const starting = row.starting;
  const label =
    starting !== undefined
      ? m(starting.label)
      : row.waitingOn !== undefined
        ? waitingOnSubagentsLabel(row.waitingOn, m)
        : (row.preview ?? m(msg("Thinking")));
  return h.div.attr("data-timeline-row", "thinking").children(
    liveActivityRow(h, {
      icon: () =>
        starting !== undefined && starting.driver !== ""
          ? h.span.class("flex opacity-70").children(
              ProviderIcon(h, {
                driver: starting.driver,
                displayName: starting.driver,
                size: 16,
              }),
            )
          : row.waitingOn !== undefined
            ? ThreadIcons.bot(h, 16)
            : ThreadIcons.brain(h, 16),
      label,
      dir: textDirection(label),
      active: true,
      shimmer: true,
    }),
  );
}

/**
 * apps/web LiveWorkEntryTimelineRow: a running group shows its latest entry, live, under the
 * opening of its latest thought; pressing it lists the group's entries.
 */
function renderLiveWorkGroup(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "WorkGroup" }>,
  props: TimelineRowProps,
  model: Model,
  locale: string | undefined,
) {
  const state = toggle(model, "group", false);
  // apps/web's work-live `active`: false once the last step stopped or was declined.
  const active = row.idle !== true;
  const latest =
    (row.runningId === undefined
      ? undefined
      : row.entries.find((entry) => entry.id === row.runningId)) ?? row.entries.at(-1);
  if (latest === undefined) return h.div;
  const thought = row.entries.findLast(
    (entry) => entry.itemType === "reasoning" && entry.output.trim() !== "",
  );
  const thoughtLine = thought !== undefined && !state.open ? liveThoughtPreview(thought) : "";
  const thoughtIsStatus = thoughtLine !== "" && latest === thought;
  const thinking = active ? m(msg("Thinking")) : m(msg("Thought"));
  const read = latest.itemType === "reasoning" ? null : threadReadOf(latest, props, model, active);
  // apps/web: a latest thought reads as its inline Markdown preview.
  const thoughtLabel =
    !thoughtIsStatus && latest.itemType === "reasoning"
      ? () =>
          thoughtPreview(
            h,
            thoughtPreviewSource(latest.output),
            thinking,
            liveThoughtPreview(latest) || thinking,
          )
      : undefined;
  const label = thoughtIsStatus
    ? thinking
    : latest.itemType === "reasoning"
      ? liveThoughtPreview(latest) || thinking
      : read !== null
        ? threadReadText(m, read)
        : liveWorkEntryLabel(latest, m, props.cwd, active, props.windowsHost === true);
  return h.section
    .attr("aria-label", m(msg("Activity")))
    .attr("data-timeline-row", "work")
    .attr("data-live", "true")
    .class("flex flex-col")
    .children(
      PlainButton(h, { onPress: state.onPress })
        .attr("aria-expanded", state.open ? "true" : "false")
        .attr(
          "aria-label",
          latest.failed
            ? m(
                msg`${{ label: `${thoughtLine ? `${thoughtLine} ` : ""}${label}` }}, tool call failed`,
              )
            : undefined,
        )
        .class(
          "group/live-work flex w-full max-w-full cursor-pointer rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
          thoughtLine ? "flex-col items-start" : "min-h-6 items-center",
        )
        .children(
          thoughtLine &&
            h.span
              .class("flex min-h-6 min-w-0 items-start gap-1.5 text-sm leading-relaxed")
              .children(
                workIcon(h, ThreadIcons.brain(h, 16)),
                h.span
                  .class("line-clamp-4 w-fit min-w-0 text-start text-secondary-label")
                  .attr("dir", textDirection(thoughtLine))
                  .children(
                    thoughtPreview(
                      h,
                      escapeAsterisksOutsideMath(thoughtLine),
                      m(msg("Thought")),
                      thoughtLine,
                      "text",
                    ),
                  ),
              ),
          liveActivityRow(h, {
            // apps/web LiveWorkEntryTimelineRow: the step's own icon, even a destructive one's.
            icon: () => entryIcon(h, latest, props, model, { muted: true, own: false }),
            label,
            ...(thoughtLabel
              ? {
                  labelContent: thoughtLabel,
                  dir: thoughtPreviewDirection(thoughtPreviewSource(latest.output)),
                }
              : {}),
            active,
            shimmer: false,
            failed: latest.failed,
            failureMark: latest.failed && hasToolIcon(entryToolIcon(latest), model),
          }),
        ),
      state.open &&
        h.div
          .attr("role", "region")
          .attr("aria-label", m(msg("Tool calls")))
          .attr("aria-keyshortcuts", "Space Shift+Space")
          .class(
            "scrollbar-gutter-stable flex max-h-[min(24rem,60vh)] flex-col overflow-y-auto ps-4",
          )
          .children(row.entries.map((entry) => renderEntry(h, m, entry, props, model, locale))),
    );
}

/** apps/web ProposedPlanCard: long plans fold to a preview; its "…" menu copies, downloads or saves. */
function renderPlan(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "ProposedPlan" }>,
  props: TimelineRowProps,
  model: Model,
) {
  const title = proposedPlanTitle(row.markdown) ?? m(msg("Proposed plan"));
  const canCollapse =
    row.markdown.length > LONG_PLAN_CHARS ||
    row.markdown.split(/\r\n?|\n/).length > LONG_PLAN_LINES;
  const state =
    props.citedPlanOpen === undefined
      ? toggle(model, "plan", false)
      : {
          open: props.citedPlanOpen,
          onPress: TimelineRowMessage.ToggledCitedPlan({ open: !props.citedPlanOpen }),
        };
  // A find hit shows the whole plan, so the match is on screen.
  const collapsed = canCollapse && !state.open && !matches(props, row.markdown);
  const canSave = !props.readOnly && props.guestShareId === null && props.cwd.length > 0;
  const items = [
    {
      value: "copy",
      label: model.copiedId === row.id ? m(msg("Copied!")) : m(msg("Copy to clipboard")),
    },
    { value: "download", label: m(msg("Download as markdown")) },
    { value: "save", label: m(msg("Save to workspace")), disabled: !canSave || model.savingPlan },
  ];
  const body = (source: string) =>
    markdown(h, source, props, { findText: true, mentionKinds: "models" });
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
              .attr("dir", textDirection(title))
              .class("truncate")
              .children(title),
          ),
        Menu.Root(h, {
          key: "plan-actions",
          props: { open: model.planMenuOpen, items, side: "bottom", align: "end" },
          onEmit: Menu.events(h, {
            onOpen: () => TimelineRowMessage.OpenedPlanMenu(),
            onClose: () => TimelineRowMessage.DismissedPlanMenu(),
            onPick: (action) => TimelineRowMessage.PickedPlanAction({ action }),
          }),
          view: (menu) =>
            h.div.class("contents").children(
              Button(h, {
                variant: "outline",
                size: "icon-xs",
                element: menu.trigger({ element: h.button }),
              })
                .attr("aria-label", m(msg("Plan actions")))
                .children(LucideIcon(h, Ellipsis, { size: 16 })),
              Menu.Popup(h, menu).children(
                items.map((item) =>
                  Menu.Item(h, menu, { value: item.value }).key(item.value).children(item.label),
                ),
              ),
            ),
        }),
      ),
      h.div.class("mt-4").children(
        (collapsed ? h.div.onMount(revealOnFindMatch(state.onPress)) : h.div)
          .attr("data-thread-find-fold", collapsed ? "" : undefined)
          .class("relative", collapsed ? "max-h-104 overflow-hidden" : "")
          .children(
            // Only an expanded plan can be cited, as apps/web's.
            collapsed
              ? body(collapsedPlanPreview(row.markdown, PLAN_PREVIEW_LINES, m))
              : citationSource(h, row.id, body(stripDisplayedPlanMarkdown(row.markdown))),
            collapsed &&
              h.div.class(
                "pointer-events-none absolute inset-x-0 bottom-0 h-24 bg-linear-to-t from-card/95 via-card/80 to-transparent",
              ),
          ),
        canCollapse &&
          h.div.class("mt-4 flex justify-center").children(
            Button(h, { variant: "outline", size: "sm", onPress: state.onPress })
              .attr("data-scroll-anchor-ignore", "")
              .children(state.open ? m(msg("Collapse plan")) : m(msg("Expand plan"))),
          ),
      ),
      model.savingPlan &&
        SavePlanToWorkspace(h, {
          key: "save-plan",
          props: {
            markdown: row.markdown,
            threadId: props.threadId,
            cwd: props.cwd,
            initialPath: model.lastPlanPath,
          },
          onEmit: (event) => TimelineRowMessage.ClosedSavePlan({ lastPath: event.lastPath }),
        }),
    );
}

// As apps/web TimelinePendingApprovalRow APPROVAL_PRESENTATION.
const APPROVAL_PRESENTATION: Record<string, { readonly label: Marked; readonly detail: Marked }> = {
  command: {
    label: msg("Command approval"),
    detail: msg({ context: "noun, shell command awaiting approval" })`Command`,
  },
  "file-change": { label: msg("File change approval"), detail: msg("File change") },
  "file-read": { label: msg("File read approval"), detail: msg("File to read") },
  permission: { label: msg("App permission approval"), detail: msg("Permission request") },
  "mcp-elicitation": { label: msg("App access approval"), detail: msg("App access request") },
};

// apps/web ComposerPendingApprovalActions DEFAULT_APPROVAL_OPTIONS.
const DEFAULT_APPROVAL_OPTIONS: ReadonlyArray<{
  readonly decision: typeof ApprovalDecision.Type;
  readonly label: Marked;
}> = [
  {
    decision: "cancel",
    label: msg({ context: "verb, response to an approval request" })`Cancel`,
  },
  {
    decision: "decline",
    label: msg({ context: "verb, response to an approval request" })`Decline`,
  },
  { decision: "acceptForSession", label: msg("Always allow this session") },
  { decision: "accept", label: msg({ context: "verb, response to an approval request" })`Approve` },
];

const isApprovalDecision = Schema.is(ApprovalDecision);

/** apps/web ApprovalText: what an approval runs, with characters a screen would not draw named. */
function approvalText(h: H, m: M, text: string, label: string, className?: string) {
  const { parts, tail, hiddenLength } = approvalTextParts(text);
  const box = (drawn: typeof parts, detail: string, name?: string) =>
    h.code
      .attr("aria-label", name)
      .attr("tabindex", "0")
      .attr("data-approval-detail", detail)
      .attr("aria-keyshortcuts", "Space Shift+Space")
      .class(
        mergeClasses(
          "block max-h-40 min-w-0 overflow-auto whitespace-pre-wrap font-mono text-xs leading-5 text-foreground select-text! wrap-anywhere [scrollbar-width:thin] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
          className,
        ),
      )
      .children(
        drawn.map((part, index) =>
          part.named
            ? h.span
                .key(String(index))
                .class("rounded-xs bg-warning-surface text-warning-foreground")
                .children(part.text)
            : part.text,
        ),
      );
  if (hiddenLength === 0) return box(parts, "complete", label);
  const hidden = hiddenLength.toLocaleString(localeOf(m));
  return [
    box(parts, "cut", label),
    h.span
      .class("block font-sans text-xs text-warning-foreground")
      .children(
        m(
          msg`${plural({ count: hiddenLength }, { one: gtPart`… ${{ hidden }} character in the middle is not shown.`, other: gtPart`… ${{ hidden }} characters in the middle are not shown.` })} The text ends with:`,
        ),
      ),
    box(tail, "end"),
  ];
}

/** apps/web TimelinePendingApprovalRow: a work-log line asking, with the answers under it. */
function renderApproval(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "ApprovalRequest" }>,
  props: TimelineRowProps,
  model: Model,
) {
  const presentation = APPROVAL_PRESENTATION[row.requestKind];
  const label =
    row.pushHooks !== null
      ? PUSH_HOOKS_APPROVAL_LABEL
      : (presentation?.label ?? msg("Approval requested"));
  const canAnswer = row.live && !props.readOnly;
  const options = (
    row.options ??
    DEFAULT_APPROVAL_OPTIONS.map((option) => ({
      ...option,
      label: m(option.label),
      warning: null,
      scope: undefined,
    }))
  ).flatMap((option) =>
    isApprovalDecision(option.decision) ? [{ ...option, decision: option.decision }] : [],
  );
  const primary = options.filter(
    (option) => option.decision === "decline" || option.decision === "accept",
  );
  const more = options.flatMap((option) =>
    option.decision === "decline" ||
    option.decision === "accept" ||
    (option.scope === "project" && props.canRememberApproval !== true)
      ? []
      : [option.scope === "project" ? { ...option, label: m(PROJECT_APPROVAL_LABEL) } : option],
  );
  const decide = (decision: typeof ApprovalDecision.Type) =>
    TimelineRowMessage.PressedApproval({ requestId: row.requestId, decision });
  return h.div
    .attr("role", "group")
    .attr("aria-label", m(label))
    .attr("data-timeline-row", "approval")
    .attr("data-v2-item-type", "approval_request")
    .class(
      "my-1.5 flex min-w-0 flex-col gap-2.5 rounded-xl border border-border/60 bg-card p-3 text-xs",
    )
    .children(
      h.div.class("flex min-w-0 flex-wrap items-start gap-x-2 gap-y-1").children(
        h.div
          .class("flex min-w-0 flex-1 items-start gap-2")
          .children(
            LucideIcon(h, Shield, { size: 16 }).attr(
              "class",
              "mt-0.5 size-4 shrink-0 text-warning",
            ),
            h.div
              .class("flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5")
              .children(
                h.span
                  .class("min-w-0 text-sm font-medium text-foreground wrap-anywhere")
                  .children(m(label)),
                row.appName &&
                  h.span.class("min-w-0 truncate text-muted-foreground").children(row.appName),
              ),
          ),
        row.fullAccessOverride !== null &&
          h.span
            .attr("title", fullAccessOverrideExplanation(row.fullAccessOverride, m))
            .class("ms-auto", inlineButtonClass({ tone: "muted" }))
            .children(m(FULL_ACCESS_OVERRIDE_QUESTION)),
      ),
      h.div
        .class(
          "flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-background px-2.5 py-2",
        )
        .children(
          row.pushHooks !== null
            ? [
                h.span
                  .class("block min-w-0 text-foreground select-text! wrap-anywhere")
                  .children(m(PUSH_HOOKS_APPROVAL_QUESTION)),
                h.dl.class("grid min-w-0 grid-cols-[auto_1fr] gap-x-3 gap-y-0.5").children(
                  pushHooksApprovalRows(row.pushHooks, m).flatMap((detail, index) => [
                    h.dt.key(`t:${index}`).class("text-muted-foreground").children(detail.label),
                    h.dd
                      .key(`d:${index}`)
                      .class("min-w-0 font-mono text-foreground wrap-anywhere")
                      .children(detail.name ? `${detail.name}: ${detail.code}` : detail.code),
                  ]),
                ),
              ]
            : approvalText(
                h,
                m,
                row.prompt || m(presentation?.label ?? msg("Approval requested")),
                m(presentation?.detail ?? msg("Approval requested")),
                row.requestKind === "command" ? undefined : "font-sans text-muted-foreground",
              ),
        ),
      row.reason &&
        h.p.class("text-muted-foreground select-text wrap-anywhere").children(row.reason),
      row.live
        ? props.readOnly
          ? null
          : h.div
              .key("actions")
              .class("flex min-w-0 flex-wrap items-center justify-end gap-2")
              .children(
                ...primary.map((option) =>
                  Button(h, {
                    size: "sm-multiline",
                    variant: option.decision === "accept" ? "default" : "outline",
                    disabled: !canAnswer,
                    onPress: decide(option.decision),
                  })
                    .key(option.decision)
                    .attr("title", option.warning ?? undefined)
                    .attr("aria-description", option.warning ?? undefined)
                    .children(
                      option.warning !== null && LucideIcon(h, TriangleAlert, { size: 12 }),
                      h.span.children(option.label),
                    ),
                ),
                more.length > 0 &&
                  Menu.Root(h, {
                    key: "more-approval-options",
                    props: {
                      open: model.approvalMenuOpen,
                      items: more.map((option) => ({
                        value: option.decision,
                        label: option.label,
                      })),
                      side: "top",
                      align: "end",
                    },
                    onEmit: Menu.events(h, {
                      onOpen: () => TimelineRowMessage.OpenedApprovalMenu(),
                      onClose: () => TimelineRowMessage.DismissedApprovalMenu(),
                      onPick: (value) =>
                        isApprovalDecision(value)
                          ? TimelineRowMessage.PressedApproval({
                              requestId: row.requestId,
                              decision: value,
                            })
                          : undefined,
                    }),
                    view: (menu) =>
                      h.span.class("contents").children(
                        Button(h, {
                          size: "icon-sm",
                          variant: "outline",
                          disabled: !canAnswer,
                          element: menu.trigger({ element: h.button }),
                        })
                          .attr("aria-label", m(msg("More approval options")))
                          .children(LucideIcon(h, Ellipsis, { size: 16 })),
                        Menu.Popup(h, menu, { width: "content" }).children(
                          more.map((option) =>
                            Menu.Item(h, menu, { value: option.decision })
                              .key(option.decision)
                              .attr("title", option.warning ?? undefined)
                              .children(
                                option.warning !== null &&
                                  h.span
                                    .class("text-warning")
                                    .children(LucideIcon(h, TriangleAlert, { size: 12 })),
                                h.span
                                  .class("min-w-0 whitespace-normal wrap-break-word")
                                  .children(option.label),
                              ),
                          ),
                        ),
                      ),
                  }),
              )
        : h.p
            .class("text-warning-foreground")
            .children(m(msg("Provider process is gone. Interrupt or restart the run to respond."))),
    );
}

/** A member's brand, from its machine's providers once they arrive. */
const brandOf = (model: Pick<Model, "subagentBrands">, member: SubagentMember) =>
  model.subagentBrands[member.id] ??
  driverBrand(member.remote === null ? member.driver || null : null);

const SETTLED_SUBAGENT = new Set<OrchestrationV2TurnItemStatus>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

/** A subagent's right-click menu, once `subagentTrigger` opened it. */
const subagentMenu = (h: H, m: M, model: Model) => {
  const menu = model.subagentMenu;
  return menu === null
    ? null
    : SideThreadMenu(h, m, {
        key: `subagent-menu:${menu.target.threadId}:${menu.anchor.x}:${menu.anchor.y}`,
        anchor: menu.anchor,
        onPick: (intent) => TimelineRowMessage.PressedOpenSubagent({ target: menu.target, intent }),
        onClose: () => TimelineRowMessage.DismissedSubagentMenu(),
      });
};

/** apps/web useSideThreadTrigger on a subagent row: the click's intent, and its menu. */
const subagentTrigger = (h: H, target: SubagentTarget) =>
  sideThreadTrigger(
    PlainButton(h),
    (intent) => TimelineRowMessage.PressedOpenSubagent({ target, intent }),
    ({ x, y }) => TimelineRowMessage.RightClickedSubagent({ target, x, y }),
  );

/**
 * apps/web SubagentTimelineLink: one agent, which opens its thread (a remote task's opens on its
 * machine or through the link), with the agent's hover card.
 */
function subagentLink(
  h: H,
  m: M,
  member: SubagentMember,
  props: TimelineRowProps,
  brand: SubagentBrand,
  request?: AgentRequest,
) {
  const settled = SETTLED_SUBAGENT.has(member.status);
  const detail = subagentCardDetail(
    settled ? member.result || member.progress : member.progress || member.result,
  );
  const failed = member.status === "failed";
  const statusLabel = subagentStatusLabel(m, member.status);
  const environmentId = props.environmentId;
  const target: SubagentTarget | null = props.readOnly
    ? null
    : member.childThreadId !== null
      ? { threadId: member.childThreadId, remote: null }
      : member.remote !== null && environmentId !== undefined
        ? {
            threadId: member.remote.threadId,
            remote: {
              environmentId: member.remote.environmentId,
              label: member.remoteLabel ?? "",
              title: member.title,
            },
          }
        : null;
  const attention =
    request === "approval"
      ? m(msg("Needs approval"))
      : request === "user_input"
        ? m(msg("Needs input"))
        : null;
  const ariaStatus = attention ?? statusLabel;
  // apps/web SubagentTimelineLink as a WorkLogRow: avatar, title, then what it is doing.
  const content = [
    h.span.class(WORK_LINE).children(
      h.span.class("flex min-w-0 flex-1 items-center gap-1.5").children(
        h.span
          .attr("aria-hidden", "true")
          .class(
            "flex shrink-0 items-center justify-center",
            // The inset keeps the logo where a centered 16px icon sits in the 24px column.
            brand.showBadge ? "h-6 min-w-6 pl-1" : "size-6",
          )
          .children(
            subagentMark(h, brand, { size: 16, badge: "initials", surface: "var(--background)" }),
          ),
        h.span
          .class("flex min-w-0 flex-1 items-baseline gap-2 text-secondary-label")
          .children(
            h.span
              .class("min-w-0 truncate font-medium text-foreground")
              .attr("dir", textDirection(member.title))
              .children(member.title),
            member.remoteLabel !== null &&
              h.span
                .class("max-w-1/3 truncate text-muted-foreground")
                .children(m(msg`on ${{ environment: member.remoteLabel }}`)),
            attention !== null
              ? h.span.class("shrink-0 text-xs text-warning-foreground").children(attention)
              : detail !== null &&
                  detail !== member.title &&
                  detail !== statusLabel &&
                  h.span
                    .class("min-w-0 flex-1 truncate", failed ? "text-destructive-foreground" : "")
                    .children(detail),
          ),
      ),
      h.span
        .class("flex shrink-0 items-center gap-2 text-xs text-muted-foreground tabular-nums")
        .children(
          AgentElapsed(h, {
            key: `elapsed:${member.id}`,
            props: {
              environmentId: environmentId ?? null,
              status: member.status,
              startedAt: member.startedAt,
              completedAt: member.completedAt,
            },
          }),
          failed
            ? h.span
                .attr("aria-hidden", "true")
                .class("flex text-destructive")
                .children(LucideIcon(h, X, { size: 14 }))
            : member.status === "completed"
              ? h.span
                  .attr("aria-hidden", "true")
                  .class("flex text-success")
                  .children(LucideIcon(h, Check, { size: 14 }))
              : settled || member.status === "idle"
                ? h.span
                    .attr("aria-hidden", "true")
                    .class("flex")
                    .children(LucideIcon(h, CircleStop, { size: 14 }))
                : Spinner(h, { size: 12, tone: "muted", resolve: m }).attr(
                    "aria-label",
                    ariaStatus,
                  ),
        ),
    ),
  ];
  if (target === null) {
    return h.div
      .key(member.id)
      .attr("data-v2-item-type", "subagent")
      .attr("aria-description", ariaStatus)
      .attr("tabindex", "0")
      .class(WORK_ROW, "cursor-default")
      .children(...content);
  }
  const linkClass = [WORK_ROW, "cursor-pointer hover:bg-accent/20"];
  const label = m(msg`Open ${{ title: member.title }}`);
  // The hover card reads the thread's machine; the guest page has none to read.
  if (environmentId === undefined) {
    return subagentTrigger(h, target)
      .key(member.id)
      .attr("data-v2-item-type", "subagent")
      .attr("aria-label", label)
      .attr("aria-description", ariaStatus)
      .class(...linkClass)
      .children(...content);
  }
  // Tooltip.Self, not Tooltip.Trigger: the row and its card hold AgentElapsed, which reads I18n.
  return Tooltip.Self(h, {
    key: `subagent:${member.id}`,
    props: { side: "top", align: "start" },
    view: (tooltip) =>
      h.span.class("contents").children(
        tooltip
          .trigger(subagentTrigger(h, target))
          .attr("data-v2-item-type", "subagent")
          .attr("aria-label", label)
          .attr("aria-description", ariaStatus)
          .class(...linkClass)
          .children(...content),
        Tooltip.Content(h, tooltip, {
          variant: "glass",
          keep: tooltip.kept,
          children: [
            SubagentHoverCard(h, {
              key: `subagent-card:${member.id}`,
              props: { member, environmentId, threadId: props.threadId },
            }),
          ],
        }),
      ),
  });
}

const FOLDED_SCRIPT_MASK = "linear-gradient(to bottom,black calc(100% - 1.75rem),transparent)";

/** apps/web scriptMarkdown: a fence longer than any backtick run in the script. */
function workflowScriptMarkdown(script: string) {
  const longestRun = Math.max(2, ...(script.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  return `${fence}javascript\n${script.trimEnd()}\n${fence}`;
}

/** apps/web SubagentTooltipContent for a workflow agent: its model, status and result. */
function workflowMemberTooltip(
  h: H,
  m: M,
  member: WorkflowMember,
  driver: string | null,
  environmentId: EnvironmentId | null,
) {
  const { modelLabel } = resolveSubagentMetadata({ model: member.model }, m);
  const working = isOrchestrationV2WorkActive(member.status);
  const failed = member.status === "failed";
  const preview = subagentCardPreview(member);
  const icon = (node: LucideIconNode) =>
    LucideIcon(h, node, { size: 12 }).attr("class", "size-3 shrink-0");
  return h.div.class("flex min-w-0 max-w-80 flex-col gap-2 px-1 py-2 text-left").children(
    h.div
      .class("min-w-0 truncate text-xs leading-tight font-medium text-foreground")
      .children(member.title),
    h.div.class("grid gap-1.5 pl-0.5 text-xs text-muted-foreground").children(
      h.div
        .class("flex min-w-0 items-center gap-2")
        .children(
          driver
            ? h.span
                .class("flex shrink-0 opacity-60")
                .children(ProviderIcon(h, { driver, displayName: driver, size: 12 }))
            : icon(Bot),
          h.span
            .class("min-w-0 truncate text-foreground/75")
            .children(member.effort ? `${modelLabel} · ${member.effort}` : modelLabel),
        ),
      h.div.class("flex min-w-0 items-center justify-between gap-4").children(
        h.span
          .class(
            "inline-flex items-center gap-1 rounded-sm font-medium capitalize",
            working
              ? "text-info"
              : failed
                ? "text-error"
                : member.status === "completed"
                  ? "text-success"
                  : "text-muted-foreground",
          )
          .children(
            icon(failed ? CircleX : member.status === "completed" ? Check : CircleDashed),
            subagentStatusText(m, member.status),
          ),
        AgentElapsed(h, {
          key: `tooltip-elapsed:${member.id}`,
          props: {
            environmentId,
            status: member.status,
            startedAt: member.startedAt,
            completedAt: member.completedAt,
          },
        }),
      ),
      preview !== null &&
        h.div
          .class("flex min-w-0 items-center gap-2")
          .children(icon(Terminal), h.span.class("min-w-0 truncate").children(preview)),
    ),
  );
}

/** apps/web WorkflowMemberRow: one agent of the workflow, which opens its thread. */
function workflowMemberRow(
  h: H,
  m: M,
  member: WorkflowMember,
  opening: WorkflowOpening,
  props: TimelineRowProps,
) {
  const threadId = props.readOnly ? null : member.childThreadId;
  const failed = member.status === "failed";
  const className =
    "group/subagent flex w-full min-w-0 items-center gap-2.5 rounded-md px-2 py-1.5 text-left";
  const content = [
    subagentAvatar(h, member, driverBrand(opening.driver), true),
    h.span.class("min-w-0 flex-1").children(
      h.span
        .attr("dir", "auto")
        .class("block truncate text-xs font-medium text-foreground")
        .children(member.title),
      member.detail !== null &&
        h.span
          .attr("dir", "auto")
          .class(
            "block truncate text-2xs leading-relaxed",
            failed ? "text-destructive" : "text-muted-foreground",
          )
          .children(member.detail),
    ),
    member.startedAt !== null &&
      h.span.class("shrink-0 text-xs text-muted-foreground tabular-nums").children(
        AgentElapsed(h, {
          key: `elapsed:${member.id}`,
          props: {
            environmentId: props.environmentId ?? null,
            status: member.status,
            startedAt: member.startedAt,
            completedAt: member.completedAt,
          },
        }),
      ),
    threadId !== null &&
      h.span
        .attr("aria-hidden", "true")
        .class(
          "flex shrink-0 text-muted-foreground/60 transition-colors group-hover/subagent:text-foreground",
        )
        .children(LucideIcon(h, ChevronRight, { size: 14 })),
  ];
  return h.li.key(member.id).children(
    threadId === null
      ? h.div
          .attr("aria-description", member.status)
          .class(className)
          .children(...content)
      : // Tooltip.Self, not Tooltip.Trigger: the row and its card hold AgentElapsed, which reads I18n.
        Tooltip.Self(h, {
          key: `member:${member.id}`,
          props: {},
          view: (tooltip) =>
            h.span.class("contents").children(
              tooltip
                .trigger(subagentTrigger(h, { threadId, remote: null }))
                .attr("aria-label", m(msg`Open ${{ title: member.title }}`))
                .attr("aria-description", member.status)
                .class(
                  className,
                  "cursor-pointer transition-colors hover:bg-accent/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                )
                .children(...content),
              Tooltip.Content(h, tooltip, {
                variant: "glass",
                keep: tooltip.kept,
                children: [
                  workflowMemberTooltip(h, m, member, opening.driver, props.environmentId ?? null),
                ],
              }),
            ),
        }),
  );
}

/**
 * apps/web WorkflowOpeningBlock: a workflow thread's script message drawn as the workflow's plan,
 * with its phases and agents above the script, which folds like a long message.
 */
function renderWorkflowOpening(
  h: H,
  m: M,
  opening: WorkflowOpening,
  props: TimelineRowProps,
  model: Model,
) {
  // apps/web draws agent rows only once the coordinator's provider is known.
  const members = (list: ReadonlyArray<WorkflowMember>) =>
    opening.providerInstanceId === null
      ? []
      : list.map((member) => workflowMemberRow(h, m, member, opening, props));
  const script = toggle(model, "script", false);
  const canFold = model.bodyTall;
  const folded = canFold && !script.open && !matches(props, opening.script);
  return h.section
    .attr("aria-label", m(msg`Workflow started: ${{ title: opening.title }}`))
    .attr("data-workflow-opening", "")
    .class("flex min-w-0 flex-col gap-3 px-1 py-0.5")
    .children(
      h.header.class("flex min-w-0 items-start gap-2").children(
        h.span
          .attr("aria-hidden", "true")
          .class("mt-0.5 flex shrink-0 text-muted-foreground")
          .children(LucideIcon(h, Workflow, { size: 14 })),
        h.div
          .class("flex min-w-0 flex-1 flex-col gap-0.5")
          .children(
            h.p
              .class("text-2xs font-medium text-muted-foreground")
              .children(m(msg("Workflow started"))),
            h.h3
              .attr("data-thread-find-text", "true")
              .class("truncate text-sm font-medium text-foreground")
              .children(opening.title),
            opening.description &&
              h.p
                .attr("data-thread-find-text", "true")
                .class("text-xs text-muted-foreground")
                .children(opening.description),
          ),
        opening.agents &&
          h.span
            .attr("aria-live", "polite")
            .class("shrink-0 text-2xs tabular-nums text-muted-foreground")
            .children(opening.agents),
      ),
      opening.phases.map((phase) =>
        h.section
          .key(`phase:${phase.index}`)
          .attr("aria-label", m(msg`${{ title: phase.title }} phase`))
          .children(
            h.h4
              .class(
                "flex items-baseline gap-2 px-2 pb-0.5 text-2xs font-medium text-muted-foreground",
              )
              .children(
                h.span
                  .attr("dir", "auto")
                  .attr("data-thread-find-text", "true")
                  .class("min-w-0 truncate")
                  .children(phase.title),
                h.span
                  .class("shrink-0 font-normal tabular-nums")
                  .children(`${phase.settledCount}/${phase.members.length}`),
              ),
            h.ul.class("m-0 list-none p-0").children(members(phase.members)),
          ),
      ),
      opening.providerInstanceId !== null &&
        opening.unphasedMembers.length > 0 &&
        h.ul.class("m-0 list-none p-0").children(members(opening.unphasedMembers)),
      subagentMenu(h, m, model),
      h.div.children(
        (folded
          ? h.div.onMount(
              revealOnFindMatch(
                TimelineRowMessage.ToggledItem({ disclosure: "script", open: true }),
              ),
            )
          : h.div
        )
          .attr("data-thread-find-text", "true")
          .attr("data-thread-find-fold", folded ? "" : undefined)
          .class("relative", folded ? "max-h-44 overflow-hidden" : "")
          .attr(
            "style",
            folded
              ? `mask-image:${FOLDED_SCRIPT_MASK};-webkit-mask-image:${FOLDED_SCRIPT_MASK}`
              : "",
          )
          .children(
            h.div
              .onMount(
                MeasureTallEnoughToFold().pipe(
                  Mount.map((tall) => TimelineRowMessage.MeasuredMessageBody({ tall })),
                ),
              )
              .children(
                // apps/web renders the script with no cwd: it names no files of the thread's.
                markdown(
                  h,
                  workflowScriptMarkdown(opening.script),
                  { ...props, cwd: "" },
                  { mentionKinds: "none" },
                ),
              ),
          ),
        canFold &&
          h.div.class("-ms-1").children(
            Button(h, { variant: "ghost-muted", size: "xs", onPress: script.onPress })
              .attr("aria-expanded", script.open ? "true" : "false")
              .attr("data-scroll-anchor-ignore", "")
              .children(script.open ? m(msg("Show less")) : m(msg("Show full script"))),
          ),
      ),
    );
}

/** apps/web WorkDisclosure on the Working row: folds the running turn's work and agents. */
function workDisclosure(
  h: H,
  m: M,
  rowId: string,
  startedAt: string,
  running: number,
  collapsed: boolean,
) {
  return PlainButton(h, {
    onPress: TimelineRowMessage.PressedAgentDisclosure({
      groupId: workDisclosureId(rowId),
      stored: !collapsed,
    }),
  })
    .attr("aria-expanded", collapsed ? "false" : "true")
    .attr("data-scroll-anchor-ignore", "")
    .class(
      "flex min-w-0 cursor-pointer select-none items-center gap-1 rounded-md px-1 text-sm leading-relaxed text-muted-foreground tabular-nums transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
    )
    .children(
      h.span.children(
        WorkingTimer(h, { props: { startedAt, activity: "working" } }),
        collapsed && running > 0 ? ` · ${activeAgentsLabel(m, running)}` : "",
      ),
      h.span
        .attr("aria-hidden", "true")
        .class("flex shrink-0")
        .children(LucideIcon(h, collapsed ? ChevronRight : ChevronDown, { size: 14 })),
    );
}

/**
 * apps/web V2EventTimelineRow for subagents: the agents one provider turn launched, each a line of
 * the work log, less the ones their turn folds away, then the turn's "Show N more" toggle.
 */
function renderSubagent(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "Subagent" }>,
  props: TimelineRowProps,
  model: Model,
) {
  const view = props.subagentView;
  const hidden = new Set(view?.hidden ?? []);
  const members = row.members.filter((member) => !hidden.has(member.id));
  const disclosure = view?.disclosure;
  if (members.length === 0 && disclosure === undefined) return null;
  return h.div.attr("data-timeline-row", "subagent").children(
    members.map((member) =>
      subagentLink(h, m, member, props, brandOf(model, member), view?.requests[member.id]),
    ),
    subagentMenu(h, m, model),
    disclosure !== undefined &&
      PlainButton(h, {
        onPress: TimelineRowMessage.PressedAgentDisclosure({
          groupId: disclosure.groupId,
          stored: !disclosure.expanded,
        }),
      })
        .attr("aria-expanded", disclosure.expanded ? "true" : "false")
        .attr("data-scroll-anchor-ignore", "")
        .class(
          "ms-7 flex min-h-6 cursor-pointer select-none items-center gap-1 rounded-md px-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
        )
        .children(
          disclosure.expanded
            ? m(msg("Show less"))
            : m(msg`Show ${{ count: disclosure.count }} more`),
          h.span
            .attr("aria-hidden", "true")
            .class("flex shrink-0")
            .children(LucideIcon(h, disclosure.expanded ? ChevronUp : ChevronDown, { size: 14 })),
        ),
  );
}

/**
 * apps/web HandoffRequestCard: the card while this thread's request waits, else one line saying
 * how it ended or that it waits in another thread. A viewer who can't act sees it waiting.
 */
function renderHandoffRequest(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "HandoffRequest" }>,
  props: TimelineRowProps,
) {
  const pending = row.pending;
  if (pending !== null && !props.readOnly && props.environmentId !== undefined) {
    return HandoffRequestCard(h, {
      props: {
        environmentId: props.environmentId,
        threadId: pending.threadId,
        itemId: pending.itemId,
        suggestedEnvironmentId: pending.environmentId,
        suggestedProjectId: pending.projectId,
        canAnswer: true,
      },
    });
  }
  const label = pending === null ? row.label : msg("Waiting for the owner");
  const icon = row.icon === "lock" ? Lock : row.icon === "check" ? Check : Minus;
  return h.div
    .attr("data-timeline-row", "handoff-request")
    .attr("data-v2-item-type", "handoff_request")
    .class(WORK_ROW)
    .children(
      h.span
        .class(WORK_LINE)
        .children(
          h.span
            .class("flex size-6 shrink-0 items-center justify-center text-icon-muted")
            .children(LucideIcon(h, icon, { size: 14 })),
          h.span
            .class("min-w-0 flex-1 truncate text-secondary-label")
            .children(`${m(msg("Move this thread"))} · ${m(label)}`),
        ),
    );
}

function renderNotice(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "Notice" }>,
  props: TimelineRowProps,
) {
  // apps/web McpSignInCard: the sign-in that finishes a server an agent added for the user.
  if (row.mcpSignIn?.requested === true) {
    return h.div.attr("data-timeline-row", "notice").children(
      McpSignIn(h, {
        key: `mcp-sign-in:${row.id}`,
        props: {
          ...row.mcpSignIn,
          environmentId: props.environmentId,
          readOnly: props.readOnly,
        },
      }),
    );
  }
  // apps/web SimpleWorkEntryRow for a system notice, with McpSignInAction when it asks for one.
  if (row.inline && row.tone !== "info") {
    return h.div
      .attr("data-timeline-row", "notice")
      .class(WORK_ROW)
      .children(
        h.span.class(WORK_LINE).children(
          h.span
            .class("flex size-6 shrink-0 items-center justify-center text-warning")
            .children(LucideIcon(h, CircleAlert, { size: 14 })),
          h.span
            .class("min-w-0 flex-1 truncate text-warning")
            .attr("title", m(row.message))
            .children(m(row.message)),
          row.mcpSignIn !== null &&
            !props.readOnly &&
            McpSignIn(h, {
              key: `mcp-sign-in:${row.id}`,
              props: {
                ...row.mcpSignIn,
                environmentId: props.environmentId,
                readOnly: props.readOnly,
              },
            }),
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

// apps/web WorkEntryLogRow for a notification; one from a subagent offers "Open subagent".
function renderNotification(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "Notification" }>,
  props: TimelineRowProps,
) {
  const time = formatTime(row.createdAt, props.timestampFormat, m);
  const childThreadId = props.readOnly ? null : row.childThreadId;
  return h.div
    .attr("data-timeline-row", "notification")
    .attr("data-timeline-row-id", row.id)
    .class(WORK_ROW)
    .children(
      h.span.class(WORK_LINE).children(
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
        childThreadId !== null &&
          InlineButton(h, {
            // apps/web opens a subagent where the setting says, though this link has no modifier.
            onPress: TimelineRowMessage.PressedOpenSubagent({
              target: { threadId: childThreadId, remote: null },
              intent: "primary",
            }),
          })
            .attr("aria-label", m(msg("Open subagent thread")))
            .children(m(msg("Open subagent"))),
      ),
    );
}

/** apps/web: the row's title, then its token counts in smaller muted type. */
function compactedCounts(m: M, tokens: { readonly before: string; readonly after: string }) {
  return m(msg`(${{ before: tokens.before }} → ${{ after: tokens.after }} tokens)`);
}

/**
 * apps/web TimelineWorkEntryRow for a provider error: a failed one reads in its tone with the
 * failure under it and its time always shown; a retry in progress or recovered is a plain line.
 */
function renderProviderError(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "ProviderError" }>,
  props: TimelineRowProps,
  locale: string | undefined,
) {
  const failed = row.status === "failed";
  const warning = row.usageLimit && row.status !== "completed";
  if (!failed) {
    return h.div
      .attr("data-timeline-row", "provider-error")
      .attr("data-v2-item-type", "error")
      .class(WORK_ROW)
      .children(
        h.span.class(WORK_LINE).children(
          h.span
            .class(
              "flex size-6 shrink-0 items-center justify-center",
              warning ? "text-warning" : "text-muted-foreground",
            )
            .children(LucideIcon(h, warning ? CircleAlert : Check, { size: 16 })),
          h.span
            .class(
              "min-w-0 flex-1 truncate",
              warning ? "font-medium text-warning-foreground" : "text-foreground/80",
            )
            .attr("title", m(row.message))
            .children(m(row.message)),
          rowTimestamp(h, m, row.createdAt, props, locale),
        ),
      );
  }
  // The reset is in the viewer's zone, named so the time is unambiguous.
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const resetTime =
    row.resetAt === null
      ? null
      : `${formatUpcomingTimestamp(row.resetAt, props.timestampFormat, undefined, timeZone, m)} (${timeZone})`;
  const label = row.usageLimit
    ? resetTime !== null
      ? m(msg`Usage limit reached. Retry after ${{ resetTime }}.`)
      : m(msg`Usage limit reached.`)
    : m(row.message);
  return h.div
    .attr("data-timeline-row", "provider-error")
    .attr("data-v2-item-type", "error")
    .class(WORK_ROW)
    .children(
      h.div
        .class("flex min-h-6 min-w-0 items-start gap-1.5 text-sm leading-relaxed")
        .children(
          h.span
            .class(
              "flex size-6 shrink-0 items-center justify-center",
              row.usageLimit ? "text-warning" : "text-destructive",
            )
            .children(LucideIcon(h, CircleAlert, { size: 16 })),
          h.span
            .class(
              "min-w-0 flex-1 pt-0.5 text-sm font-medium wrap-anywhere",
              row.usageLimit ? "text-warning-foreground" : "text-destructive-foreground",
            )
            .children(label),
          h.span.class("pt-0.5").children(rowTimestamp(h, m, row.createdAt, props, locale, true)),
        ),
      !row.usageLimit &&
        row.detail &&
        h.p
          .class(
            "ms-7.5 whitespace-pre-wrap break-words py-1 text-sm leading-relaxed text-foreground/80",
          )
          .children(row.detail),
      row.verificationUrl !== null &&
        h.div
          .class("ms-7.5 pb-1")
          .children(
            LinkButton(h, { variant: "outline", size: "xs", href: row.verificationUrl }).children(
              m(msg("Verify Google account")),
              LucideIcon(h, ExternalLink, { size: 12 }),
            ),
          ),
      // apps/web's workspace-preparation Retry under the failed row.
      row.retryRunId !== undefined &&
        !props.readOnly &&
        h.div.class("ms-7.5 pb-1").children(retryButton(h, m, row.retryRunId, true)),
    );
}

// apps/web ContextCompactionTimelineRow.
/**
 * apps/web ActivityShimmerOverlay over a live label: a copy of it in the foreground colour, masked
 * to a band that steps across. The holder is the label's own box, which the band is clipped to.
 */
function withShimmer<R>(
  h: H,
  holderClass: string,
  /** Draws the label; `copy` keys the shimmer's copy apart from the label itself. */
  content: (copy: "label" | "shimmer") => View.Children<TimelineRowMessage, R>,
) {
  return h.span
    .class(holderClass)
    .onMount(ObserveVisibleAnimation({}))
    .children(
      ...content("label"),
      h.span
        .key("shimmer")
        .attr("aria-hidden", "true")
        .class("live-activity-focus pointer-events-none absolute inset-y-0 select-none")
        .children(
          h.span
            .class("live-activity-focus-counter block")
            .children(
              h.span
                .class("live-activity-focus-aligned block text-foreground")
                .children(...content("shimmer")),
            ),
        ),
    );
}

function renderCompaction(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "Compaction" }>,
  locale: string | undefined,
) {
  const failed = row.failure !== null;
  const tokens =
    row.before !== null && row.after !== null
      ? { before: formatTokens(row.before, locale), after: formatTokens(row.after, locale) }
      : null;
  const headline = row.title ? m(row.title) : m(msg`Context compacted`);
  const label =
    tokens !== null
      ? `${headline} ${compactedCounts(m, tokens)}`
      : row.title
        ? m(row.title)
        : m(row.label);
  // apps/web WorkLogRow with a wrapped label: aligned with the tool calls around it.
  const line = (highlighted: boolean) =>
    h.div
      .class("group/timeline-row relative w-full min-w-0 rounded-md px-0.5 py-0.5 text-left")
      .children(
        h.div
          .class("flex min-h-6 min-w-0 items-start gap-1.5 text-sm leading-relaxed select-none")
          .children(
            h.div
              .class("flex min-w-0 flex-1 items-baseline gap-1.5")
              .children(
                h.span
                  .class("relative w-6 shrink-0 leading-0")
                  .children(
                    h.span
                      .class("inline-block size-6 overflow-hidden align-[calc(0.5cap_-_0.75rem)]")
                      .children(
                        h.span
                          .class(
                            "flex size-full items-center justify-center",
                            failed
                              ? "text-destructive"
                              : highlighted
                                ? "text-foreground"
                                : "text-icon-muted",
                          )
                          .children(LucideIcon(h, failed ? CircleAlert : Minimize2, { size: 16 })),
                      ),
                  ),
                h.div
                  .class("min-w-0 flex-1 text-secondary-label wrap-anywhere")
                  .children(
                    h.span
                      .class(failed && "text-destructive", highlighted && "text-foreground")
                      .children(
                        tokens !== null
                          ? [
                              headline,
                              " ",
                              h.span
                                .class("ml-1 text-xs text-muted-foreground tabular-nums")
                                .children(withArrow(h, compactedCounts(m, tokens))),
                            ]
                          : label,
                        failed &&
                          h.span
                            .class("opacity-80")
                            .children(" · ", h.span.class("select-text!").children(row.failure)),
                      ),
                  ),
              ),
          ),
      );
  return h.div
    .attr("data-timeline-row", "compaction")
    .attr("data-active", row.active ? "true" : undefined)
    .attr("role", "separator")
    .attr("aria-label", failed ? `${label}: ${row.failure}` : label)
    .class("py-1")
    .children(
      row.active
        ? withShimmer(h, "relative block w-fit max-w-full overflow-hidden", (copy) => [
            line(copy === "shimmer"),
          ])
        : h.div.class("relative w-fit max-w-full overflow-hidden").children(line(false)),
    );
}

/** apps/web draws the "→" of a token count as an inline arrow icon in the running text. */
function withArrow(h: H, text: string) {
  const [before, ...after] = text.split("→");
  return after.length === 0
    ? text
    : [
        before?.trimEnd(),
        h.span
          .class("mx-0.5 inline-block align-[-0.125em]")
          .children(LucideIcon(h, ArrowRight, { size: 12 })),
        after.join("→").trimStart(),
      ];
}

const DIVIDER_ICONS = {
  stop: CircleStop,
  fork: GitFork,
  sideChat: MessagesSquare,
  bot: Bot,
  eraser: Eraser,
  monitorUp: MonitorUp,
  handoff: ArrowRightLeft,
  merged: GitMerge,
} as const;

/** A provider instance a handoff names: its driver's mark and its display name. */
export type DividerInstances = Readonly<
  Record<string, { readonly driver: string; readonly displayName: string }>
>;

// apps/web TimelineSystemDivider: a work-log row, its icon in the work rows' lane.
function renderDivider(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "Divider" }>,
  props: TimelineRowProps,
) {
  const label = m(row.label);
  const detail =
    row.models?.kind === "handoff"
      ? handoffEndpoints(h, row.models, props.modelNames ?? {}, props.providerInstances ?? {})
      : row.detail.length === 0
        ? null
        : row.detailSeparator === false
          ? m(row.detail)
          : `· ${row.detail}`;
  const divider = systemDivider(h, {
    icon: row.icon,
    label,
    detail,
    failed: row.failed === true,
    action:
      row.threadId !== null && !props.readOnly
        ? {
            label: m(row.actionLabel),
            onPress: TimelineRowMessage.PressedOpenThread({ threadId: row.threadId }),
          }
        : null,
  });
  return row.modelSwitch === undefined
    ? divider
    : h.div.children(
        divider,
        h.div
          .class("flex justify-end pe-1 pt-1")
          .children(modelSwitchNote(h, row.modelSwitch, props.modelNames)),
      );
}

/** apps/web useModelSwitchNote: what a message changed, by the catalog's names. */
function modelSwitchNote<Msg>(
  h: Html.H<Msg>,
  models: NonNullable<Extract<ThreadRow, { _tag: "UserMessage" }>["modelSwitch"]>,
  modelNames: Readonly<Record<string, string>> | undefined,
) {
  return h.span
    .class("min-w-0 text-end text-xs text-muted-foreground wrap-break-word")
    .children(dividerModelText(models, modelNames ?? {}));
}

function systemDivider<Msg, R>(
  h: Html.H<Msg>,
  options: {
    readonly icon: keyof typeof DIVIDER_ICONS | "none";
    readonly label: string;
    /** Text, or the endpoint chips a handoff centers beside its label. */
    readonly detail: string | View.Content<Msg, R> | null;
    readonly failed: boolean;
    readonly action: { readonly label: string; readonly onPress: Msg } | null;
  },
) {
  const inline = options.detail !== null && typeof options.detail !== "string";
  const line = h.span
    .class("flex min-h-6 min-w-0 items-start gap-1.5 text-sm leading-relaxed select-none")
    .children(
      h.span
        .class("flex min-w-0 flex-1 items-baseline gap-1.5")
        .children(
          h.span
            .class("relative w-6 shrink-0 leading-0")
            .children(
              h.span
                .class("inline-block size-6 overflow-hidden align-[calc(0.5cap_-_0.75rem)]")
                .children(
                  h.span
                    .class(
                      "flex size-full items-center justify-center",
                      options.failed ? "text-destructive" : "text-icon-muted",
                    )
                    .children(
                      options.icon !== "none" &&
                        LucideIcon(h, DIVIDER_ICONS[options.icon], { size: 16, strokeWidth: 2 }),
                    ),
                ),
            ),
          h.span
            .class("min-w-0 flex-1 text-secondary-label wrap-anywhere")
            .children(
              h.span
                .class(
                  "flex min-w-0 flex-wrap gap-1.5",
                  inline ? "items-center" : "items-baseline",
                  options.failed
                    ? "text-destructive"
                    : options.action !== null
                      ? "group-hover/timeline-row:text-foreground"
                      : "",
                )
                .children(
                  h.span.class("max-w-full shrink-0").children(options.label),
                  options.detail !== null &&
                    options.detail !== "" &&
                    h.span
                      .class("min-w-0 opacity-70", inline ? "inline-flex items-center" : "truncate")
                      .children(options.detail),
                ),
            ),
        ),
    );
  return h.div
    .attr("data-timeline-row", "divider")
    .class("py-1")
    .children(
      options.action === null
        ? h.div.class(WORK_ROW).children(line)
        : PlainButton(h, { onPress: options.action.onPress })
            .attr("aria-label", options.action.label)
            .attr("title", options.action.label)
            .class(WORK_ROW, "cursor-pointer")
            .children(line),
    );
}

type HandoffModels = {
  readonly from: ReadonlyArray<DividerModel>;
  readonly to: DividerModel;
};

/** apps/web HandoffRow's detail: each model it left, then an arrow and the one it went to. */
function handoffEndpoints<Msg>(
  h: Html.H<Msg>,
  models: HandoffModels,
  names: Readonly<Record<string, string>>,
  instances: DividerInstances,
) {
  return h.span.class("inline-flex min-w-0 flex-wrap items-center gap-x-1.5").children(
    models.from.map((endpoint, index) =>
      h.span
        .key(`${endpoint.instanceId}:${endpoint.model}`)
        .class("inline-flex min-w-0 items-center")
        .children(
          handoffEndpoint(h, endpoint, names, instances),
          index < models.from.length - 1 &&
            h.span.attr("aria-hidden", "true").class("ml-0.5").children(","),
        ),
    ),
    h.span
      .key("to")
      .class("inline-flex min-w-0 items-center gap-1.5")
      .children(
        models.from.length > 0 &&
          LucideIcon(h, ArrowRight, { size: 12 }).attr("class", "size-3 shrink-0"),
        handoffEndpoint(h, models.to, names, instances),
      ),
  );
}

/** apps/web HandoffEndpoint: the provider's mark and the model, in the provider's color. */
function handoffEndpoint<Msg>(
  h: Html.H<Msg>,
  endpoint: DividerModel,
  names: Readonly<Record<string, string>>,
  instances: DividerInstances,
) {
  const instance = instances[endpoint.instanceId];
  const displayName = instance?.displayName ?? endpoint.instanceId;
  const driver = instance?.driver ?? endpoint.instanceId;
  const label = endpoint.model ? (names[endpoint.model] ?? endpoint.model) : displayName;
  const color = providerLogoColor(driver);
  return h.span
    .attr("tabindex", "0")
    .attr("title", `${displayName} · ${label}`)
    .attr("data-handoff-endpoint", endpoint.instanceId)
    .class(
      "inline-flex min-w-0 items-center gap-1.5 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    )
    .children(
      ProviderIcon(h, { driver, displayName, size: 14 }),
      h.span
        .class("min-w-0 wrap-anywhere font-medium", color === null ? "text-foreground" : "")
        .style(color === null ? {} : { color })
        .children(label),
    );
}

/** apps/web HandoffRow `pending`: the handoff the next message makes, after the timeline's rows. */
export function pendingHandoffDivider<Msg>(
  h: Html.H<Msg>,
  m: M,
  endpoints: HandoffEndpoints,
  modelNames: Readonly<Record<string, string>>,
  instances: DividerInstances,
) {
  const endpoint = (value: {
    readonly instanceId: string;
    readonly model?: string | undefined;
  }): DividerModel => ({
    model: value.model?.trim() ?? "",
    instanceId: value.instanceId,
    effort: "",
  });
  return systemDivider(h, {
    icon: "handoff",
    label: m(msg("Context handoff pending")),
    detail: handoffEndpoints(
      h,
      { from: endpoints.from.map(endpoint), to: endpoint(endpoints.to) },
      modelNames,
      instances,
    ),
    failed: false,
    action: null,
  });
}

/** apps/web PendingMergeBackRow: a fork's merged context, until the next message takes it along. */
export function pendingMergeBackDivider<Msg>(h: Html.H<Msg>, m: M) {
  return systemDivider<Msg, never>(h, {
    icon: "merged",
    label: m(msg("Context merged back. Your next message will include it.")),
    detail: null,
    failed: false,
    action: null,
  });
}

function renderDividerRow(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "Divider" }>,
  props: TimelineRowProps,
) {
  if (row.workRow === true) return renderInterruptRow(h, m, row, props);
  if (row.retryRunId === undefined || props.readOnly) return renderDivider(h, m, row, props);
  return h.div.children(
    renderDivider(h, m, row, props),
    h.div.class("flex justify-center pb-2").children(retryButton(h, m, row.retryRunId, false)),
  );
}

// apps/web V2LifecycleRow's run_interrupt_result: a WorkLogRow, its stop reason faded after it.
function renderInterruptRow(
  h: H,
  m: M,
  row: Extract<ThreadRow, { _tag: "Divider" }>,
  props: TimelineRowProps,
) {
  const reason = row.detail.trim() === "" ? "" : runStopReasonLabel(row.detail, m);
  return h.div
    .attr("data-timeline-row", "divider")
    .class(WORK_ROW)
    .children(
      h.div
        .class("flex min-h-6 min-w-0 items-center gap-1.5 text-sm leading-relaxed")
        .children(
          h.span
            .class("flex size-6 shrink-0 items-center justify-center text-icon-muted")
            .children(LucideIcon(h, CircleStop, { size: 16, strokeWidth: 2 })),
          h.span
            .class("min-w-0 flex-1 wrap-anywhere text-secondary-label")
            .children(
              m(row.label),
              reason && h.span.class("whitespace-pre-wrap opacity-70").children(` ${reason}`),
            ),
          row.retryRunId !== undefined &&
            !props.readOnly &&
            retryButton(h, m, row.retryRunId, false),
        ),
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
              props: {
                environmentId: props.environmentId ?? null,
                threadId: props.threadId,
                snapshot,
                embedded: true,
              },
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
    ? (snoozeRemainingLabel(row.snoozedUntil, { now: new Date(now).toISOString() }, m) ??
      m(msg({ context: "thread status" })`Snoozed`))
    : row.settledAt
      ? m(msg`Settled ${{ time: formatRelativeTimeLabel(row.settledAt, m, now) }}`)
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
      return renderUserMessage(h, m, row, props, model, locale);
    case "AssistantMessage":
      return renderAssistantMessage(h, m, row, props, model, locale);
    case "AssistantMeta":
      return h.div
        .attr("data-timeline-row", "assistant-meta")
        .attr("data-timeline-row-id", row.id)
        .class("px-1")
        .children(assistantMeta(h, m, row.reply, props, model, locale, true));
    case "SentMessage":
      return (
        h.div
          .attr("data-timeline-row", "assistant")
          .attr("data-timeline-row-id", row.id)
          .class("min-w-0 px-1 py-0.5")
          // Sent messages have no message id; citations name their turn item instead.
          .children(
            citationSource(
              h,
              row.id,
              markdown(h, row.text, props, {
                findText: true,
                lineBreaks: shouldPreserveAssistantLineBreaks(row.text),
              }),
            ),
          )
      );
    case "HomeWidget":
      // apps/web HomeWidgetTimelineRow: only the phone app can place the widget.
      return h.div
        .attr("data-timeline-row", "home-widget")
        .class(
          "mx-1 flex items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5 text-sm",
        )
        .children(
          h.span
            .class("flex shrink-0 text-muted-foreground")
            .children(LucideIcon(h, LayoutGrid, { size: 16 })),
          h.div
            .class("min-w-0")
            .children(
              h.p.class("font-medium").children(m(msg("Home Screen widget"))),
              h.p
                .class("text-xs text-muted-foreground")
                .children(
                  m(
                    msg(
                      "Home Screen widgets aren't supported on this platform. The next version of the T3 Code phone app can add this widget.",
                    ),
                  ),
                ),
            ),
        );
    case "WorkGroup":
      return renderWorkGroup(h, m, row, props, model, locale);
    case "ProposedPlan":
      return renderPlan(h, m, row, props, model);
    case "ApprovalRequest":
      return renderApproval(h, m, row, props, model);
    case "ProviderError":
      return renderProviderError(h, m, row, props, locale);
    case "Subagent":
      return renderSubagent(h, m, row, props, model);
    case "HandoffRequest":
      return renderHandoffRequest(h, m, row, props);
    case "Notice":
      return renderNotice(h, m, row, props);
    case "Notification":
      return renderNotification(h, m, row, props);
    case "Compaction":
      return renderCompaction(h, m, row, locale);
    case "Divider":
      return renderDividerRow(h, m, row, props);
    case "HtmlRender":
      // apps/web HtmlRenderTimelineRow.
      return (
        h.div
          .attr("data-timeline-row", "html-render")
          // A quote from the page jumps to the page: its text sits in the frame, out of reach.
          .attr("data-assistant-citation-source", row.id)
          .attr("aria-label", row.title)
          .class("min-w-0 px-1")
          .children(
            HtmlRenderFrame(h, {
              key: row.attachmentId,
              props: {
                src:
                  props.guestShareId === null
                    ? ""
                    : `${GUEST_RENDER_ROUTE}?${GUEST_SHARE_PARAM}=${encodeURIComponent(props.guestShareId)}&item=${encodeURIComponent(row.id)}`,
                attachmentId: row.attachmentId,
                title: row.title,
                height: row.height,
                theme: props.theme,
                ...(props.guestShareId === null && props.environmentId !== undefined
                  ? { environmentId: props.environmentId }
                  : {}),
                ...(props.readOnly || props.htmlRenderSelection === undefined
                  ? {}
                  : { selection: props.htmlRenderSelection }),
              },
              onEmit: (event) =>
                event._tag === "SelectedText"
                  ? TimelineRowMessage.SelectedHtmlRenderText({
                      text: event.text,
                      action: event.action,
                    })
                  : TimelineRowMessage.ChangedAppFullscreen({ fullscreen: event.fullscreen }),
            }),
          )
      );
    case "McpApp":
      if (props.readOnly) {
        return Card.Root(h, { tone: "muted" })
          .attr("data-timeline-row", "mcp-app")
          .class("px-3 py-2 text-xs")
          .children(m(msg`The ${{ server: row.server }} app opens in T3 Code.`));
      }
      // apps/web McpAppTimelineRow.
      return h.div
        .attr("data-timeline-row", "mcp-app")
        .attr("aria-label", `${row.server} app`)
        .class("min-w-0 px-1")
        .children(
          // The mount sizes and, when the app asks, frames this box; it carries no class of its own.
          h.div.onMount(
            MountMcpApp({
              ...(props.environmentId === undefined ? {} : { environmentId: props.environmentId }),
              threadId: row.threadId,
              conversationThreadId: props.threadId,
              itemId: row.itemId,
              revision: row.revision,
              appJson: row.appJson,
              locale: locale ?? "",
              theme: props.theme,
              onScreen: props.onScreen !== false,
              awaitingUser: props.awaitingUser === true,
            }).pipe(Mount.map((event) => TimelineRowMessage.EmittedMcpApp({ event }))),
          ),
        );
    case "SecretRequest":
      return SecretRequestCard(h, {
        props: {
          ...readOnlyRequest(row, props),
          ...(props.environmentId === undefined || props.guestShareId !== null
            ? {}
            : { environmentId: props.environmentId }),
        },
      });
    case "FeedbackRequest":
      return FeedbackRequestCard(h, { props: { ...row, canAnswer: !props.readOnly } });
    case "LinkRequest":
      return LinkRequestCard(h, {
        props: {
          ...readOnlyRequest(row, props),
          ...(props.environmentId === undefined || props.guestShareId !== null
            ? {}
            : { environmentId: props.environmentId }),
        },
      });
    case "Working":
      // apps/web WorkingTimelineRow: a ruled row heading the running turn.
      return h.div
        .attr("data-timeline-row", "working")
        .attr("aria-live", "polite")
        .class("border-b border-border/60 pb-2 pt-1 select-none")
        .children(
          h.div
            .class(
              "flex min-w-0 gap-2 text-sm leading-relaxed text-muted-foreground tabular-nums",
              row.agents === undefined ? "h-6 items-baseline px-1" : "min-h-6 items-center",
            )
            .children(
              // apps/web WorkDisclosure: a turn that launched agents can fold its work away.
              row.agents !== undefined
                ? workDisclosure(
                    h,
                    m,
                    row.id,
                    row.startedAt,
                    row.agents,
                    props.workCollapsed === true,
                  )
                : // apps/web shimmers the label while a worktree is set up or history compacts.
                  row.preparing === true || row.compacting
                  ? withShimmer(
                      h,
                      "relative shrink-0 overflow-hidden whitespace-nowrap",
                      (copy) => [
                        row.preparing === true
                          ? m(msg("Setting up worktree…"))
                          : h.span.class("inline-flex items-center gap-1.5").children(
                              LucideIcon(h, Minimize2, { size: 12 }),
                              WorkingTimer(h, {
                                key: copy,
                                props: { startedAt: row.startedAt, activity: "compacting" },
                              }),
                            ),
                      ],
                    )
                  : h.span.class("relative shrink-0 overflow-hidden whitespace-nowrap").children(
                      WorkingTimer(h, {
                        props: { startedAt: row.startedAt, activity: "working" },
                      }),
                    ),
              row.backgroundSetup !== undefined &&
                !props.readOnly &&
                backgroundSetupChip(h, m, row.backgroundSetup, props, model),
            ),
        );
    case "WorktreeSetup":
      return h.div.attr("data-timeline-row", "worktree-setup").children(
        WorktreeSetupCard(h, {
          key: row.id,
          props: {
            environmentId: props.environmentId ?? null,
            threadId: props.threadId,
            snapshot: row.snapshot,
            embedded: row.embedded,
            projectRoot: props.cwd,
          },
          onEmit: (event) =>
            props.readOnly
              ? undefined
              : TimelineRowMessage.RequestedOpenSetupTerminal({ terminalId: event.terminalId }),
        }),
      );
    case "Status":
      return renderStatus(h, m, row, props);
    case "Thinking":
      return renderThinking(h, m, row);
    case "TurnFold":
    case "AttemptFold":
      return null;
  }
}

/**
 * One timeline row as its own component. A parent re-render skips a child whose props are
 * unchanged, and the projection keeps unchanged rows by identity, so a streamed token repaints
 * only the row it lands in. Its open sections, copy feedback and rewind prompt live here too.
 */
/** True when a row needs any of TimelineRowCore's 9 queries; most rows skip them entirely. */
export const needsTimelineRowQueries = (row: ThreadRow): boolean =>
  row._tag === "WorkGroup" ||
  row._tag === "Subagent" ||
  (row._tag === "UserMessage" &&
    (row.rewind?.repositoriesFrom !== undefined ||
      (row.attribution === "automation" && row.scheduledTaskId !== undefined)));

const EMPTY_ROW_DETAILS: Readonly<Record<string, EntryDetail>> = {};
const EMPTY_STRING_MAP: Readonly<Record<string, string>> = {};
const EMPTY_NULLABLE_STRING_MAP: Readonly<Record<string, string | null>> = {};
const EMPTY_SUBAGENT_BRANDS: Readonly<Record<string, SubagentBrand>> = {};

const initialTimelineRowModel = () => ({
  expanded: {},
  toolIconLoads: {},
  copiedId: null,
  confirmingRewind: false,
  planMenuOpen: false,
  approvalMenuOpen: false,
  savingPlan: false,
  lastPlanPath: "",
  bodyTall: false,
  chipPopover: null,
  subagentMenu: null,
});

const SimpleTimelineRowDef = Html.component({
  name: "TimelineRow",
  props: TimelineRowProps,
  model: TimelineRowModel,
  message: TimelineRowMessage,
  events: TimelineRowEvents,
  reads: { i18n: I18n },
  restore: false,
});

type TimelineRowStep = Component.Update<
  typeof TimelineRowModel.Type,
  TimelineRowMessage,
  typeof TimelineRowEvents.Type,
  TimelineRowProps
> & {
  readonly reads: { readonly i18n: { readonly locale: string } };
};

const defineCommonUpdate = <
  H extends {
    readonly [
      K in Exclude<TimelineRowMessage["_tag"], "PressedOpenSubagent" | "RightClickedSubagent">
    ]: ($: TimelineRowStep, msg: Extract<TimelineRowMessage, { readonly _tag: K }>) => unknown;
  },
>(
  handlers: H,
): H => handlers;

const timelineRowCommonUpdate = defineCommonUpdate({
  DismissedSubagentMenu: ($) => $.evolve({ subagentMenu: null }),
  ToggledItem: ($, { disclosure, open }) =>
    $.evolve({ expanded: (map) => ({ ...map, [disclosure]: open }) }).emit(
      TimelineRowEvents.ToggledDisclosure(),
    ),
  EmittedMarkdown: ($, { event }) => {
    switch (event._tag) {
      case "RequestedOpenFile":
        return $.emit(TimelineRowEvents.RequestedOpenFile({ ...event, rowId: $.props.row.id }));
      case "RequestedPreviewMedia":
        return $.emit(TimelineRowEvents.RequestedPreviewMedia({ ...event, rowId: $.props.row.id }));
      case "RequestedOpenInEditor":
        return $.emit(TimelineRowEvents.RequestedOpenInEditor(event));
      case "RequestedRevealFile":
        return $.emit(TimelineRowEvents.RequestedRevealFile(event));
      case "RequestedRunInTerminal":
        return $.emit(TimelineRowEvents.RequestedRunInTerminal(event));
      case "RequestedUseArtifactTemplate":
        return $.emit(TimelineRowEvents.RequestedUseArtifactTemplate(event));
      case "RequestedFileDrag":
        return $.emit(TimelineRowEvents.RequestedFileDrag(event));
      case "RequestedOpenChangeRequest":
        return $.emit(TimelineRowEvents.RequestedOpenChangeRequest(event));
      // Chat markdown doesn't turn on editable task lists.
      case "ToggledTask":
        return $;
      case "RequestedOpenInBrowser":
        return $.emit(TimelineRowEvents.RequestedOpenInBrowser(event));
      case "RequestedOpenInDiff":
        return $.emit(TimelineRowEvents.RequestedOpenInDiff(event));
      case "PressedContextChip": {
        const row = $.props.row;
        const chip =
          row._tag === "UserMessage"
            ? row.context.find((candidate) => candidate.id === event.contextId)
            : undefined;
        if (row._tag !== "UserMessage" || chip === undefined) return $;
        if (chip.kind === "preview-annotation" || reviewOf(chip) !== null) {
          return $.evolve({
            chipPopover: { contextId: event.contextId, anchorId: event.anchorId },
          });
        }
        if (chip.kind === "thread" && chip.threadId !== null) {
          return $.emit(TimelineRowEvents.RequestedOpenThread({ threadId: chip.threadId }));
        }
        const pullRequest = chip.review?.pullRequest;
        if (pullRequest !== undefined) {
          return $.emit(TimelineRowEvents.RequestedOpenChangeRequest({ url: pullRequest.url }));
        }
        const attachmentId = chip.attachmentId;
        if (attachmentId === null) return $;
        const index = row.images.findIndex((image) => image.attachmentId === attachmentId);
        if (chip.kind === "image") {
          return index < 0
            ? $
            : $.run(
                ExpandImages.make({
                  images: row.images,
                  index,
                  guestShareId: $.props.guestShareId,
                  ...attachToOf($.props),
                }),
              );
        }
        const image = index < 0 ? undefined : row.images[index];
        // A file record can bind a generic-MIME photo that the image grid shows, as apps/web.
        const file =
          row.attachments.find((candidate) => candidate.attachmentId === attachmentId) ??
          (image === undefined
            ? undefined
            : {
                name: image.name,
                mimeType:
                  imageMimeType({ name: image.name, mimeType: "" }) ?? "application/octet-stream",
                sizeBytes: image.sizeBytes,
                media: "file" as const,
              });
        if (file === undefined) return $;
        return file.media === "video"
          ? $.run(
              ExpandImages.make({
                images: [{ attachmentId, name: file.name, sizeBytes: 0 }],
                index: 0,
                kind: "video",
                guestShareId: $.props.guestShareId,
                ...attachToOf($.props),
                ...videoAssetOf($.props, attachmentId, file.name),
              }),
            )
          : // apps/web's onFileOpen: a sent file previews in the right panel; the guest page has none.
            $.props.guestShareId === null
            ? $.emit(
                TimelineRowEvents.RequestedOpenAttachment({
                  attachment: {
                    attachmentId,
                    name: file.name,
                    mimeType: file.mimeType,
                    sizeBytes: file.sizeBytes,
                  },
                }),
              )
            : $.run(
                OpenAttachment.make({
                  attachmentId,
                  name: file.name,
                  download: false,
                  guestShareId: $.props.guestShareId,
                }).pipe(
                  Command.map((opened) =>
                    TimelineRowMessage.SettledAttachment({
                      name: file.name,
                      download: false,
                      opened,
                    }),
                  ),
                ),
              );
      }
    }
  },
  MeasuredMessageBody: ($, { tall }) =>
    $.model.bodyTall === tall ? $ : $.evolve({ bodyTall: tall }),
  ClosedChipPopover: ($) => $.evolve({ chipPopover: null }),
  PressedFileQuote: ($, { contextId }) =>
    $.evolve({
      chipPopover: { contextId, anchorId: fileQuoteAnchorId($.props.row.id, contextId) },
    }),
  PressedOpenAutomation: ($, { taskId }) =>
    $.emit(TimelineRowEvents.RequestedOpenAutomation({ taskId })),
  EmittedMcpApp: ($, { event }) =>
    event._tag === "RequestedSendMessage"
      ? $.emit(TimelineRowEvents.RequestedSendAppMessage({ text: event.text }))
      : $.emit(
          TimelineRowEvents.ChangedAppFullscreen({
            rowId: $.props.row.id,
            fullscreen: event.fullscreen,
          }),
        ),
  PressedViewedImage: ($, gallery) =>
    $.run(ShowLightbox.make({ ...gallery, ...attachToOf($.props) })),
  LoadedToolIcon: ($, { src }) =>
    $.evolve({ toolIconLoads: (loads) => ({ ...loads, [src]: "loaded" as const }) }).run(
      RememberToolIcon.make({ src, loaded: true }),
    ),
  FailedToolIcon: ($, { src }) =>
    $.evolve({ toolIconLoads: (loads) => ({ ...loads, [src]: "failed" as const }) }).run(
      RememberToolIcon.make({ src, loaded: false }),
    ),
  ChangedAppFullscreen: ($, { fullscreen }) =>
    $.emit(TimelineRowEvents.ChangedAppFullscreen({ rowId: $.props.row.id, fullscreen })),
  SelectedHtmlRenderText: ($, { text, action }) =>
    $.props.environmentId === undefined
      ? $
      : $.emit(
          TimelineRowEvents.SelectedHtmlRenderText({
            citation: htmlRenderCitation(
              { environmentId: $.props.environmentId, threadId: $.props.threadId },
              $.props.row.id,
              text,
            ),
            action,
          }),
        ),
  FailedReadAloud: ($, { id, error }) =>
    $.send(Toast.Owner, readAloudJumpFailed(messagesFor($.reads.i18n.locale), id, error)),
  PressedCopy: ($, { id, text, kind, renderDirectives }) => {
    // apps/web's MessageCopyButton: a sent message's copy carries its records beside the text.
    const row = $.props.row;
    const fragment =
      row._tag === "UserMessage" && id === row.id && row.records !== undefined
        ? encodeComposerContextFragment({
            version: 1,
            source: {
              environmentId: $.props.environmentId ?? GUEST_ENVIRONMENT_ID,
              threadId: $.props.threadId,
              messageId: MessageId.make(row.messageId),
            },
            records: [...row.records],
          })
        : null;
    return $.run(
      CopyText.make({
        id,
        text,
        kind,
        ...(fragment === null ? {} : { fragment }),
        ...(renderDirectives === true ? { renderDirectives: true } : {}),
      }),
    );
  },
  SucceededCopyText: ($, { id }) =>
    $.evolve({ copiedId: id }).run(WaitBeforeCopyReset.make({ id })),
  FailedCopyText: ($, { kind, message }) => {
    const m = messagesFor($.reads.i18n.locale);
    return $.send(
      Toast.Owner,
      Toast.add({
        id: `copy:${$.props.row.id}`,
        variant: "error",
        title: kind === "plan" ? m(msg`Could not copy plan`) : m(msg("Failed to copy")),
        description: message,
      }),
    );
  },
  ElapsedCopyFeedback: ($, { id }) => ($.model.copiedId === id ? $.evolve({ copiedId: null }) : $),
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
        messageId: row.messageId,
      }),
    );
  },
  PressedFork: ($, { runId }) => $.emit(TimelineRowEvents.RequestedFork({ runId })),
  PressedOpenToolDiff: ($, { itemId, path }) =>
    $.emit(TimelineRowEvents.RequestedToolCallDiff({ itemId, path })),
  PressedReply: ($) => {
    const row =
      $.props.row._tag === "AssistantMeta"
        ? $.props.row.reply
        : $.props.row._tag === "AssistantMessage"
          ? $.props.row
          : null;
    const environmentId = $.props.environmentId;
    const opening = row === null ? null : responseOpening(row.text);
    if (row === null || environmentId === undefined || opening === null) return $;
    return $.emit(
      TimelineRowEvents.RequestedReply({
        citation: {
          version: 1,
          environmentId,
          threadId: $.props.threadId,
          messageId: MessageId.make(row.messageId),
          ...opening,
        },
        itemId: TurnItemId.make(row.id),
        subagents: row.replySubagents ?? [],
      }),
    );
  },
  OpenedPlanMenu: ($) => $.evolve({ planMenuOpen: true }),
  DismissedPlanMenu: ($) => $.evolve({ planMenuOpen: false }),
  PickedPlanAction: ($, { action }) => {
    const row = $.props.row;
    const step = $.evolve({ planMenuOpen: false });
    if (row._tag !== "ProposedPlan") return step;
    switch (action) {
      case "copy":
        return step.run(
          CopyText.make({ id: row.id, text: planExportMarkdown(row.markdown), kind: "plan" }),
        );
      case "download":
        return step.run(DownloadPlan.make({ markdown: row.markdown }));
      case "save":
        return step.evolve({ savingPlan: true });
      default:
        return step;
    }
  },
  ClosedSavePlan: ($, { lastPath }) => $.evolve({ savingPlan: false, lastPlanPath: lastPath }),
  OpenedApprovalMenu: ($) => $.evolve({ approvalMenuOpen: true }),
  DismissedApprovalMenu: ($) => $.evolve({ approvalMenuOpen: false }),
  PressedApproval: ($, { requestId, decision }) =>
    $.evolve({ approvalMenuOpen: false }).emit(
      TimelineRowEvents.DecidedApproval({ requestId, decision }),
    ),
  PressedImage: ($, { attachmentId }) => {
    const images = $.props.row._tag === "UserMessage" ? $.props.row.images : [];
    const index = images.findIndex((image) => image.attachmentId === attachmentId);
    return index < 0
      ? $
      : $.run(
          ExpandImages.make({
            images,
            index,
            guestShareId: $.props.guestShareId,
            ...attachToOf($.props),
          }),
        );
  },
  PressedVideo: ($, { attachmentId, name }) =>
    $.run(
      ExpandImages.make({
        images: [{ attachmentId, name, sizeBytes: 0 }],
        index: 0,
        kind: "video",
        guestShareId: $.props.guestShareId,
        ...attachToOf($.props),
        ...videoAssetOf($.props, attachmentId, name),
      }),
    ),
  PressedAttachment: ($, { attachmentId, name, download }) => {
    // apps/web previews a sent file in the right panel; the guest page has none.
    const file =
      $.props.row._tag === "UserMessage"
        ? $.props.row.attachments.find((entry) => entry.attachmentId === attachmentId)
        : undefined;
    if (!download && $.props.guestShareId === null && file !== undefined) {
      const { mimeType, sizeBytes } = file;
      return $.emit(
        TimelineRowEvents.RequestedOpenAttachment({
          attachment: { attachmentId, name, mimeType, sizeBytes },
        }),
      );
    }
    return $.run(
      OpenAttachment.make({
        attachmentId,
        name,
        download,
        guestShareId: $.props.guestShareId,
      }).pipe(
        Command.map((opened) => TimelineRowMessage.SettledAttachment({ name, download, opened })),
      ),
    );
  },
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
  PressedAgentDisclosure: ($, { groupId, stored }) =>
    $.emit(TimelineRowEvents.ToggledAgentDisclosure({ groupId, stored })),
  PressedOpenThread: ($, { threadId }) =>
    $.emit(TimelineRowEvents.RequestedOpenThread({ threadId })),
  PressedStatusAction: ($, { action }) =>
    $.emit(TimelineRowEvents.RequestedStatusAction({ action })),
  PressedRetryWorkspacePreparation: ($, { runId }) =>
    $.emit(TimelineRowEvents.RequestedRetryWorkspacePreparation({ runId })),
  RequestedOpenSetupTerminal: ($, { terminalId }) =>
    $.emit(TimelineRowEvents.RequestedOpenSetupTerminal({ terminalId })),
});

/** Lightweight TimelineRow with zero query slots for non-querying row variants. */
export const SimpleTimelineRowCore = SimpleTimelineRowDef.make({
  init: initialTimelineRowModel,
  update: {
    ...timelineRowCommonUpdate,
    PressedOpenSubagent: ($, { target, intent }) =>
      target.remote === null
        ? $.emit(TimelineRowEvents.RequestedOpenThread({ threadId: target.threadId, intent }))
        : $,
    RightClickedSubagent: ($, { target, x, y }) =>
      $.evolve({
        subagentMenu: {
          target,
          anchor: { x, y, panel: $.props.inPopout !== true && target.remote === null },
        },
      }),
  },
  view: (h, model) =>
    renderRow(
      h,
      messagesFor(h.reads.i18n.locale),
      h.props,
      {
        ...model,
        details: EMPTY_ROW_DETAILS,
        taskTitle: null,
        taskFolderIsProject: null,
        threadTitles: EMPTY_STRING_MAP,
        viewedImageUrls: EMPTY_NULLABLE_STRING_MAP,
        subagentBrands: EMPTY_SUBAGENT_BRANDS,
        mcpIcons: NO_MCP_ICONS,
        nativeAppIconUrls: NO_NATIVE_APP_ICONS,
      },
      h.reads.i18n.locale,
    ) ?? h.div,
});

export const TimelineRowCore = Html.component({
  name: "TimelineRow",
  props: TimelineRowProps,
  model: TimelineRowModel,
  message: TimelineRowMessage,
  events: TimelineRowEvents,
  reads: { i18n: I18n },
  restore: false,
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
    // apps/web RevertConfirmHost: a missing snapshot asks whether the task's repositories restore.
    taskFolder: {
      query: GetTaskFolderProjectIsWorktree,
      args: ({ props, model }) => {
        const row = props.row;
        return model.confirmingRewind &&
          props.environmentId !== undefined &&
          row._tag === "UserMessage" &&
          row.rewind?.repositoriesFrom !== undefined
          ? { environmentId: props.environmentId, worktreePath: row.rewind.repositoriesFrom }
          : undefined;
      },
      restore: false,
    },
    // apps/web useThreadReadTarget: a read thread's own title.
    threadTitles: {
      queryMany: LiveThreadTitle,
      args: ({ props }) => {
        const environmentId = props.environmentId;
        if (environmentId === undefined || props.row._tag !== "WorkGroup") return [];
        const reads = new Map(
          props.row.entries.flatMap((entry) => {
            const read = workEntryThreadRead(entry, environmentId, false);
            return read === null
              ? []
              : [
                  [
                    `${read.environmentId}:${read.threadId}`,
                    { environmentId: read.environmentId, threadId: read.threadId },
                  ] as const,
                ];
          }),
        );
        return [...reads.values()];
      },
      restore: false,
    },
    // apps/web ChatMarkdownAssetImage: each opened image through a short-lived asset URL.
    viewedImages: {
      queryMany: GetViewedImageUrl,
      args: ({ props }) => {
        const environmentId = props.environmentId;
        if (environmentId === undefined) return [];
        return viewedImageAssets(props.row, props).flatMap(({ pending, asset }) =>
          pending
            ? []
            : [
                {
                  environmentId,
                  threadId: asset.resource.threadId,
                  path: asset.resource.path,
                  hostOnly: asset.resource.hostOnly === true,
                },
              ],
        );
      },
      restore: false,
    },
    // Where each remote task's thread opens: on its machine, or through this one's link.
    remoteOpens: {
      queryMany: LiveLinkedThreadOpen,
      args: ({ props }) => {
        const viaEnvironmentId = props.environmentId;
        if (viaEnvironmentId === undefined || props.readOnly || props.row._tag !== "Subagent") {
          return [];
        }
        return [
          ...new Set(
            props.row.members.flatMap((member) =>
              member.childThreadId === null && member.remote !== null
                ? [member.remote.environmentId]
                : [],
            ),
          ),
        ].map((environmentId) => ({ viaEnvironmentId, environmentId }));
      },
      restore: false,
    },
    // apps/web EnvironmentSubagentAvatar: each agent branded by its machine's providers.
    subagentProviders: {
      queryMany: LiveServerConfig,
      args: ({ props }) =>
        subagentProviderEnvironments(props).map((environmentId) => ({
          environmentId,
        })),
      restore: false,
    },
    // apps/web McpServerIconsProvider: one read per environment, only for rows that need it.
    mcpIcons: {
      query: LiveMcpServerIcons,
      args: ({ props }) =>
        props.environmentId !== undefined && namesMcpServer(props.row)
          ? { environmentId: props.environmentId }
          : undefined,
      restore: false,
    },
    // apps/web NativeAppToolActivityIcon: an app's icon, minted by the thread's environment.
    nativeAppIcons: {
      queryMany: GetNativeAppIconUrl,
      args: ({ props }) => {
        const environmentId = props.environmentId;
        return environmentId === undefined
          ? []
          : nativeAppsOf(props.row).map((app) => ({ environmentId, app }));
      },
      restore: false,
    },
    taskTitles: {
      query: LiveScheduledTaskTitles,
      args: ({ props }) =>
        props.environmentId !== undefined &&
        props.row._tag === "UserMessage" &&
        props.row.attribution === "automation" &&
        props.row.scheduledTaskId !== undefined
          ? { environmentId: props.environmentId }
          : undefined,
      restore: false,
    },
  },
}).make({
  init: initialTimelineRowModel,
  update: {
    ...timelineRowCommonUpdate,
    // apps/web useLinkedThreadOpener for a remote task: in place when this client is connected
    // to that machine, else read-only over this environment's link.
    PressedOpenSubagent: ($, { target, intent }) => {
      const viaEnvironmentId = $.props.environmentId;
      const remote = target.remote;
      if (remote === null) {
        return $.emit(TimelineRowEvents.RequestedOpenThread({ threadId: target.threadId, intent }));
      }
      if (viaEnvironmentId === undefined) return $;
      const open = linkedThreadOpenOf(
        $.queries.remoteOpens,
        viaEnvironmentId,
        remote.environmentId,
      );
      return open.mode === "direct"
        ? $.emit(
            TimelineRowEvents.RequestedOpenRemoteThread({
              environmentId: remote.environmentId,
              threadId: target.threadId,
            }),
          )
        : $.emit(
            TimelineRowEvents.RequestedOpenLinkedThread({
              target: {
                viaEnvironmentId,
                environmentId: remote.environmentId,
                threadId: target.threadId,
                label: open.label ?? remote.label,
                title: remote.title,
              },
              intent,
            }),
          );
    },
    // A task on a connected linked environment opens there, on the main screen only.
    RightClickedSubagent: ($, { target, x, y }) => {
      const viaEnvironmentId = $.props.environmentId;
      const panel =
        $.props.inPopout !== true &&
        (target.remote === null ||
          (viaEnvironmentId !== undefined &&
            linkedThreadOpenOf($.queries.remoteOpens, viaEnvironmentId, target.remote.environmentId)
              .mode === "linked"));
      return $.evolve({ subagentMenu: { target, anchor: { x, y, panel } } });
    },
  },
  view: (h, model) =>
    renderRow(
      h,
      messagesFor(h.reads.i18n.locale),
      h.props,
      {
        ...model,
        details: entryDetails(h.props, model.expanded, h.queries.details),
        taskTitle: taskTitleOf(h.props.row, h.queries.taskTitles),
        taskFolderIsProject: AsyncResult.isSuccess(h.queries.taskFolder)
          ? h.queries.taskFolder.value
          : null,
        threadTitles: threadTitlesOf(h.props, h.queries.threadTitles),
        viewedImageUrls: viewedImageUrlsOf(h.props, h.queries.viewedImages),
        subagentBrands: subagentBrandsOf(h.props, h.queries.subagentProviders),
        mcpIcons: Option.getOrElse(AsyncResult.value(h.queries.mcpIcons), () => NO_MCP_ICONS),
        nativeAppIconUrls: nativeAppIconUrlsOf(h.queries.nativeAppIcons),
      },
      h.reads.i18n.locale,
    ) ?? h.div,
});

export const TimelineRowLayers = [
  GetEntryDetail.layer,
  LiveScheduledTaskTitles.layer,
  LiveMcpServerIcons.layer,
  GetNativeAppIconUrl.layer,
  GetTaskFolderProjectIsWorktree.layer,
  LiveThreadTitle.layer,
  LiveServerConfig.layer,
  GetViewedImageUrl.layer,
  ShowLightbox.layer,
  ExpandImages.layer,
  OpenAttachment.layer,
  LiveLinkedThreadOpen.layer,
] as const;

export const TimelineRow = TimelineRowCore.pipe(Component.provide(TimelineRowLayers));

/** The machines a subagent row's agents run on: this thread's, or a remote task's own. */
function subagentProviderEnvironments(props: TimelineRowProps): ReadonlyArray<EnvironmentId> {
  const environmentId = props.environmentId;
  if (environmentId === undefined || props.row._tag !== "Subagent") return [];
  return [
    ...new Set(props.row.members.map((member) => member.remote?.environmentId ?? environmentId)),
  ];
}

const NO_MCP_ICONS: Readonly<Record<string, string>> = {};

/** The distinct apps whose icons the row's tools show. */
function nativeAppsOf(row: ThreadRow): ReadonlyArray<ToolActivityNativeAppReference> {
  if (row._tag !== "WorkGroup") return [];
  const apps = new Map<string, ToolActivityNativeAppReference>();
  for (const icon of [row.toolIcon, ...row.entries.map((entry) => entry.toolIcon)]) {
    if (icon?._tag === "native-app") apps.set(nativeAppKey(icon.app), icon.app);
  }
  return [...apps.values()];
}

function nativeAppIconUrlsOf(
  results: ReadonlyArray<{
    readonly args: { readonly app: ToolActivityNativeAppReference };
    readonly result: AsyncResult.AsyncResult<string | null, unknown>;
  }>,
): Readonly<Record<string, string | null>> {
  if (results.length === 0) return NO_NATIVE_APP_ICONS;
  return Object.fromEntries(
    results.map(({ args, result }) => [
      nativeAppKey(args.app),
      Option.getOrNull(AsyncResult.value(result)),
    ]),
  );
}

const NO_NATIVE_APP_ICONS: Readonly<Record<string, string | null>> = {};

const namesMcpServer = (row: ThreadRow) =>
  row._tag === "WorkGroup" &&
  (row.mcpServer !== undefined || row.entries.some((entry) => entry.mcpServer !== undefined));

function subagentBrandsOf(
  props: TimelineRowProps,
  results: Component.KeyedResults<typeof LiveServerConfig>,
): Readonly<Record<string, SubagentBrand>> {
  const brands: Record<string, SubagentBrand> = {};
  const environmentId = props.environmentId;
  if (environmentId === undefined || props.row._tag !== "Subagent") return brands;
  for (const member of props.row.members) {
    const found = results.get({ environmentId: member.remote?.environmentId ?? environmentId });
    if (Option.isSome(found) && AsyncResult.isSuccess(found.value.result)) {
      brands[member.id] = subagentBrand(providersOf(found.value.result.value), member);
    }
  }
  return brands;
}

function threadTitlesOf(
  props: TimelineRowProps,
  results: Component.KeyedResults<typeof LiveThreadTitle>,
): Readonly<Record<string, string>> {
  const titles: Record<string, string> = {};
  const environmentId = props.environmentId;
  if (environmentId === undefined || props.row._tag !== "WorkGroup") return titles;
  for (const entry of props.row.entries) {
    const read = workEntryThreadRead(entry, environmentId, false);
    if (read === null) continue;
    const found = results.get({ environmentId: read.environmentId, threadId: read.threadId });
    if (Option.isSome(found) && AsyncResult.isSuccess(found.value.result)) {
      titles[read.threadId] = found.value.result.value;
    }
  }
  return titles;
}

function viewedImageUrlsOf(
  props: TimelineRowProps,
  results: Component.KeyedResults<typeof GetViewedImageUrl>,
): Readonly<Record<string, string | null>> {
  const urls: Record<string, string | null> = {};
  const environmentId = props.environmentId;
  if (environmentId === undefined) return urls;
  for (const { path, pending, asset } of viewedImageAssets(props.row, props)) {
    if (pending) continue;
    const found = results.get({
      environmentId,
      threadId: asset.resource.threadId,
      path: asset.resource.path,
      hostOnly: asset.resource.hostOnly === true,
    });
    if (Option.isSome(found) && AsyncResult.isSuccess(found.value.result)) {
      urls[path] = found.value.result.value;
    }
  }
  return urls;
}

function taskTitleOf(
  row: ThreadRow,
  titles: AsyncResult.AsyncResult<Readonly<Record<string, string>>, unknown>,
): string | null {
  if (row._tag !== "UserMessage" || row.scheduledTaskId === undefined) return null;
  return AsyncResult.isSuccess(titles) ? (titles.value[row.scheduledTaskId] ?? null) : null;
}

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
      details[entry.id] = { state: "gone", output: "", error: "", fileRead: null };
      continue;
    }
    const found = results.get({ environmentId: props.environmentId, ...entry.fetch });
    if (Option.isNone(found)) continue;
    details[entry.id] = AsyncResult.match(found.value.result, {
      onInitial: () => ({ state: "loading", output: "", error: "", fileRead: null }),
      onFailure: ({ cause }) => ({
        state: "failed",
        output: "",
        error: Option.match(Cause.findErrorOption(cause), {
          onNone: () => "",
          onSome: ThreadApi.threadApiErrorText,
        }),
        fileRead: null,
      }),
      onSuccess: ({ value }) =>
        value === null
          ? { state: "gone", output: "", error: "", fileRead: null }
          : {
              state: "loaded",
              output: value.type === "reasoning" ? value.text : (turnItemOutputText(value) ?? ""),
              error: "",
              fileRead: entry.action === "read" ? fileReadView(value, props.cwd) : null,
            },
    });
  }
  return details;
}
