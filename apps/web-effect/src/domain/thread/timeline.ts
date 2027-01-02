import * as UiSchema from "effect/ui/UiSchema";
import {
  deriveLatestContextWindowSnapshot,
  hasDismissedResumeCompaction,
  keptProviderTurns,
  latestProviderTurnTokenUsage,
} from "@t3tools/client-runtime/state/context-window";
import {
  canResumeThread,
  deriveResumableRunId,
  deriveThreadActivityRun,
  deriveThreadStructureRuntime,
  type ProviderDrivers,
  notificationChildThreadId,
  deriveProviderSubagentStatus,
  deriveProviderExtensionStatuses,
  pendingProviderStartup,
} from "@t3tools/client-runtime/state/thread-execution";
import { orchestrationV2WorktreePending } from "@t3tools/shared/orchestrationV2ThreadError";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import {
  pendingHandoffSource,
  resolveHandoffEndpoints,
  resolveModelSwitchChange,
} from "@t3tools/client-runtime/handoff";
import { rewindFileRestore } from "@t3tools/client-runtime/state/thread-repositories";
import { deriveThreadCheckpointSummaries } from "@t3tools/client-runtime/state/thread-checkpoints";
import { deriveWorkspaceMutationId } from "@t3tools/client-runtime/state/threads";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import {
  cutOffRun,
  historyGapSeamsByRow,
  type ThreadHistoryGapSeam,
} from "@t3tools/client-runtime/state/thread-history-merge";
import {
  turnItemIsWorkspacePreparation,
  workspacePreparationRetryRunIds,
} from "@t3tools/client-runtime/state/turn-item-presentation";
import {
  commandDisplayText,
  commandProgramName,
} from "@t3tools/client-runtime/work-log/command-label";
import { sideThreadComposer, sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import {
  selectRetainedTurnFoldAssistantIds,
  selectSupersededTurnFoldUpdateIds,
  turnItemFoldReplyEntry,
  wakeFoldTargets,
  type TurnFoldReplyEntry,
} from "@t3tools/client-runtime/turn-fold-replies";
import {
  canForkFromRun,
  canForkProjectedAssistantItem,
  deriveThreadQueueWorkflowState,
  hasPendingMergeBack,
  resolveActiveThreadRun,
  threadProviderSwitchAwaitsWorktree,
  threadSupportsProviderHandoff,
} from "@t3tools/client-runtime/state/thread-workflows";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import { imageMimeType } from "@t3tools/shared/image";
import { videoMimeType } from "@t3tools/shared/video";
import {
  getQuestionAnswerHistory,
  getQuestionTextPreview,
} from "@t3tools/client-runtime/work-log/user-input";
import {
  contextCompactionLabel,
  contextCompactionTokenCounts,
  collapseWorkEntryWhitespace,
  commandlessCommandLabel,
  genericCommandStatusLabel,
  liveActivityToolStatus,
  liveThoughtLine,
  normalizeCompactToolLabel,
  resolveWorkEntryToolPresentation,
  latestRunningWork,
  summarizeToolGroup,
  toolGroupAction,
  toolGroupSummaryKind,
  workEntriesViewedImages,
  workEntryCommandDescription,
  workEntryDisplayIndicatesToolFailure,
  workEntryFileLabel,
  workEntryIndicatesToolFailure,
  workEntryHiddenByToolCallVisibility,
  workEntryIsFoldableTrailingActivity,
  type WorkLogPresentationEntry,
} from "@t3tools/client-runtime/work-log/presentation";
import type { ToolCallVisibility } from "@t3tools/contracts/settings";
import { extractToolActivityPresentation } from "@t3tools/client-runtime/work-log/tool-presentation";
import {
  toolGroupSummaryIconName,
  workEntryIconName,
} from "@t3tools/client-runtime/work-log/entry-icon";
import {
  idleCompactionOf,
  isCompactionCommandMessage,
  missingWorkspacePath,
  type OrchestrationV2IdleCompaction,
  type OrchestrationV2ThreadProjection,
  OrchestrationV2MessageMediaSizes,
  type OrchestrationV2TurnItem,
  parseGoalCommand,
  OrchestrationV2ExecutionNode,
  OrchestrationV2TurnItemStatus,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  isOrchestrationV2WorkActive,
  OrchestrationV2FileSearchResult,
  OrchestrationV2RunStatus,
} from "@t3tools/contracts/orchestrationV2";
import { isThreadMoveMessage } from "@t3tools/contracts/orchestratorMcp";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { type ChatAttachment, SnapShotSource } from "@t3tools/contracts/chatAttachment";
import {
  ComposerContextRecord,
  ImageContextRecord,
  PreviewAnnotationContextRecord,
  PullRequestContextMetadata,
} from "@t3tools/contracts/composerContext";
import {
  CheckpointId,
  EnvironmentId,
  ProjectId,
  ThreadId,
  CheckpointScopeId,
  RunId,
  RunAttemptId,
  RuntimeRequestId,
  ScheduledTaskId,
  TurnItemId,
  ProviderThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadGuestShare } from "@t3tools/contracts/guestShare";
import { WorktreeSetupSnapshot } from "@t3tools/contracts/worktreeSetup";
import {
  ProviderApprovalFullAccessOverride,
  ProviderApprovalPushHooks,
} from "@t3tools/contracts/providerPolicy";
import { ToolActivityIcon, ToolActivitySurface } from "@t3tools/contracts/providerRuntime";
import {
  IDLE_COMPACTING_LABELS,
  IDLE_COMPACTION_TITLES,
  resolveUserMessagePresentation,
} from "@t3tools/client-runtime/user-message";
import {
  feedbackConversationHint,
  feedbackPreviewFields,
  feedbackRequestDisplay,
  feedbackTraceSummary,
} from "@t3tools/client-runtime/feedback-request";
import { linkRequestDisplay } from "@t3tools/client-runtime/link-request";
import { handoffRequestDisplay } from "@t3tools/client-runtime/handoff-request";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import {
  secretRequestDisplay,
  secretRequestInputs,
  secretRequestReasonParts,
  secretRequestPrivacyLabel,
  secretRequestPrivacyNote,
} from "@t3tools/client-runtime/secret-request";
import {
  fileReadExcerpt,
  fileSearchFailureText,
  threadReadTarget,
  turnItemDetailRevision,
  turnItemNeedsDetailFetch,
  turnItemOutputText,
  type FileReadExcerpt,
} from "@t3tools/client-runtime/work-log/item-detail";
import { t3ToolResultIndicatesFailure } from "@t3tools/client-runtime/t3ToolSummary";
import { HTML_RENDER_COLUMN_WIDTH, htmlRenderFitHeight } from "@t3tools/shared/htmlRender";
import {
  compactDynamicToolOutput,
  homeWidgetIdFromToolItem,
  htmlRenderFromToolItem,
  mcpAppFromToolItem,
  sentMessageFromToolItem,
} from "@t3tools/shared/toolOutput";
import { resolveT3McpToolDefinition } from "@t3tools/shared/t3McpToolPresentation";
import { collectToolFilePaths } from "@t3tools/shared/toolActivity";
import {
  dynamicToolTitle,
  formatReadToolLabel,
  formatSearchToolLabel,
} from "@t3tools/shared/toolActivityCopy";
import { formatFilePathPosition, splitFilePathPosition } from "@t3tools/shared/fileLinks";
import {
  isHostPath,
  isWindowsAbsolutePath,
  resolveWorkspaceFilePath,
  stripSlashPrefixedWindowsDrive,
} from "@t3tools/shared/path";
import { mSource, msg, plural, part as gtPart } from "gt-i18n";
import { asText, storedMessages } from "../../i18n/messages.ts";
import type { M } from "gt-i18n";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import {
  isThreadActiveStatus,
  PendingQuestion,
  projectThreadDetail,
  ThreadDetail,
  TimelineItem,
  userInputQuestionOf,
} from "../../model.ts";
import { countDiffLines } from "../../lib/diffStats.ts";
import { loneFileOperationPatch } from "../patch.ts";
import { WorkflowOpening } from "./workflowOpening.ts";
import {
  countLiveSubagentTurnItems,
  createSubagentWakeMatcher,
  isMonitorWake,
  workflowOpeningParentThreadId,
} from "@t3tools/client-runtime/state/subagentRuntime";

const WorkTone = Schema.Literals(["thinking", "tool", "info", "error"]);

/** client-runtime's WorkEntryIconName. */
export const WorkIconName = Schema.Literals([
  "bot",
  "brain",
  "browser",
  "check",
  "list-todo",
  "circle-alert",
  "computer",
  "code",
  "device",
  "eye",
  "globe",
  "hammer",
  "message-circle",
  "search",
  "square-pen",
  "terminal",
  "pull-request",
  "t3-code",
  "wrench",
  "x",
  "zap",
]);

export type WorkIconName = typeof WorkIconName.Type;

export const WorkEntry = Schema.Struct({
  id: Schema.String,
  /** When it started, the row's hover timestamp; empty where nothing says. */
  createdAt: Schema.String,
  itemType: Schema.String,
  label: Schema.String,
  detail: Schema.String,
  command: Schema.String,
  /** A command the provider kept only a preview of: where it saved the rest, or null. */
  savedOutputPath: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.String,
  failed: Schema.Boolean,
  action: Schema.String,
  output: Schema.String,
  fileName: Schema.String,
  diffStr: Schema.String,
  oldStr: Schema.String,
  newStr: Schema.String,
  additions: Schema.Number,
  deletions: Schema.Number,
  steps: Schema.Array(Schema.Struct({ text: Schema.String, status: Schema.String })),
  /** An answered question's answers, shown after its question. */
  answer: Schema.String,
  /**
   * The answered questions in full, which the row expands to. `noneSelected` marks an optional
   * multiple-choice answer left empty, whose copy the view resolves in its own language.
   */
  qa: Schema.Array(
    Schema.Struct({
      question: Schema.String,
      text: Schema.String,
      files: Schema.Array(Schema.String),
      noneSelected: Schema.Boolean,
    }),
  ),
  /** A web search's results, linked in its expanded row. */
  links: Schema.Array(
    Schema.Struct({ title: Schema.String, url: Schema.String, snippet: Schema.String }),
  ),
  /** Where the full item loads from when the wire left its output out. */
  fetch: Schema.NullOr(
    Schema.Struct({ threadId: ThreadId, itemId: TurnItemId, revision: Schema.String }),
  ),
  /** A thread this entry created, which its "Open chat" opens. */
  createdThread: Schema.optional(
    Schema.Struct({ threadId: ThreadId, title: Schema.NullOr(Schema.String) }),
  ),
  /** The icon its tool's provider sent, which the row shows in place of its glyph. */
  toolIcon: Schema.optional(ToolActivityIcon),
  /** The MCP server its tool came from, when the provider sent no icon: T3's icon for it shows. */
  mcpServer: Schema.optional(Schema.String),
  /** apps/web's showDestructiveRowStyle: its own row shows the alert glyph, in red. */
  destructive: Schema.optional(Schema.Boolean),
  /** The surface the tool drove, whose glyph the row shows. */
  surface: Schema.optional(ToolActivitySurface),
  /** apps/web's tone, which colours the row's glyph; absent reads as `tool`. */
  tone: Schema.optional(WorkTone),
  /** apps/web workEntryIconName: the glyph the row shows when no tool icon replaces it. */
  icon: Schema.optional(WorkIconName),
  /** False for a row that isn't a tool call, whose label reads in the foreground colour. */
  toolLike: Schema.optional(Schema.Boolean),
  /** A file search's pattern and results, its matched lines listed under each file. */
  fileSearch: Schema.optional(
    Schema.Struct({
      pattern: Schema.String,
      /** apps/web fileSearchInspectorShowsPattern: the provider's title leaves the pattern out. */
      showPattern: Schema.Boolean,
      results: Schema.Array(OrchestrationV2FileSearchResult),
    }),
  ),
});
export type WorkEntry = typeof WorkEntry.Type;

const FoldId = Schema.NullOr(Schema.String);

export const ResponseSubagent = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  /** A task sent to a linked environment: its thread lives there. */
  environmentId: Schema.optional(EnvironmentId),
});
export type ResponseSubagent = typeof ResponseSubagent.Type;

export const RewindTarget = Schema.Struct({
  checkpointId: CheckpointId,
  scopeId: CheckpointScopeId,
  canRestoreFiles: Schema.Boolean,
  /**
   * The thread's own snapshot is missing but its task folder's repositories have one: they can
   * restore if the task folder at this path does not keep the project as a worktree (apps/web
   * rewindFileRestore).
   */
  repositoriesFrom: Schema.optional(Schema.String),
});
export type RewindTarget = typeof RewindTarget.Type;

/**
 * A Snap Shot capture's window and accessibility data, and the image's context record, which
 * copying the snapshot puts on the clipboard.
 */
export const SnapShotDetail = Schema.Struct({
  source: SnapShotSource,
  record: Schema.NullOr(ImageContextRecord),
});
export type SnapShotDetail = typeof SnapShotDetail.Type;

export const ImageRef = Schema.Struct({
  attachmentId: Schema.String,
  name: Schema.String,
  sizeBytes: Schema.Number,
  snapShot: Schema.optional(SnapShotDetail),
});
export type ImageRef = typeof ImageRef.Type;

/** A user message's other attachment: a card, or a player for video and audio. */
export const FileRef = Schema.Struct({
  attachmentId: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  /** Text the user pasted as a file, which apps/web names "Pasted text". */
  pastedText: Schema.Boolean,
  /** `other` is an attachment type this client does not know, which shows its name only. */
  media: Schema.Literals(["file", "video", "audio", "other"]),
});
export type FileRef = typeof FileRef.Type;

/** A context record riding on a user message, as the chip under it shows it. */
export const ContextChip = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  label: Schema.String,
  detail: Schema.String,
  threadId: Schema.NullOr(ThreadId),
  /** A thread record's machine, whose shell its hover card reads. */
  threadEnvironmentId: Schema.optional(EnvironmentId),
  /** An image or file record's attachment, which its chip opens. */
  attachmentId: Schema.NullOr(Schema.String),
  /** The screenshot a preview annotation names, which its details show. */
  screenshot: Schema.NullOr(ImageRef),
  /** A preview annotation's record, which its details show. */
  annotation: Schema.NullOr(PreviewAnnotationContextRecord),
  /** A review comment's lines and text, which its details card shows. */
  review: Schema.NullOr(
    Schema.Struct({
      sectionId: Schema.String,
      sectionTitle: Schema.String,
      filePath: Schema.String,
      rangeLabel: Schema.String,
      text: Schema.String,
      diff: Schema.String,
      fenceLanguage: Schema.optional(Schema.String),
      pullRequest: Schema.optional(PullRequestContextMetadata),
    }),
  ),
});
export type ContextChip = typeof ContextChip.Type;

/**
 * A model named in a divider: its slug, which the view names from the environment's catalog, or
 * else the provider instance; `effort` follows it.
 */
export const DividerModel = Schema.Struct({
  model: Schema.String,
  instanceId: Schema.String,
  effort: Schema.String,
});
export type DividerModel = typeof DividerModel.Type;

/** A same-harness model or effort change, noted under the message that made it. */
const ModelSwitch = Schema.Struct({
  kind: Schema.Literal("switch"),
  from: Schema.Array(DividerModel),
  to: DividerModel,
});

/** One agent of a subagent row: apps/web's V2LifecycleRow, its live state merged in. */
export const SubagentMember = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  driver: Schema.String,
  status: OrchestrationV2TurnItemStatus,
  /** The result once settled, else the progress, as apps/web's card detail picks it. */
  result: Schema.String,
  progress: Schema.String,
  startedAt: Schema.NullOr(Schema.String),
  completedAt: Schema.NullOr(Schema.String),
  childThreadId: Schema.NullOr(ThreadId),
  /** The linked environment a remote task runs on. */
  remoteLabel: Schema.NullOr(Schema.String),
  /** The task's thread on that linked environment, which opens there or through the link. */
  remote: Schema.NullOr(Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId })),
  /** The provider instance that runs it, which the avatar and hover card brand it by. */
  providerInstanceId: ProviderInstanceId,
  origin: Schema.Literals(["provider_native", "app_owned"]),
  model: Schema.NullOr(Schema.String),
  modelSelection: Schema.NullOr(ModelSelection),
});
export type SubagentMember = typeof SubagentMember.Type;

/** A request card's answer state: `pending` cards can be answered here. */
const RequestState = {
  pending: Schema.Boolean,
  statusLabel: Schema.String,
} as const;

const AssistantMessageFields = {
  id: Schema.String,
  messageId: Schema.String,
  foldId: FoldId,
  runId: Schema.NullOr(RunId),
  text: Schema.String,
  streaming: Schema.Boolean,
  createdAt: Schema.String,
  /** When it last changed: its timestamp, as apps/web's meta row shows. */
  updatedAt: Schema.String,
  /** The item's status; anything but `completed` shows as a badge. */
  status: Schema.String,
  /** Its run drew an HTML render or app, so an empty reply is not "(empty response)". */
  embedsResult: Schema.Boolean,
  canFork: Schema.Boolean,
  /** The subagents whose results it reported on, which a reply to it names. */
  replySubagents: Schema.optional(Schema.Array(ResponseSubagent)),
  /** Sizes the server read for its local images, which size their frames before they load. */
  mediaSizes: Schema.optional(OrchestrationV2MessageMediaSizes),
  /**
   * apps/web's showAssistantMeta: only a run's last reply carries the copy, fork and reply row,
   * and not while that run still answers. Absent counts as shown.
   */
  showMeta: Schema.optional(Schema.Boolean),
  /** The footer moved to an `AssistantMeta` row below the run's trailing work. */
  metaBelow: Schema.optional(Schema.Boolean),
} as const;

export const ThreadRow = UiSchema.TaggedEnum({
  TurnFold: {
    id: Schema.String,
    /** How long the turn worked, formatted where it renders so it follows the language. */
    durationMs: Schema.NullOr(Schema.Number),
    /** When the turn started, the fold row's hover timestamp. */
    createdAt: Schema.String,
    /** `continued` folds the work after a steer; `stopped` is the latest turn, interrupted. */
    variant: Schema.Literals(["worked", "stopped", "continued"]),
    /** Items the server left out of the fold, one anchor per run of work; opening loads them. */
    deferredWork: Schema.Array(TurnItemId),
    /** Loading the deferred work failed; pressing the fold row retries. */
    workFailed: Schema.Boolean,
    /** Set when the turn launched agents: how many still run, which the shut fold counts. */
    agents: Schema.optional(Schema.Number),
  },
  /**
   * apps/web AttemptFoldTimelineRow: output of an attempt a steer cut off, folded under this row.
   * Its rows carry its id as their `foldId`.
   */
  AttemptFold: {
    id: Schema.String,
    /** The turn fold it sits in, which hides it while shut. */
    foldId: FoldId,
    createdAt: Schema.String,
    deferredWork: Schema.Array(TurnItemId),
    workFailed: Schema.Boolean,
  },
  UserMessage: {
    id: Schema.String,
    /** The server's find names a message by this id, not its item's. */
    messageId: Schema.String,
    runId: Schema.NullOr(RunId),
    text: Schema.String,
    createdAt: Schema.String,
    attachments: Schema.Array(FileRef),
    images: Schema.Array(ImageRef),
    context: Schema.Array(ContextChip),
    /** The records its chips name, which a copy of it carries for a paste to bring back. */
    records: Schema.optional(Schema.Array(ComposerContextRecord)),
    guest: Schema.NullOr(Schema.String),
    /** Who sent it when not the user: another agent's message folds to one line. */
    attribution: Schema.NullOr(Schema.Literals(["automation", "agent", "t3code", "guest"])),
    sender: Schema.NullOr(Schema.String),
    /** Another agent's thread here that sent it, which its fold opens. */
    senderThreadId: Schema.optional(ThreadId),
    /** The scheduled task an automation's message came from: its title sums the message up. */
    scheduledTaskId: Schema.optional(ScheduledTaskId),
    intent: Schema.String,
    /** A steer the agent has not read yet. */
    unread: Schema.Boolean,
    /** apps/web UserMessageProjectedStatus: a status other than done or waiting, as a pill. */
    projectedStatus: Schema.optional(Schema.String),
    rewind: Schema.NullOr(RewindTarget),
    /**
     * apps/web's WorkflowOpeningBlock in place of the bubble: a workflow thread's script message.
     * The thread view adds it from `meta.workflowOpening` and the parent's coordinator row.
     */
    workflowOpening: Schema.optional(WorkflowOpening),
    /** apps/web useModelSwitchNote: the model change this message made, noted under it. */
    modelSwitch: Schema.optional(ModelSwitch),
  },
  AssistantMessage: AssistantMessageFields,
  /**
   * apps/web's assistant-meta row: a reply's copy, fork and reply row, moved below the tool work
   * that followed it in its run so the work does not sit between the reply and its footer.
   */
  AssistantMeta: {
    id: Schema.String,
    reply: Schema.Struct(AssistantMessageFields),
  },
  WorkGroup: {
    id: Schema.String,
    foldId: FoldId,
    summary: Schema.String,
    hasFailure: Schema.Boolean,
    live: Schema.Boolean,
    /** What the entries have in common, for the header's icon: a `ToolGroupSummaryKind`. */
    kind: Schema.String,
    /** The icon of the group's main tool source, else of its latest entry that has one. */
    toolIcon: Schema.optional(ToolActivityIcon),
    /** The surface of the group's main tool source, else of its latest entry that has one. */
    surface: Schema.optional(ToolActivitySurface),
    /** apps/web toolGroupSummaryIconName of `kind`: the header's glyph. */
    icon: Schema.optional(WorkIconName),
    /** The MCP server of the group's main tool source, when no entry brought an icon. */
    mcpServer: Schema.optional(Schema.String),
    entries: Schema.Array(WorkEntry),
    /**
     * apps/web's live row with `active` false: the turn runs on but its last step stopped or was
     * declined, so the row reads in the past tense and a Thinking row follows it.
     */
    idle: Schema.optional(Schema.Boolean),
    /** apps/web latestRunningWork: the running entry a live row names, by id. */
    runningId: Schema.optional(Schema.String),
    /** apps/web viewedImagesRows: the images the group's reads opened, shown under it. */
    viewedImages: Schema.optional(
      Schema.Array(Schema.Struct({ path: Schema.String, pending: Schema.Boolean })),
    ),
  },
  ProposedPlan: {
    id: Schema.String,
    foldId: FoldId,
    markdown: Schema.String,
    streaming: Schema.Boolean,
    status: Schema.String,
  },
  ApprovalRequest: {
    id: Schema.String,
    requestId: RuntimeRequestId,
    requestKind: Schema.String,
    prompt: Schema.String,
    reason: Schema.String,
    status: Schema.String,
    appName: Schema.String,
    /** The provider's own choices, labelled by it; null for the built-in four. */
    options: Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          decision: Schema.String,
          label: Schema.String,
          warning: Schema.NullOr(Schema.String),
          /** The choice remembers itself for the thread's project, a settings write. */
          scope: Schema.optional(Schema.Literal("project")),
        }),
      ),
    ),
    /** False once the provider process that asked is gone. */
    live: Schema.Boolean,
    fullAccessOverride: Schema.NullOr(ProviderApprovalFullAccessOverride),
    pushHooks: Schema.NullOr(ProviderApprovalPushHooks),
  },
  /** apps/web's subagent lifecycle row; several launched together draw as one group. */
  Subagent: {
    id: Schema.String,
    foldId: FoldId,
    /** The run that launched them: a turn lists its first few agents and folds the rest. */
    runId: Schema.NullOr(RunId),
    members: Schema.Array(SubagentMember),
  },
  /** apps/web HandoffRequestCard: an agent's ask to move its thread to another machine. */
  HandoffRequest: {
    id: Schema.String,
    foldId: FoldId,
    /** Stored copy: how the request ended. */
    label: Schema.String,
    icon: Schema.Literals(["lock", "check", "minus"]),
    /** Set while this thread's request waits: the user picks the machine, or declines. */
    pending: Schema.NullOr(
      Schema.Struct({
        threadId: ThreadId,
        itemId: TurnItemId,
        /** The agent's suggestion, which the user may change. */
        environmentId: Schema.NullOr(EnvironmentId),
        /** The project the agent named, which holds only for the machine it suggested. */
        projectId: Schema.NullOr(ProjectId),
      }),
    ),
  },
  /** apps/web notification work rows: a monitor, subagent or task reporting back. */
  Notification: {
    id: Schema.String,
    /** A wake notice joined to the turn above folds with it. */
    foldId: FoldId,
    summary: Schema.String,
    icon: Schema.Literals(["eye", "bot", "terminal", "zap", "t3", "alert"]),
    childThreadId: Schema.NullOr(ThreadId),
    createdAt: Schema.String,
  },
  /** apps/web ContextCompactionTimelineRow; `title` and `label` are stored copy. */
  Compaction: {
    id: Schema.String,
    foldId: FoldId,
    title: Schema.String,
    label: Schema.String,
    /** Token counts, which the view formats in the app language. */
    before: Schema.NullOr(Schema.Number),
    after: Schema.NullOr(Schema.Number),
    failure: Schema.NullOr(Schema.String),
    /** Still compacting: the label shimmers. */
    active: Schema.Boolean,
  },
  /** apps/web TimelineSystemDivider: a ruled, centered lifecycle label. */
  Divider: {
    id: Schema.String,
    foldId: FoldId,
    label: Schema.String,
    detail: Schema.String,
    /** `none` draws no icon, as apps/web's model switch. */
    icon: Schema.Literals([
      "stop",
      "fork",
      "sideChat",
      "bot",
      "eraser",
      "monitorUp",
      "handoff",
      "none",
    ]),
    /** The thread its action opens; the divider is plain when null. */
    threadId: Schema.NullOr(ThreadId),
    actionLabel: Schema.String,
    /** A worktree preparation that stopped and can run again (apps/web V2LifecycleRow Retry). */
    retryRunId: Schema.optional(RunId),
    /** apps/web's run_interrupt_result: a line among the work rows, its reason a stop reason. */
    workRow: Schema.optional(Schema.Boolean),
    /** False when `detail` is stored copy that follows the label without a "·". */
    detailSeparator: Schema.optional(Schema.Boolean),
    /** apps/web's danger tone, for a handoff that failed. */
    failed: Schema.optional(Schema.Boolean),
    /** The model change a moved thread's message made, noted under it. */
    modelSwitch: Schema.optional(ModelSwitch),
    /**
     * A model switch's or context handoff's models, which the view names from the catalog; the
     * label (a switch) or detail (a handoff) holds them by slug meanwhile.
     */
    models: Schema.optional(
      Schema.Struct({
        kind: Schema.Literal("handoff"),
        from: Schema.Array(DividerModel),
        to: DividerModel,
      }),
    ),
  },
  Notice: {
    id: Schema.String,
    foldId: FoldId,
    tone: Schema.Literals(["info", "warning", "error"]),
    message: Schema.String,
    detail: Schema.String,
    /** A system notice reads as one work-log line, not a callout. */
    inline: Schema.Boolean,
    /** The MCP server this notice asks the user to sign in to. */
    mcpSignIn: Schema.NullOr(
      Schema.Struct({
        server: Schema.String,
        providerThreadId: ProviderThreadId,
        threadId: ThreadId,
        /** When the environment raised the notice, in epoch milliseconds. */
        noticeAt: Schema.Number,
        /** An agent just added the server for the user: the notice draws as a sign-in card. */
        requested: Schema.Boolean,
      }),
    ),
    /** A failed worktree preparation that can run again. */
    retryRunId: Schema.optional(RunId),
  },
  HtmlRender: {
    id: Schema.String,
    foldId: FoldId,
    attachmentId: Schema.String,
    title: Schema.String,
    height: Schema.Number,
  },
  McpApp: {
    id: Schema.String,
    foldId: FoldId,
    threadId: ThreadId,
    itemId: TurnItemId,
    revision: Schema.String,
    server: Schema.String,
    /** The `McpAppReference`, as JSON, since its CSP and permission records are open-ended. */
    appJson: Schema.String,
  },
  SentMessage: { id: Schema.String, foldId: FoldId, text: Schema.String },
  /** apps/web's HomeWidgetTimelineRow: a phone Home Screen widget an agent saved. */
  HomeWidget: { id: Schema.String, foldId: FoldId, widgetId: Schema.String },
  SecretRequest: {
    id: TurnItemId,
    threadId: ThreadId,
    label: Schema.String,
    /** The reason around its sign-in link, which shows once, inside it (secretRequestReasonParts). */
    reasonBefore: Schema.String,
    link: Schema.NullOr(Schema.Struct({ href: Schema.String, host: Schema.String })),
    reasonAfter: Schema.String,
    /** How it settled: its status row's icon. */
    outcome: Schema.Literals(["pending", "elsewhere", "saved", "declined", "ended"]),
    inputs: Schema.Array(
      Schema.Struct({
        key: Schema.String,
        label: Schema.String,
        /** Read from the agent's own words: "(optional)" would count towards the interface language. */
        labelDirection: Schema.optional(Schema.Literals(["ltr", "rtl"])),
        placeholder: Schema.String,
        secret: Schema.Boolean,
      }),
    ),
    privacyNote: Schema.String,
    /** The privacy note's short form, on the card's one-line header. */
    privacyLabel: Schema.String,
    ...RequestState,
  },
  FeedbackRequest: {
    id: TurnItemId,
    threadId: ThreadId,
    fields: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String })),
    traceSummary: Schema.String,
    conversationHint: Schema.NullOr(Schema.String),
    /** apps/web's icon for a settled report: waiting in the thread that asked, sent, or not. */
    outcome: Schema.Literals(["pending", "elsewhere", "sent", "not-sent"]),
    ...RequestState,
  },
  LinkRequest: {
    id: TurnItemId,
    threadId: ThreadId,
    reason: Schema.String,
    url: Schema.String,
    /** The machine the agent named, when it named one. */
    targetEnvironmentId: Schema.NullOr(EnvironmentId),
    /** The agent's words for the machine it means, which rank the user's machines. */
    hint: Schema.NullOr(Schema.String),
    requestedAccess: Schema.String,
    /** The item's own answer fields; its label resolves where it renders. */
    linkStatus: Schema.String,
    linkedLabel: Schema.NullOr(Schema.String),
    linkedAccess: Schema.NullOr(Schema.String),
    failure: Schema.NullOr(Schema.String),
    local: Schema.Boolean,
    ...RequestState,
  },
  /**
   * `compacting`: the turn waits on a compaction before sending, so the row says that instead.
   */
  Working: {
    id: Schema.String,
    startedAt: Schema.String,
    compacting: Schema.Boolean,
    /** Worktree setup still running after the agent started, shown as a chip on this row. */
    backgroundSetup: Schema.optional(WorktreeSetupSnapshot),
    /** The run's worktree is still being prepared: the row says so instead of timing work. */
    preparing: Schema.optional(Schema.Boolean),
    /**
     * Set when the running turn launched agents: how many still run. The row then folds the turn's
     * work, and counts them while folded.
     */
    agents: Schema.optional(Schema.Number),
  },
  /** apps/web WorktreeSetupCard; `embedded` is the folded form once the agent has started. */
  WorktreeSetup: { id: Schema.String, snapshot: WorktreeSetupSnapshot, embedded: Schema.Boolean },
  /**
   * apps/web TimelineWorkEntryRow for a provider error: a failed one draws its own work-log line;
   * a retry in progress or recovered reads as a plain entry. `message` is stored copy.
   */
  ProviderError: {
    id: Schema.String,
    foldId: FoldId,
    createdAt: Schema.String,
    status: Schema.String,
    usageLimit: Schema.Boolean,
    resetAt: Schema.NullOr(Schema.String),
    message: Schema.String,
    detail: Schema.String,
    verificationUrl: Schema.NullOr(Schema.String),
    /** A failed worktree preparation that can run again. */
    retryRunId: Schema.optional(RunId),
  },
  /** apps/web ThinkingTimelineRow: the running turn has nothing else live to show. */
  Thinking: {
    id: Schema.String,
    /**
     * apps/web's provider-starting state: the provider has not answered yet, so the row names
     * the step it reports (stored copy) under the provider's logo.
     */
    starting: Schema.optional(Schema.Struct({ label: Schema.String, driver: Schema.String })),
    /** apps/web liveAnswerPreview: zen's live line, the opening of the latest reply or thought. */
    preview: Schema.optional(Schema.String),
    /** apps/web's "Waiting on N subagents": the run's tail is its children still running. */
    waitingOn: Schema.optional(Schema.Number),
  },
  /** apps/web ThreadStatusLine: a settled or snoozed thread says so at its end. */
  Status: {
    id: Schema.String,
    settledAt: Schema.NullOr(Schema.String),
    snoozedUntil: Schema.NullOr(Schema.String),
  },
});
export type ThreadRow = typeof ThreadRow.Type;

export const QueuedMessage = Schema.Struct({
  runId: RunId,
  text: Schema.String,
  attachmentCount: Schema.Number,
  /** Who sent it, as its sent form will show: an automation's or another agent's message folds. */
  attribution: Schema.NullOr(Schema.Literals(["automation", "agent", "t3code", "guest"])),
  sender: Schema.String,
  images: Schema.Array(ImageRef),
  files: Schema.Array(Schema.String),
  /** A guest's message keeps the guest's words: the owner can remove it, not rewrite it. */
  editable: Schema.Boolean,
  /**
   * What "Send now" does, as apps/web QueuedRunsControl words it; null while it cannot send.
   * Every kind but `start` steers it into `targetRunId`, the active turn.
   */
  send: Schema.NullOr(Schema.Literals(["start", "skip-compaction", "move-command", "steer"])),
  targetRunId: Schema.NullOr(RunId),
  /** The active turn's running attempt, which a skill it cannot steer in may stop to start. */
  targetAttemptId: Schema.NullOr(RunAttemptId),
});
export type QueuedMessage = typeof QueuedMessage.Type;

export const ContextUsage = Schema.Struct({
  usedTokens: Schema.Number,
  maxTokens: Schema.NullOr(Schema.Number),
  usedPercentage: Schema.NullOr(Schema.Number),
  /** For the idle-compaction check: when the provider last reported, and its prompt cache life. */
  updatedAt: Schema.String,
  promptCacheTtlMs: Schema.NullOr(Schema.Number),
  driver: Schema.String,
});
export type ContextUsage = typeof ContextUsage.Type;

export const ThreadMeta = Schema.Struct({
  queued: Schema.Array(QueuedMessage),
  /** The thread's guest link, with the guest's messages; null while the thread is not shared. */
  guestShare: Schema.NullOr(ThreadGuestShare),
  queueHeld: Schema.Boolean,
  contextUsage: Schema.NullOr(ContextUsage),
  /** Claude's resume compaction question was answered "never" in this thread. */
  resumeCompactionDismissed: Schema.optional(Schema.Boolean),
  rollbackFailure: Schema.NullOr(Schema.String),
  /** The file edits of rewound turns, whose diffs the panel stops showing. */
  rewoundEdits: Schema.optional(Schema.Array(Schema.String)),
  parentThreadId: Schema.NullOr(ThreadId),
  /** The thread's own checkout; its git state is what the details card shows. */
  worktreePath: Schema.NullOr(Schema.String),
  /** A thread that can branch side chats: not one itself, not a subagent, not delegated. */
  startsSideChats: Schema.Boolean,
  /** How the thread hangs off its parent, for the "Context from" / "Subagent of" divider. */
  parentLink: Schema.NullOr(Schema.Literals(["sideChat", "subagent"])),
  /** A regular fork of a side chat: the thread that gave the side chat its context. */
  contextThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  /**
   * A provider's own subagent, which takes no messages: its read-only bar shows this status in
   * place of the composer (`status` null while it starts).
   */
  providerSubagent: Schema.NullOr(
    Schema.Struct({
      status: Schema.NullOr(
        Schema.Struct({
          status: OrchestrationV2ExecutionNode.fields.status,
          startedAt: Schema.NullOr(Schema.String),
          completedAt: Schema.NullOr(Schema.String),
        }),
      ),
    }),
  ),
  /**
   * The folder the latest failure says is gone, and that failure's identity, which a new
   * failure changes so the folder is checked again (apps/web's workspaceRecovery query).
   */
  missingWorkspace: Schema.NullOr(
    Schema.Struct({ path: Schema.String, failureKey: Schema.String }),
  ),
  /**
   * apps/web ThreadErrorBanner: the thread's latest runtime error, with the source that keys its
   * dismissal; `usageLimit` draws it as a warning.
   */
  runtimeError: Schema.NullOr(
    Schema.Struct({
      message: Schema.String,
      source: Schema.NullOr(Schema.String),
      usageLimit: Schema.Boolean,
    }),
  ),
  archived: Schema.Boolean,
  /**
   * apps/web's resume: the interrupted run a manual continuation picks up (null releases only the
   * held queue), and whether Resume can start now.
   */
  resumableRunId: Schema.NullOr(RunId),
  canResume: Schema.Boolean,
  /** A move to another machine is under way. */
  handoffActive: Schema.Boolean,
  /**
   * The model a send on another provider would hand the context off from (apps/web's pending
   * handoff), null when nothing would be handed off.
   */
  pendingHandoffSource: Schema.optional(
    Schema.NullOr(Schema.Struct({ instanceId: ProviderInstanceId, model: Schema.String })),
  ),
  /** A fork merged its context back into this thread; the next message takes it along. */
  mergeBackPending: Schema.optional(Schema.Boolean),
  /**
   * apps/web's model picker lock: a started thread that can't switch providers keeps its own
   * (null while it can switch).
   */
  lockedProvider: Schema.NullOr(ProviderInstanceId),
  /** The provider lock lifts once the thread's worktree is set up and its agent starts. */
  providerSwitchAwaitsWorktree: Schema.optional(Schema.Boolean),
  /**
   * A started thread's provider instance and its session's driver (apps/web deriveLockedProvider
   * reads the catalog when there is no session); null before it starts.
   */
  /**
   * apps/web pendingProviderStartup for each instance with a session: the startup a send to it
   * waits on, or null while its session is live and idle. An instance missing here needs a launch.
   */
  providerStartups: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.NullOr(Schema.Struct({ phase: Schema.optional(Schema.String) })),
    ),
  ),
  startedProvider: Schema.NullOr(
    Schema.Struct({
      instanceId: ProviderInstanceId,
      sessionDriver: Schema.NullOr(Schema.String),
    }),
  ),
  /**
   * A workflow thread opens with its script: that message, and the parent whose coordinator row
   * describes the workflow (apps/web workflowOpeningParentThreadId).
   */
  workflowOpening: Schema.NullOr(
    Schema.Struct({ parentThreadId: ThreadId, messageId: Schema.String, script: Schema.String }),
  ),
  /** Older turns the server left out of the snapshot; "Load earlier" fetches them. */
  hasEarlier: Schema.Boolean,
  loadingEarlier: Schema.Boolean,
  earlierError: Schema.NullOr(Schema.String),
  /**
   * Stretches a jump to an old turn skipped, each drawn before `rowId` (the end when null);
   * loading one names its `seamItemId`.
   */
  historyGaps: Schema.Array(
    Schema.Struct({ seamItemId: Schema.String, rowId: Schema.NullOr(Schema.String) }),
  ),
  /** Completed turns the server folded behind their Worked-for row, whose replies load on opening. */
  deferredTurnFolds: Schema.Number,
  /** client-runtime isThreadCatchingUp: the sync can still add messages newer than these rows. */
  catchingUp: Schema.Boolean,
  /**
   * What `/fork` forks (client-runtime latestForkTargetAtom): the last completed reply's run, or
   * the history to load first when that reply may sit in turns not loaded yet. `cursor` changes
   * as a load makes progress.
   */
  forkTarget: Schema.optional(
    Schema.NullOr(
      Schema.Union([
        Schema.TaggedStruct("run", { sourceThreadId: ThreadId, runId: RunId }),
        Schema.TaggedStruct("load", {
          cursor: Schema.String,
          gapSeamItemId: Schema.optional(Schema.String),
        }),
      ]),
    ),
  ),
  /** The agent's open questions, oldest first; the composer asks the first. */
  pendingQuestions: Schema.Array(PendingQuestion),
  /** The provider session's extension status lines (apps/web deriveProviderExtensionStatuses). */
  extensionStatuses: Schema.Array(Schema.Struct({ key: Schema.String, text: Schema.String })),
  /** The thread's worktree is still being made, or failed before its first run started. */
  worktreePending: Schema.Boolean,
  /** apps/web's activeRuntime status (deriveThreadStructureRuntime), null before the thread ran. */
  runtimeStatus: Schema.NullOr(Schema.String),
  /** apps/web's deriveWorkspaceMutationId: changes when the agent may have changed the workspace. */
  workspaceRevision: Schema.NullOr(Schema.String),
  /** apps/web's latestRun, whose changes open and close an interrupted run's fold. */
  latestRun: Schema.optional(
    Schema.NullOr(Schema.Struct({ runId: RunId, status: OrchestrationV2RunStatus })),
  ),
});
export type ThreadMeta = typeof ThreadMeta.Type;

export const ThreadSnapshot = Schema.Struct({
  detail: ThreadDetail,
  rows: Schema.Array(ThreadRow),
  meta: ThreadMeta,
});
export type ThreadSnapshot = typeof ThreadSnapshot.Type;

export const emptyThreadMeta: ThreadMeta = {
  queued: [],
  guestShare: null,
  queueHeld: false,
  contextUsage: null,
  rollbackFailure: null,
  parentThreadId: null,
  worktreePath: null,
  startsSideChats: false,
  parentLink: null,
  providerSubagent: null,
  missingWorkspace: null,
  runtimeError: null,
  archived: false,
  resumableRunId: null,
  canResume: false,
  handoffActive: false,
  lockedProvider: null,
  startedProvider: null,
  workflowOpening: null,
  hasEarlier: false,
  loadingEarlier: false,
  earlierError: null,
  historyGaps: [],
  deferredTurnFolds: 0,
  catchingUp: false,
  pendingQuestions: [],
  extensionStatuses: [],
  worktreePending: false,
  runtimeStatus: null,
  workspaceRevision: null,
};

const iso = (value: DateTime.Utc | null | undefined): string =>
  value ? DateTime.formatIso(value) : "";

/** apps/web SubagentTimelineLink's agent: the subagent item, with the projection's live state. */
export function subagentMemberOf(
  item: Extract<OrchestrationV2ThreadProjection["turnItems"][number], { type: "subagent" }>,
  live: OrchestrationV2ThreadProjection["subagents"][number] | undefined,
  title: string,
): SubagentMember {
  const remoteChild = item.remoteChild ?? live?.remoteChild;
  return {
    id: item.id,
    title,
    driver: item.driver,
    status: live?.status ?? item.status,
    result: (live?.result ?? item.result)?.trim() ?? "",
    progress: (live?.progress ?? item.progress)?.trim() ?? "",
    startedAt: iso(live?.startedAt ?? item.startedAt) || null,
    completedAt: iso(live?.completedAt ?? item.completedAt) || null,
    childThreadId: item.childThreadId,
    remoteLabel: remoteChild?.label ?? null,
    remote:
      remoteChild === undefined
        ? null
        : { environmentId: remoteChild.environmentId, threadId: remoteChild.threadId },
    providerInstanceId: item.providerInstanceId,
    origin: item.origin,
    model: live?.model ?? null,
    modelSelection: live?.modelSelection ?? null,
  };
}

const stringify = (value: unknown): string =>
  value == null ? "" : typeof value === "string" ? value : JSON.stringify(value, null, 2);

/** apps/web projectedWorkEntryStatus: a call the user turned down reads as declined. */
function lifecycleStatus(item: OrchestrationV2TurnItem) {
  switch (item.status) {
    case "pending":
    case "running":
    case "waiting":
      return "inProgress" as const;
    case "completed":
      return "completed" as const;
    case "idle":
      return "idle" as const;
    case "failed":
      return "failed" as const;
    default:
      return item.toolNonExecutionKind === "declined"
        ? ("declined" as const)
        : ("stopped" as const);
  }
}

function entryTone(item: OrchestrationV2TurnItem): WorkLogPresentationEntry["tone"] {
  switch (item.type) {
    case "reasoning":
      return "thinking";
    case "command_execution":
    case "file_change":
    case "file_search":
    case "web_search":
    case "dynamic_tool":
    case "subagent":
    case "thread_created":
    case "user_input_request":
    case "approval_request":
      return "tool";
    default:
      return "info";
  }
}

/**
 * Keeps copy as `msg()` data instead of resolving it: rows are projected once, outside any
 * language, and store this; a view resolves it with `messagesFor(locale)`, so a language switch
 * re-renders it. Helpers that take `resolve` get this to return their copy unresolved.
 */
const encode = storedMessages;

/** As apps/web session-logic providerErrorPresentation; `message` and `detail` are stored data. */
function providerErrorPresentation(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "error" }>,
): { readonly message: string; readonly detail: string } {
  if (item.retry === undefined) {
    return {
      message:
        item.failure.class === "usage_limit"
          ? msg("Usage limit reached")
          : item.title?.trim() || msg("Provider error"),
      detail: item.failure.message,
    };
  }
  const progress =
    item.retry.maxAttempts === null
      ? `${item.retry.attempt}`
      : `${item.retry.attempt}/${item.retry.maxAttempts}`;
  const counts = { progress, attempt: item.retry.attempt };
  const message =
    item.status === "running"
      ? asText(msg`Retrying provider (${{ progress }})`)
      : item.status === "completed"
        ? asText(
            msg`${plural({ attempt: counts.attempt }, { one: gtPart`Provider recovered (${{ progress: counts.progress }} retry)`, other: gtPart`Provider recovered (${{ progress: counts.progress }} retries)` })}`,
          )
        : item.status === "failed"
          ? item.failure.class === "usage_limit"
            ? asText(
                msg`${plural({ attempt: counts.attempt }, { one: gtPart`Usage limit reached after ${{ progress: counts.progress }} retry`, other: gtPart`Usage limit reached after ${{ progress: counts.progress }} retries` })}`,
              )
            : asText(
                msg`${plural({ attempt: counts.attempt }, { one: gtPart`Provider error after ${{ progress: counts.progress }} retry`, other: gtPart`Provider error after ${{ progress: counts.progress }} retries` })}`,
              )
          : asText(msg`Provider retry stopped (${{ progress }})`);
  return { message, detail: item.failure.message };
}

// Copy matches apps/web session-logic projectedWorkEntry, so its translations apply.
function presentationEntry(
  item: OrchestrationV2TurnItem,
  resolve: M = mSource,
): WorkLogPresentationEntry {
  const title = item.title?.trim() || null;
  const common = {
    id: item.id,
    createdAt: iso(item.startedAt ?? item.updatedAt),
    tone: entryTone(item),
    itemType: item.type,
    toolLifecycleStatus: lifecycleStatus(item),
    structuredPayload: item,
    ...extractToolActivityPresentation(item),
  } as const;
  switch (item.type) {
    case "reasoning":
      return {
        ...common,
        label: title ?? resolve(msg({ context: "status of an agent reasoning" })`Thinking`),
        ...(item.text ? { detail: item.text } : {}),
      };
    case "command_execution":
      return {
        ...common,
        label: title ?? resolve(msg("Ran command")),
        command: item.input,
        rawCommand: item.input,
        toolTitle: title ?? resolve(msg({ context: "noun, a shell command tool" })`Command`),
        toolData: item,
      };
    case "file_change":
      return {
        ...common,
        label:
          title ??
          (item.changes !== undefined && item.changes.length > 1
            ? resolve(
                msg`${plural({ count: item.changes.length }, { one: gtPart`Changed ${{ count: item.changes.length }} file`, other: gtPart`Changed ${{ count: item.changes.length }} files` })}`,
              )
            : resolve(msg`Changed ${{ fileName: item.fileName }}`)),
        changedFiles: item.changes?.length ? item.changes.map((c) => c.path) : [item.fileName],
        toolTitle: title ?? resolve(msg({ context: "noun, a tool title" })`File change`),
        toolData: item,
      };
    case "file_search":
      return {
        ...common,
        label:
          title ?? formatSearchToolLabel(item as never, resolve) ?? resolve(msg("Searched files")),
        ...(item.pattern ? { detail: item.pattern } : {}),
        toolTitle: title ?? resolve(msg({ context: "noun, a tool title" })`File search`),
        toolData: item,
      };
    case "web_search":
      return {
        ...common,
        label: title ?? resolve(msg("Searched the web")),
        ...(item.patterns?.length ? { detail: item.patterns.join(", ") } : {}),
        toolTitle: title ?? resolve(msg({ context: "noun, a tool title" })`Web search`),
        toolData: item,
      };
    case "dynamic_tool":
      return {
        ...common,
        label: title ?? item.toolName ?? resolve(msg({ context: "noun" })`Tool call`),
        toolTitle: title ?? item.toolName ?? resolve(msg({ context: "noun, a tool title" })`Tool`),
        toolData: { input: item.input, output: item.output },
      };
    case "todo_list": {
      const done = item.steps.filter((step) => step.status === "completed").length;
      const current =
        item.steps.find((step) => step.status === "running") ??
        item.steps.find((step) => step.status === "pending");
      return {
        ...common,
        label: current
          ? resolve(
              msg`Tasks ${{ done }}/${{ total: item.steps.length }} · ${{ current: current.text }}`,
            )
          : resolve(msg`Tasks ${{ done }}/${{ total: item.steps.length }}`),
      };
    }
    case "approval_request":
      return {
        ...common,
        label: title ?? resolve(msg("Approval requested")),
        detail: item.prompt ?? item.requestKind,
        toolData: item,
      };
    case "user_input_request":
      return {
        ...common,
        label:
          title ??
          (item.questionAnswer
            ? resolve(msg("Answered questions"))
            : resolve(msg("Input requested"))),
        toolData: item,
      };
    case "thread_created":
      return { ...common, label: resolve(msg("Created thread")) };
    case "compaction":
      return {
        ...common,
        label: contextCompactionLabel(item, resolve),
        ...(item.summary ? { detail: item.summary } : {}),
      };
    default:
      return { ...common, label: title ?? item.type.replaceAll("_", " "), toolData: item };
  }
}

const toolDataRecord = (entry: WorkLogPresentationEntry) =>
  entry.toolData !== null && typeof entry.toolData === "object" && !Array.isArray(entry.toolData)
    ? (entry.toolData as Record<string, unknown>)
    : undefined;

/** apps/web MessagesTimeline.logic workEntryReadRawPaths. */
function readRawPaths(entry: WorkLogPresentationEntry): ReadonlyArray<string> {
  const changed = entry.changedFiles ?? [];
  if (changed.length > 0) return changed;
  const structured = entry.structuredPayload;
  if (structured?.type === "dynamic_tool") {
    const paths = collectToolFilePaths({ input: structured.input });
    if (paths.length > 0) return paths;
  }
  const data = toolDataRecord(entry);
  return collectToolFilePaths(data && "input" in data ? data.input : data);
}

/** apps/web filePathDisplay formatWorkspaceRelativePath: a path inside the workspace, from its folder. */
export function formatWorkspaceRelativePath(
  pathWithPosition: string,
  workspaceRoot: string | undefined,
): string {
  const position = splitFilePathPosition(pathWithPosition);
  // A POSIX file name may contain `\`, so only Windows roots fold it into a separator.
  const windows =
    !workspaceRoot ||
    isWindowsAbsolutePath(stripSlashPrefixedWindowsDrive(workspaceRoot)) ||
    workspaceRoot.startsWith("//");
  const normalize = (path: string) =>
    windows ? stripSlashPrefixedWindowsDrive(path.replaceAll("\\", "/")) : path;
  const normalizedPath = normalize(position.path);
  let displayPath = normalizedPath;
  if (workspaceRoot) {
    const root = normalize(workspaceRoot).replace(/\/+$/, "");
    const label = root.split("/").pop() ?? "";
    const compared = windows ? normalizedPath.toLowerCase() : normalizedPath;
    const rootCompared = windows ? root.toLowerCase() : root;
    if (compared === rootCompared) {
      displayPath = label;
    } else if (compared.startsWith(`${rootCompared}/`)) {
      displayPath = `${label}/${normalizedPath.slice(root.length + 1)}`;
    } else if (!isHostPath(normalizedPath)) {
      displayPath = compared.startsWith(`${windows ? label.toLowerCase() : label}/`)
        ? normalizedPath
        : `${label}/${normalizedPath.replace(/^\.\/+/, "").replace(/^\/+/, "")}`;
    }
  }
  return formatFilePathPosition({ ...position, path: displayPath });
}

/** apps/web MessagesTimeline.logic workEntryReadOutput: a read's files, absolute, one per line. */
export function workEntryReadOutput(entry: WorkEntry, workspaceRoot: string): string | null {
  const item = itemByEntry.get(entry);
  if (item === undefined || entry.action !== "read") return null;
  const root = workspaceRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  const paths = [
    ...new Set(
      readRawPaths(presentationEntry(item))
        .map((path) => {
          const trimmed = path.trim().replaceAll("\\", "/");
          if (!root || isHostPath(trimmed)) return trimmed;
          return `${root}/${trimmed.replace(/^\.\//, "").replace(/^\/+/, "")}`;
        })
        .filter((path) => path.length > 0),
    ),
  ];
  return paths.length > 0 ? paths.join("\n") : null;
}

/** apps/web FetchedToolOutput for a file read: the lines it returned, or the file it missed. */
export type FileReadView =
  | { readonly _tag: "Excerpt"; readonly excerpt: FileReadExcerpt }
  | { readonly _tag: "Missing"; readonly text: string };

/** apps/web V2ItemInspector.logic fileReadNotFoundText: the missing file, absolute. */
function fileReadNotFoundText(item: OrchestrationV2TurnItem, cwd: string): string | null {
  if (item.type !== "dynamic_tool" || item.status !== "failed") return null;
  const match = /^(File not found:)[ \t]*([^\r\n]+)$/.exec(turnItemOutputText(item)?.trim() ?? "");
  const path = match?.[2]?.trim();
  if (!match || !path) return null;
  if (isHostPath(path)) return `${match[1]} ${path}`;
  const paths = collectToolFilePaths({ input: item.input });
  const [inputPath] = paths;
  const relative = path.replaceAll("\\", "/").replace(/^\.\//, "");
  const absoluteInput =
    paths.length === 1 &&
    inputPath &&
    isHostPath(inputPath) &&
    inputPath.replaceAll("\\", "/").endsWith(`/${relative}`)
      ? inputPath
      : undefined;
  return `${match[1]} ${absoluteInput ?? (cwd ? resolveWorkspaceFilePath(path, cwd) : path)}`;
}

const fileReadViews = new WeakMap<
  OrchestrationV2TurnItem,
  { readonly cwd: string; readonly view: FileReadView | null }
>();

/** A read's item as apps/web shows it expanded; null leaves its plain output. */
export function fileReadView(item: OrchestrationV2TurnItem, cwd: string): FileReadView | null {
  const cached = fileReadViews.get(item);
  if (cached !== undefined && cached.cwd === cwd) return cached.view;
  const excerpt =
    item.type === "dynamic_tool" && item.viewedImagePath ? null : fileReadExcerpt(item);
  const missing = excerpt === null ? fileReadNotFoundText(item, cwd) : null;
  const view: FileReadView | null =
    excerpt !== null
      ? { _tag: "Excerpt", excerpt }
      : missing !== null
        ? { _tag: "Missing", text: missing }
        : null;
  fileReadViews.set(item, { cwd, view });
  return view;
}

/** `fileReadView` for a read whose output came with the thread. */
export function workEntryFileRead(entry: WorkEntry, cwd: string): FileReadView | null {
  const item = itemByEntry.get(entry);
  return item === undefined || entry.action !== "read" || entry.fetch !== null
    ? null
    : fileReadView(item, cwd);
}

/** apps/web MessagesTimeline.logic workEntryDisplayLabel; paths read from `workspaceRoot`. */
function displayLabel(
  entry: WorkLogPresentationEntry,
  resolve: M = mSource,
  workspaceRoot?: string,
): string {
  if (entry.itemType === "system_notice") return entry.label;
  if (entry.itemType === "reasoning" || entry.tone === "thinking") {
    // split/join, not a global replace: V8 returns the replace result as a rope with a node per
    // word, and a long reasoning label held in its row costs ~10x its text.
    return entry.detail?.trim().split(/\s+/).join(" ") || entry.label;
  }
  const presentation = resolveWorkEntryToolPresentation(entry, undefined, resolve);
  if (presentation) return presentation.displayName;
  if (entry.itemType === "command_execution") {
    const description = workEntryCommandDescription(entry, resolve);
    if (description) return description;
  }
  if (entry.command?.trim()) return commandDisplayText(entry.command);
  const commandless = commandlessCommandLabel(
    entry,
    liveActivityToolStatus(entry.toolLifecycleStatus, false),
    resolve,
  );
  if (commandless) return commandless;
  const action = toolGroupAction(entry);
  const isSearch = action === "file-search" || action === "code-search" || action === "search";
  if (isSearch) {
    const searchLabel =
      entry.itemType === "file_search"
        ? entry.label
        : formatSearchToolLabel(toolDataRecord(entry), resolve);
    if (searchLabel) return searchLabel;
  }
  const readPaths =
    action === "read"
      ? readRawPaths(entry).map((path) => formatWorkspaceRelativePath(path, workspaceRoot))
      : [];
  if (readPaths[0]) return formatReadToolLabel(readPaths[0], readPaths.length - 1, resolve);
  const item = entry.structuredPayload;
  const providerRetry = item?.type === "error" && item.retry !== undefined;
  const title =
    item?.type === "dynamic_tool"
      ? dynamicToolTitle(item.toolName, item.input, item.title, resolve)
      : null;
  if (title) return title;
  const detail = entry.detail?.trim();
  const detailIsSearchOutput = isSearch && /[\r\n]/.test(detail ?? "");
  if (detail && !providerRetry && action !== "read" && !detailIsSearchOutput) return detail;
  const [firstPath] = entry.changedFiles ?? [];
  if (firstPath) {
    const path = formatWorkspaceRelativePath(firstPath, workspaceRoot);
    const count = entry.changedFiles!.length - 1;
    // apps/web: one created or edited file reads "Created …" or "Edited …".
    return count === 0
      ? (workEntryFileLabel(entry, resolve, path) ?? path)
      : resolve(
          msg`${plural({ count }, { one: gtPart`${{ path }} +${{ count }} more`, other: gtPart`${{ path }} +${{ count }} more` })}`,
        );
  }
  if (action === "read" && !entry.viewedImagePath) return resolve(msg("Read file"));
  const heading = normalizeCompactToolLabel(entry.toolTitle || entry.label);
  return `${heading.charAt(0).toUpperCase()}${heading.slice(1)}`;
}

// The item each projected work entry came from, so labels resolve in the language a row
// renders in rather than the one it was projected in.
const itemByEntry = new WeakMap<WorkEntry, OrchestrationV2TurnItem>();

/**
 * A work entry's label in `resolve`'s language, its paths from the thread's workspace root; English
 * for an entry with no item behind it.
 */
export function workEntryLabel(entry: WorkEntry, resolve: M, workspaceRoot?: string): string {
  const item = itemByEntry.get(entry);
  if (item === undefined || entry.answer.length > 0) return entry.label;
  if (item.type === "web_search" && item.patterns?.length) return entry.label;
  return displayLabel(presentationEntry(item, resolve), resolve, workspaceRoot || undefined);
}

type SubagentChild = {
  readonly threadId: ThreadId;
  readonly environmentId?: EnvironmentId;
  readonly title: string | null;
};

/**
 * apps/web readResponseSubagents: the subagents a response reported on. A result reaches the
 * thread as a message from the subagent's thread or a completion notice, so the inputs just
 * before the response decide it.
 */
function responseSubagents(
  projection: OrchestrationV2ThreadProjection,
  itemId: string,
): ReadonlyArray<ResponseSubagent> {
  const items = projection.visibleTurnItems;
  const isInput = (index: number) => {
    const type = items[index]?.item.type;
    return type === "user_message" || type === "notification";
  };
  let index = items.findIndex((projected) => projected.sourceItemId === itemId) - 1;
  while (index >= 0 && !isInput(index)) index -= 1;
  if (index < 0) return [];

  const byTask = new Map<string, SubagentChild>();
  const local = new Map<string, SubagentChild>();
  const remember = (
    taskId: string,
    childThreadId: ThreadId | null,
    remote:
      | {
          readonly threadId: ThreadId;
          readonly environmentId: EnvironmentId;
          readonly title?: string | undefined;
        }
      | undefined,
    title: string | null,
  ) => {
    if (childThreadId !== null) {
      const child = { threadId: childThreadId, title };
      byTask.set(taskId, child);
      local.set(childThreadId, child);
    } else if (remote) {
      byTask.set(taskId, {
        threadId: remote.threadId,
        environmentId: remote.environmentId,
        title: title ?? remote.title ?? null,
      });
    }
  };
  for (const { item } of items) {
    if (item.type === "subagent") {
      remember(item.subagentId, item.childThreadId, item.remoteChild, null);
    }
  }
  for (const subagent of projection.subagents) {
    remember(subagent.id, subagent.childThreadId, subagent.remoteChild, subagent.title);
  }

  const found = new Map<string, SubagentChild>();
  const add = (child: SubagentChild | undefined) => {
    if (child) found.set(`${child.environmentId ?? ""}:${child.threadId}`, child);
  };
  for (; index >= 0 && isInput(index); index -= 1) {
    const item = items[index]!.item;
    if (item.type === "notification") {
      if ("childThreadId" in item.source && item.source.childThreadId !== undefined) {
        const threadId = item.source.childThreadId;
        add(local.get(threadId) ?? { threadId, title: null });
      }
      for (const taskId of "taskIds" in item.source ? item.source.taskIds : []) {
        add(byTask.get(taskId));
      }
    } else if (item.type === "user_message") {
      const message = projection.messages.find(({ id }) => id === item.messageId);
      for (const taskId of message?.delegatedCompletion?.taskIds ?? []) add(byTask.get(taskId));
      // A sender counts only as this thread's subagent: a child's first message comes from its parent.
      if (item.senderThreadId !== undefined) add(local.get(item.senderThreadId));
    }
  }
  // apps/web falls back to the thread's shell title, which the timeline does not hold.
  return [...found.values()].map(({ title, ...child }) => ({
    ...child,
    // oxlint-disable-next-line t3code/no-untranslated-copy -- stored in the reply record sent to the agent, as apps/web's
    title: title?.trim() || "Agent",
  }));
}

/** apps/web liveWorkEntryLabel: a live entry in the present tense, such as "Running ls". */
export function liveWorkEntryLabel(
  entry: WorkEntry,
  resolve: M,
  workspaceRoot: string,
  active: boolean,
  windowsHost = false,
): string {
  const item = itemByEntry.get(entry);
  if (item === undefined) return entry.label;
  const presentation = presentationEntry(item, resolve);
  const status = liveActivityToolStatus(presentation.toolLifecycleStatus, active);
  if (presentation.itemType === "reasoning") {
    return (
      collapseWorkEntryWhitespace(presentation.detail ?? "") ||
      (status === "inProgress" ? resolve(msg("Thinking")) : resolve(msg("Thought")))
    );
  }
  const tool = resolveWorkEntryToolPresentation(
    { ...presentation, toolLifecycleStatus: status },
    undefined,
    resolve,
  );
  if (tool) return tool.displayName;
  const description = workEntryCommandDescription(presentation, resolve);
  if (description) return description;
  const command = presentation.command?.trim();
  if (command) {
    // A bare command on a Windows host runs in cmd or PowerShell, where `\` separates paths.
    const program = commandProgramName(command, windowsHost);
    if (program == null) return genericCommandStatusLabel(status, resolve);
    return resolve(
      status === "inProgress"
        ? msg`Running ${{ program }}`
        : status === "failed"
          ? msg`Failed ${{ program }}`
          : status === "declined"
            ? msg`Declined ${{ program }}`
            : status === "stopped"
              ? msg`Stopped ${{ program }}`
              : msg`Ran ${{ program }}`,
    );
  }
  return (
    commandlessCommandLabel(presentation, status, resolve) ??
    displayLabel(presentation, resolve, workspaceRoot || undefined)
  );
}

/** A thread a `t3_thread_read` call read, and how the call went (apps/web threadReadLabel). */
export interface ThreadRead {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** The title the call returned; the view looks the thread's own up. */
  readonly title: string | null;
  readonly status: "inProgress" | "completed" | "failed" | "declined" | "stopped";
}

/**
 * apps/web useThreadReadTarget + threadReadStatus: the thread an entry read, from
 * `sourceEnvironmentId`; `presentTense` is a live row's, which reads a finished call as running.
 */
export function workEntryThreadRead(
  entry: WorkEntry,
  sourceEnvironmentId: EnvironmentId,
  presentTense: boolean,
): ThreadRead | null {
  const item = itemByEntry.get(entry);
  const target = threadReadTarget(item, sourceEnvironmentId);
  if (item?.type !== "dynamic_tool" || target === null) return null;
  const status = t3ToolResultIndicatesFailure(item.output)
    ? "failed"
    : liveActivityToolStatus(lifecycleStatus(item), presentTense);
  // apps/web names no idle read.
  return status === "idle" ? null : { ...target.ref, title: target.title, status };
}

/** apps/web's live thought preview: the reasoning's first sentence or bold heading, as text. */
export function liveThoughtPreview(entry: WorkEntry): string {
  // apps/web THOUGHT_PREVIEW_SOURCE_MAX_LENGTH bounds what is read, after the latest heading is found.
  return liveThoughtLine(entry.output, (text) => text.slice(0, 8_192));
}

/** A work group's summary ("Ran 2 commands, read a file") in `resolve`'s language. */
export function workGroupSummary(
  row: Extract<ThreadRow, { _tag: "WorkGroup" }>,
  resolve: M,
): string {
  const items = row.entries.map((entry) => itemByEntry.get(entry));
  if (items.some((item) => item === undefined)) return row.summary;
  return summarizeToolGroup(
    items.map((item) => presentationEntry(item!, resolve)),
    resolve,
  ).summary;
}

/** apps/web QuestionAnswerHistory: each question with its answer, in question order. */
/**
 * A row's tool icon: the one its provider sent, else, as apps/web useMcpServerIcon, T3's icon
 * for the MCP server its source key (`mcp:<name>`) names.
 */
function toolIconFields(
  icon: ToolActivityIcon | undefined,
  sourceKey: string | undefined,
): { readonly toolIcon?: ToolActivityIcon; readonly mcpServer?: string } {
  if (icon !== undefined) return { toolIcon: icon };
  return sourceKey?.startsWith("mcp:") === true ? { mcpServer: sourceKey.slice(4) } : {};
}

/** apps/web's showDestructiveRowStyle: a severe or non-tool failure. */
function drawsDestructive(entry: WorkLogPresentationEntry): boolean {
  if (!workEntryDisplayIndicatesToolFailure(entry)) return false;
  return entry.itemType === "error" || !isToolLike(entry);
}

/** apps/web workLogEntryIsToolLike. */
function isToolLike(entry: WorkLogPresentationEntry): boolean {
  return (
    entry.tone === "tool" ||
    entry.tone === "thinking" ||
    entry.tone === "error" ||
    entry.command !== undefined ||
    entry.requestKind !== undefined
  );
}

function workEntryFor(
  item: OrchestrationV2TurnItem,
  presentation: WorkLogPresentationEntry,
  source: { readonly threadId: ThreadId; readonly itemId: TurnItemId },
) {
  const base: WorkEntry = {
    id: item.id,
    createdAt: presentation.createdAt,
    itemType: item.type,
    label: displayLabel(presentation),
    detail: item.type === "reasoning" ? "" : (presentation.detail ?? ""),
    command: presentation.command ?? "",
    status: item.status,
    failed: workEntryDisplayIndicatesToolFailure(presentation),
    action: toolGroupAction(presentation),
    output: "",
    fileName: "",
    diffStr: "",
    oldStr: "",
    newStr: "",
    additions: 0,
    deletions: 0,
    steps: [],
    answer: "",
    qa: [],
    links: [],
    fetch: turnItemNeedsDetailFetch(item)
      ? { ...source, revision: turnItemDetailRevision(item) }
      : null,
    ...toolIconFields(
      presentation.toolIcon ?? presentation.toolSource?.icon,
      presentation.toolSource?.key,
    ),
    ...(drawsDestructive(presentation) ? { destructive: true } : {}),
    ...(presentation.toolSurface === undefined ? {} : { surface: presentation.toolSurface }),
    tone: presentation.tone,
    icon: workEntryIconName(presentation),
    ...(isToolLike(presentation) ? {} : { toolLike: false }),
  };
  switch (item.type) {
    case "reasoning":
      return { ...base, output: item.text };
    case "thread_created":
      return {
        ...base,
        createdThread: { threadId: item.targetThreadId, title: item.title?.trim() || null },
      };
    case "command_execution":
      return {
        ...base,
        output: item.output ?? "",
        ...(item.savedOutputPath === undefined ? {} : { savedOutputPath: item.savedOutputPath }),
      };
    case "dynamic_tool":
      return {
        ...base,
        output: [stringify(item.input), stringify(item.output)].filter(Boolean).join("\n\n"),
      };
    case "file_search": {
      const failure = fileSearchFailureText(item);
      if (failure !== null) return { ...base, output: failure };
      const pattern = item.pattern?.trim() ?? "";
      return {
        ...base,
        output: (item.results ?? []).map((r) => r.fileName).join("\n"),
        ...(item.results?.length
          ? {
              fileSearch: {
                pattern: item.pattern ?? "",
                showPattern: pattern !== "" && !!item.title && !item.title.includes(pattern),
                results: item.results,
              },
            }
          : {}),
      };
    }
    case "web_search":
      return {
        ...base,
        // apps/web previews a search by what it searched for.
        label: item.patterns?.length ? item.patterns.join(", ") : base.label,
        output: (item.patterns ?? []).join("\n"),
        links: (item.results ?? []).map((r) => ({
          title: r.title ?? r.url ?? "",
          url: r.url ?? "",
          snippet: r.snippet ?? "",
        })),
      };
    case "file_change": {
      const diffStr = loneFileOperationPatch(item.diffStr ?? "", item.operation, item.changes);
      const oldStr = item.oldStr ?? "";
      const newStr = item.newStr ?? "";
      const counts =
        item.additions !== undefined || item.deletions !== undefined
          ? { additions: item.additions ?? 0, deletions: item.deletions ?? 0 }
          : countDiffLines({ diffStr, oldStr, newStr });
      return { ...base, fileName: item.fileName, diffStr, oldStr, newStr, ...counts };
    }
    case "todo_list":
      return { ...base, steps: item.steps.map((s) => ({ text: s.text, status: s.status })) };
    case "user_input_request":
      if (!item.questionAnswer) return base;
      const history = getQuestionAnswerHistory(item.questionAnswer, item.questions);
      return {
        ...base,
        label: getQuestionTextPreview(item.questionAnswer) || base.label,
        answer: history.preview,
        qa: history.entries.map((entry) => {
          const question = item.questions?.find((candidate) => candidate.id === entry.id);
          const value = item.questionAnswer?.answers[entry.id];
          const noneSelected =
            question?.multiSelect === true &&
            !question.required &&
            Array.isArray(value) &&
            value.length === 0;
          return {
            question: entry.question ?? "",
            text: noneSelected ? "" : entry.text,
            files: entry.attachments.map((attachment) => attachment.name),
            noneSelected,
          };
        }),
      };
    default:
      return base;
  }
}

type Attempt = OrchestrationV2ThreadProjection["attempts"][number];

/** `at` and `end` bound the item in time, for turn durations. */
type Entry = {
  readonly runId: RunId | null;
  readonly at: string;
  readonly end: string;
  readonly item: OrchestrationV2TurnItem;
  /** The run attempt that produced it (apps/web resolveAttempt), which a steer can supersede. */
  readonly attempt: Attempt | null;
} & (
  | { readonly kind: "user"; readonly row: ThreadRow; readonly steer: boolean }
  | { readonly kind: "notification"; readonly row: ThreadRow }
  | { readonly kind: "assistant"; readonly row: ThreadRow }
  | {
      readonly kind: "work";
      readonly entry: WorkEntry;
      readonly presentation: WorkLogPresentationEntry;
      /** The item's id when it stands in for work the server deferred. */
      readonly deferred: TurnItemId | null;
    }
  | { readonly kind: "card"; readonly row: ThreadRow }
  | { readonly kind: "standalone"; readonly row: ThreadRow }
);

// Row identity is what keeps a streamed token from re-rendering the whole timeline: each row is
// a child component skipped while its props are the same objects. Stream updates keep unchanged
// items by identity, so rows built from them are cached by item and reused while their inputs
// hold.
const workCache = new WeakMap<
  object,
  { readonly presentation: WorkLogPresentationEntry; readonly entry: WorkEntry }
>();
const rowCache = new WeakMap<object, { readonly sig: string; readonly row: ThreadRow }>();
const dividerCaches = {
  "fresh-session": new WeakMap<object, { readonly sig: string; readonly row: ThreadRow }>(),
  "thread-move": new WeakMap<object, { readonly sig: string; readonly row: ThreadRow }>(),
};
const extraRowCache = new WeakMap<object, { readonly sig: string; readonly row: ThreadRow }>();
const foldedRowCache = new WeakMap<
  ThreadRow,
  { readonly foldId: string; readonly row: ThreadRow }
>();
const groupCache = new WeakMap<
  WorkEntry,
  {
    readonly entries: ReadonlyArray<WorkEntry>;
    readonly foldId: string | null;
    readonly liveness: Liveness;
    readonly row: ThreadRow;
  }
>();

function cached(
  cache: WeakMap<object, { readonly sig: string; readonly row: ThreadRow }>,
  key: object,
  sig: string,
  build: () => ThreadRow,
): ThreadRow {
  const hit = cache.get(key);
  if (hit !== undefined && hit.sig === sig) return hit.row;
  const row = build();
  cache.set(key, { sig, row });
  return row;
}

function withFold(row: ThreadRow, foldId: string | null): ThreadRow {
  if (!("foldId" in row) || foldId === null) return row;
  const hit = foldedRowCache.get(row);
  if (hit !== undefined && hit.foldId === foldId) return hit.row;
  const folded = { ...row, foldId } as ThreadRow;
  foldedRowCache.set(row, { foldId, row: folded });
  return folded;
}

/** How a running group's live row reads, as apps/web's work-live row and its `active`. */
type Liveness = "none" | "active" | "idle";

function workGroupRow(
  pending: ReadonlyArray<Extract<Entry, { kind: "work" }>>,
  foldId: string | null,
  liveness: Liveness,
): ThreadRow {
  const entries = pending.map((p) => p.entry);
  const first = entries[0]!;
  const hit = groupCache.get(first);
  if (
    hit !== undefined &&
    hit.foldId === foldId &&
    hit.liveness === liveness &&
    hit.entries.length === entries.length &&
    hit.entries.every((entry, index) => entry === entries[index])
  ) {
    return hit.row;
  }
  const presentations = pending.map((p) => p.presentation);
  const { summary, hasFailure } = summarizeToolGroup(presentations);
  // apps/web's work-toggle row: the group's first tool source names its icon.
  const primarySourceEntry = presentations.find((p) => p.toolSource !== undefined);
  const primarySource = primarySourceEntry?.toolSource;
  const surface =
    primarySourceEntry?.toolSurface ?? presentations.findLast((p) => p.toolSurface)?.toolSurface;
  const groupIcon =
    (primarySource === undefined
      ? undefined
      : (presentations.find((p) => p.toolSource?.key === primarySource.key && p.toolIcon)
          ?.toolIcon ?? primarySource.icon)) ?? presentations.findLast((p) => p.toolIcon)?.toolIcon;
  const viewedImages = workEntriesViewedImages(presentations);
  const kind = toolGroupSummaryKind(presentations);
  const running =
    liveness === "none"
      ? undefined
      : latestRunningWork(pending, ({ entry, presentation }) =>
          isThreadActiveStatus(entry.status) ? presentation : null,
        );
  const row = ThreadRow.WorkGroup({
    id: `group:${first.id}`,
    foldId,
    summary,
    hasFailure,
    live: liveness !== "none",
    kind,
    icon: toolGroupSummaryIconName(kind),
    ...toolIconFields(groupIcon, primarySource?.key),
    ...(surface === undefined ? {} : { surface }),
    entries,
    ...(liveness === "idle" ? { idle: true } : {}),
    ...(running === undefined ? {} : { runningId: running.entry.id }),
    ...(viewedImages.length > 0 ? { viewedImages } : {}),
  });
  groupCache.set(first, { entries, foldId, liveness, row });
  return row;
}

/** apps/web workEntryIndicatesToolSuccess: a tool call that finished well. */
function indicatesToolSuccess(entry: WorkLogPresentationEntry): boolean {
  const toolLike =
    entry.tone === "tool" ||
    entry.tone === "thinking" ||
    entry.tone === "error" ||
    entry.command !== undefined ||
    entry.requestKind !== undefined;
  if (
    !toolLike ||
    workEntryIndicatesToolFailure(entry) ||
    (entry.tone === "thinking" && entry.itemType !== "reasoning")
  ) {
    return false;
  }
  const status = entry.toolLifecycleStatus;
  return (
    status !== "failed" &&
    status !== "declined" &&
    status !== "inProgress" &&
    status !== "stopped" &&
    status !== "idle"
  );
}

/**
 * apps/web latestToolKeepsActivityLive: the running turn's last group stays live while a step
 * runs, or after its last step succeeded; a failed last step ends it, anything else idles it.
 */
function groupLiveness(
  pending: ReadonlyArray<Extract<Entry, { kind: "work" }>>,
  awaitingApproval: boolean,
): Liveness {
  if (pending.some(({ entry }) => isThreadActiveStatus(entry.status))) return "active";
  const latest = pending.at(-1)?.presentation;
  if (latest === undefined) return "none";
  if (indicatesToolSuccess(latest)) return awaitingApproval ? "idle" : "active";
  if (latest.toolLifecycleStatus !== "declined" && workEntryDisplayIndicatesToolFailure(latest)) {
    return "none";
  }
  return "idle";
}

/** Rows a superseded attempt folds, by entry, and the fold row each anchor draws first. */
interface AttemptFolds {
  readonly idOf: ReadonlyMap<Entry, string>;
  readonly anchors: ReadonlyMap<
    Entry,
    { readonly id: string; readonly createdAt: string; readonly entries: ReadonlyArray<Entry> }
  >;
  readonly failedWork: ReadonlySet<string> | undefined;
  /** A pending approval keeps the running turn's last group from reading as live. */
  readonly awaitingApproval: boolean;
  /**
   * apps/web isHiddenDeferredTurnAnchor: anchors whose tool calls the setting hides. They stay so
   * their turn's fold still loads them, but draw no row of their own.
   */
  readonly hiddenAnchors: ReadonlySet<Entry>;
}

const NO_ATTEMPT_FOLDS: AttemptFolds = {
  idOf: new Map(),
  anchors: new Map(),
  failedWork: undefined,
  awaitingApproval: false,
  hiddenAnchors: new Set(),
};

/** apps/web session-logic resolveAttempt: an item's attempt, from its execution node's root. */
function attemptResolver(projection: OrchestrationV2ThreadProjection) {
  const byRoot = new Map(projection.attempts.map((attempt) => [attempt.rootNodeId, attempt]));
  const nodes = new Map(projection.nodes.map((node) => [node.id, node]));
  return (item: OrchestrationV2TurnItem): Attempt | null => {
    if (item.nodeId === null || item.runId === null || byRoot.size === 0) return null;
    let nodeId: OrchestrationV2TurnItem["nodeId"] = item.nodeId;
    const visited = new Set<string>();
    while (nodeId !== null && !visited.has(nodeId)) {
      visited.add(nodeId);
      const direct = byRoot.get(nodeId);
      if (direct?.runId === item.runId) return direct;
      const node = nodes.get(nodeId);
      if (node === undefined) return null;
      const root = byRoot.get(node.rootNodeId);
      if (root?.runId === item.runId) return root;
      nodeId = node.parentNodeId;
    }
    return null;
  };
}

/**
 * apps/web retainedAssistantReplyEntryIds: replies a steer cut short that still answered, which
 * stay in view. Only an explicit final phase, or a plain reply finished before the steer, counts.
 */
function retainedReplies(entries: ReadonlyArray<Entry>): ReadonlySet<Entry> {
  const retained = new Set<Entry>();
  const lastOutput = new Map<string, Entry>();
  for (const entry of entries) {
    const item = entry.item;
    if (item.type === "assistant_message" && item.phase === "final_answer") retained.add(entry);
    if (
      entry.attempt?.status !== "superseded" ||
      (entry.kind !== "assistant" && entry.kind !== "work") ||
      (entry.kind === "work" && entry.entry.itemType === "system_notice")
    ) {
      continue;
    }
    const previous = lastOutput.get(entry.attempt.id);
    const deferredEnd =
      previous?.kind === "work" ? previous.item.deferredWork?.lastOrdinal : undefined;
    if (deferredEnd !== undefined && deferredEnd > item.ordinal) continue;
    lastOutput.set(entry.attempt.id, entry);
  }
  for (const entry of lastOutput.values()) {
    const item = entry.item;
    const supersededAt = entry.attempt?.completedAt ?? null;
    if (
      entry.kind === "assistant" &&
      item.type === "assistant_message" &&
      !item.streaming &&
      item.phase === undefined &&
      item.status === "completed" &&
      item.completedAt !== null &&
      supersededAt !== null &&
      DateTime.isLessThan(item.completedAt, supersededAt)
    ) {
      retained.add(entry);
    }
  }
  return retained;
}

function isBlankReply(entry: Entry): boolean {
  return (
    entry.kind === "assistant" &&
    entry.row._tag === "AssistantMessage" &&
    !entry.row.streaming &&
    !/\S/.test(entry.row.text)
  );
}

/** apps/web withoutSupersededBlankReplies: an empty reply says nothing once its run has a real one. */
function withoutSupersededBlankReplies(entries: ReadonlyArray<Entry>): ReadonlyArray<Entry> {
  const answered = new Set(
    entries.flatMap((entry) =>
      entry.kind === "assistant" && entry.runId !== null && !isBlankReply(entry)
        ? [entry.runId]
        : [],
    ),
  );
  return entries.filter(
    (entry) => !isBlankReply(entry) || entry.runId === null || !answered.has(entry.runId),
  );
}

/** Labs: brief background updates fold once a newer reply replaces them. */
interface BackgroundUpdateFold {
  /** The wake notices joined to their turns. */
  readonly wakes: ReadonlySet<Entry>;
}

/** apps/web withoutSubagentDelegationRows: a delegate call whose run shows the child's own card. */
function subagentDelegationCalls(body: ReadonlyArray<Entry>): ReadonlySet<Entry> {
  const appOwnedRuns = new Set(
    body.flatMap(({ item }) =>
      item.type === "subagent" && item.origin === "app_owned" && item.runId !== null
        ? [item.runId]
        : [],
    ),
  );
  if (appOwnedRuns.size === 0) return new Set();
  return new Set(
    body.filter(
      ({ kind, item }) =>
        kind === "work" &&
        item.type === "dynamic_tool" &&
        item.runId !== null &&
        appOwnedRuns.has(item.runId) &&
        (item.status === "running" || item.status === "completed") &&
        compactDynamicToolOutput(item.output)?.isError !== true &&
        resolveT3McpToolDefinition(item.toolName)?.summaryAction === "delegate",
    ),
  );
}

/**
 * apps/web deriveFoldRetainedAssistantEntryIds: the replies a settled turn's fold keeps in view
 * besides its last one, by the shared rules, and with `background` the brief updates a newer
 * reply replaced. `body` is the turn after its prompt.
 */
function foldRetainedReplies(
  body: ReadonlyArray<Entry>,
  wakeRuns: ReadonlySet<RunId> = new Set(),
  background?: BackgroundUpdateFold,
): { readonly retained: ReadonlySet<Entry>; readonly superseded: ReadonlySet<Entry> } {
  const replies: Array<TurnFoldReplyEntry> = [];
  const byId = new Map<string, Entry>();
  // The mobile feed drops delegate calls too, so both clients count the same work.
  const delegations = background === undefined ? new Set<Entry>() : subagentDelegationCalls(body);
  let wakeRun: RunId | null = null;
  for (const entry of body) {
    if (delegations.has(entry)) continue;
    if (background !== undefined) {
      // Each wake notice starts its own part; one wake run can take several.
      if (background.wakes.has(entry)) {
        wakeRun = entry.runId;
        replies.push({ kind: "background-wake" });
        continue;
      }
      // A finished delegated task's notice left the timeline, so its run's start stands in.
      if (entry.runId !== null && entry.runId !== wakeRun && wakeRuns.has(entry.runId)) {
        wakeRun = entry.runId;
        replies.push({ kind: "background-wake" });
      }
    } else if (entry.runId !== null && entry.runId !== wakeRun && wakeRuns.has(entry.runId)) {
      // A subagent wake joined to this turn starts its own part, as apps/web's wake segments do.
      wakeRun = entry.runId;
      replies.push({ kind: "wake" });
      if (entry.kind === "notification") continue;
    }
    // As the fold's own parts: a message after output starts a new one.
    if (entry.kind === "user" || entry.kind === "notification") {
      const last = replies.at(-1);
      if (last !== undefined && last.kind !== "steer") replies.push({ kind: "steer" });
      continue;
    }
    if (entry.kind === "assistant") {
      const reply = assistantReplyEntry(entry);
      if (reply === null) continue;
      byId.set(reply.id, entry);
      replies.push(reply);
    } else if (entry.kind === "work" && entry.entry.answer.length > 0) {
      replies.push({ kind: "question-answer" });
    } else if (entry.kind === "work" && entry.entry.itemType === "reasoning") {
      replies.push({ kind: "reasoning" });
    } else {
      replies.push(turnItemFoldReplyEntry(entry.item));
    }
  }
  const entriesOf = (ids: ReadonlySet<string>) =>
    new Set(
      [...ids].flatMap((id) => {
        const entry = byId.get(id);
        return entry === undefined ? [] : [entry];
      }),
    );
  const superseded =
    background === undefined ? undefined : selectSupersededTurnFoldUpdateIds(replies);
  return {
    retained: entriesOf(selectRetainedTurnFoldAssistantIds(replies, undefined, superseded)),
    superseded: superseded === undefined ? new Set() : entriesOf(superseded),
  };
}

/** A reply as the shared fold rules read it; null for a blank one, which says nothing. */
function assistantReplyEntry(
  entry: Extract<Entry, { kind: "assistant" }>,
): Extract<TurnFoldReplyEntry, { kind: "assistant" }> | null {
  if (entry.row._tag !== "AssistantMessage" || isBlankReply(entry)) return null;
  const assistant = entry.item.type === "assistant_message" ? entry.item : undefined;
  return {
    kind: "assistant",
    id: entry.row.id,
    text: entry.row.text,
    hasAttachments: (assistant?.attachments?.length ?? 0) > 0,
    phase: assistant?.phase,
    delivery: assistant?.delivery,
  };
}

/**
 * apps/web deriveFoldReplies' fold targets: a wake joined to the turn that launched its subagents
 * starts its own fold when the answer before it stays in view, and brief wakes after it join that
 * fold. Runs missing from the map stay with the turn that launched them.
 */
function wakeFoldTargetsOf(
  entries: ReadonlyArray<Entry>,
  wakeTargets: ReadonlyMap<RunId, RunId>,
  wakes: ReadonlySet<Entry>,
  background: boolean,
): ReadonlyMap<RunId, RunId> {
  if (wakeTargets.size === 0) return new Map();
  const groups = new Map<
    RunId,
    { entries: Array<Entry>; wakeSegments: Array<{ startIndex: number; runId: RunId }> }
  >();
  for (const entry of entries) {
    if (entry.runId === null) continue;
    const runId = wakeTargets.get(entry.runId) ?? entry.runId;
    let group = groups.get(runId);
    if (group === undefined) {
      group = { entries: [], wakeSegments: [] };
      groups.set(runId, group);
    }
    if (entry.runId !== runId && group.wakeSegments.at(-1)?.runId !== entry.runId) {
      group.wakeSegments.push({ startIndex: group.entries.length, runId: entry.runId });
    }
    group.entries.push(entry);
  }
  const wakeRuns = new Set(wakeTargets.keys());
  const retained = new Set<string>();
  for (const group of groups.values()) {
    if (group.wakeSegments.length === 0) continue;
    const leading = group.entries.findIndex(
      (entry) => entry.kind !== "user" && entry.kind !== "notification",
    );
    if (leading === -1) continue;
    const replies = foldRetainedReplies(
      group.entries.slice(leading),
      wakeRuns,
      background ? { wakes } : undefined,
    );
    for (const entry of replies.retained) {
      if (entry.kind === "assistant") retained.add(entry.row.id);
    }
  }
  return wakeFoldTargets(groups, retained, (entry) =>
    entry.kind === "assistant" ? assistantReplyEntry(entry) : null,
  );
}

/** What a superseded attempt never folds: answers, results, open requests and live agents. */
function staysOutOfAttemptFold(entry: Entry): boolean {
  if (entry.kind === "user" || entry.kind === "notification" || isSystemNotice(entry)) return true;
  if (entry.kind === "work") return entry.entry.itemType === "thread_created";
  switch (entry.row._tag) {
    case "Divider":
    case "HtmlRender":
    case "McpApp":
    case "SentMessage":
    case "HomeWidget":
    case "SecretRequest":
    case "FeedbackRequest":
    case "LinkRequest":
    case "HandoffRequest":
    case "ApprovalRequest":
      return true;
    case "Subagent":
      return showsLiveAgents(entry);
    default:
      return false;
  }
}

/** apps/web deriveSupersededAttemptFolds: each superseded attempt's output under one fold row. */
function supersededAttemptFolds(
  entries: ReadonlyArray<Entry>,
  unfoldedRuns: ReadonlySet<string>,
  retained: ReadonlySet<Entry>,
): Pick<AttemptFolds, "idOf" | "anchors"> {
  if (!entries.some((entry) => entry.attempt?.status === "superseded")) {
    return { idOf: NO_ATTEMPT_FOLDS.idOf, anchors: NO_ATTEMPT_FOLDS.anchors };
  }
  const retainedAttempts = new Set(
    entries.flatMap((entry) =>
      entry.attempt !== null && retained.has(entry) ? [entry.attempt.id] : [],
    ),
  );
  const byAttempt = new Map<string, Array<Entry>>();
  for (const entry of entries) {
    const attempt = entry.attempt;
    if (
      attempt === null ||
      attempt.status !== "superseded" ||
      retainedAttempts.has(attempt.id) ||
      unfoldedRuns.has(attempt.runId) ||
      staysOutOfAttemptFold(entry)
    ) {
      continue;
    }
    byAttempt.set(attempt.id, [...(byAttempt.get(attempt.id) ?? []), entry]);
  }
  const idOf = new Map<Entry, string>();
  const anchors = new Map<
    Entry,
    { readonly id: string; readonly createdAt: string; readonly entries: ReadonlyArray<Entry> }
  >();
  for (const [attemptId, members] of byAttempt) {
    const id = `attempt-fold:${attemptId}`;
    for (const entry of members) idOf.set(entry, id);
    anchors.set(members[0]!, { id, createdAt: members[0]!.at, entries: members });
  }
  return { idOf, anchors };
}

function standsAlone({ entry, presentation }: Extract<Entry, { kind: "work" }>): boolean {
  return (
    entry.itemType === "todo_list" ||
    entry.itemType === "system_notice" ||
    entry.itemType === "notification" ||
    entry.answer.length > 0 ||
    presentation.tone === "error"
  );
}

/**
 * apps/web keeps these in view when their turn folds: cards still to act on, answers, and system
 * notices, which belong to no turn (MessagesTimeline.logic timelineEntryFoldRunId).
 */
function staysInFold(entry: Entry): boolean {
  if (isSystemNotice(entry)) return true;
  if (entry.kind === "work") return entry.entry.answer.length > 0;
  if (!("row" in entry)) return false;
  switch (entry.row._tag) {
    case "SecretRequest":
    case "FeedbackRequest":
    case "LinkRequest":
    case "Divider":
    case "Compaction":
      return true;
    default:
      return false;
  }
}

/** Appends a fold's rows in order: the ones a fold hides under `foldId`, the rest in view. */
function appendFolded(
  out: Array<ThreadRow>,
  entries: ReadonlyArray<Entry>,
  foldId: string | null,
  folds: AttemptFolds,
) {
  let run: Array<Entry> = [];
  let kept = false;
  const flush = () => {
    if (run.length > 0) appendSegment(out, run, kept ? null : foldId, false, folds);
    run = [];
  };
  for (const entry of entries) {
    const keep = foldId !== null && staysInFold(entry);
    if (keep !== kept) flush();
    kept = keep;
    run.push(entry);
  }
  flush();
}

/**
 * Folds consecutive work into groups; `foldId` marks rows a turn fold hides. A superseded
 * attempt's rows carry its fold's id instead, after the fold row its first one draws.
 */
function appendSegment(
  out: Array<ThreadRow>,
  entries: ReadonlyArray<Entry>,
  foldId: string | null,
  liveRun: boolean,
  folds: AttemptFolds,
  alone: ReadonlySet<Entry> = new Set(),
) {
  let pending: Array<Extract<Entry, { kind: "work" }>> = [];
  const flush = (isLast: boolean) => {
    if (pending.length === 0) return;
    const attemptFold = folds.idOf.get(pending[0]!);
    out.push(
      workGroupRow(
        pending,
        attemptFold ?? foldId,
        liveRun && isLast && attemptFold === undefined
          ? groupLiveness(pending, folds.awaitingApproval)
          : "none",
      ),
    );
    pending = [];
  };
  entries.forEach((entry, index) => {
    const anchor = folds.anchors.get(entry);
    if (anchor !== undefined) {
      flush(false);
      const deferredWork = deferredAnchors(anchor.entries);
      out.push(
        ThreadRow.AttemptFold({
          id: anchor.id,
          foldId,
          createdAt: anchor.createdAt,
          deferredWork,
          workFailed: deferredWork.some((id) => folds.failedWork?.has(id) === true),
        }),
      );
    }
    const attemptFold = folds.idOf.get(entry);
    if (entry.kind === "work" && folds.hiddenAnchors.has(entry)) {
      flush(index === entries.length - 1);
      return;
    }
    if (entry.kind === "work") {
      // As apps/web: notices, task lists and errors stand alone, and a group stays in one run
      // and one attempt.
      const single = standsAlone(entry) || alone.has(entry);
      const first = pending[0];
      if (
        single ||
        (first !== undefined &&
          (first.runId !== entry.runId ||
            first.attempt?.id !== entry.attempt?.id ||
            folds.idOf.get(first) !== attemptFold))
      ) {
        flush(false);
      }
      pending.push(entry);
      if (single || index === entries.length - 1) flush(index === entries.length - 1);
      return;
    }
    flush(false);
    out.push(withFold(entry.row, attemptFold ?? foldId));
  });
}

function rewindTargets(projection: OrchestrationV2ThreadProjection) {
  const repositoryScopes = new Set(
    projection.checkpointScopes.filter((scope) => scope.repositoryPath).map((scope) => scope.id),
  );
  const threadCheckpoints = projection.checkpoints.filter(
    (checkpoint) => !repositoryScopes.has(checkpoint.scopeId) && checkpoint.status !== "stale",
  );
  const byOrdinal = (ordinal: number) =>
    threadCheckpoints.findLast((checkpoint) =>
      ordinal === 0
        ? checkpoint.ordinalWithinScope === 0 && checkpoint.appRunOrdinal === null
        : checkpoint.appRunOrdinal === ordinal,
    );
  const ordinalByRun = new Map<string, number>();
  for (const checkpoint of threadCheckpoints) {
    if (checkpoint.runId !== null && checkpoint.appRunOrdinal !== null) {
      ordinalByRun.set(checkpoint.runId, checkpoint.appRunOrdinal);
    }
  }
  return { byOrdinal, ordinalByRun, hasStart: byOrdinal(0) !== undefined };
}

function contextChips(
  item: Extract<OrchestrationV2TurnItem, { type: "user_message" }>,
): ReadonlyArray<ContextChip> {
  const records = item.context?.records ?? [];
  return records.map((record): ContextChip => {
    const base = { id: record.contextId, kind: record.kind, label: record.label };
    const chip = (detail: string, threadId: ThreadId | null = null): ContextChip => ({
      ...base,
      detail,
      threadId,
      attachmentId: null,
      screenshot: null,
      annotation: null,
      review: null,
    });
    if ("payload" in record) return chip("");
    switch (record.kind) {
      case "image":
      case "file":
        return { ...chip(""), attachmentId: record.attachmentId };
      case "terminal":
        return chip(record.text);
      case "review-comment":
        return {
          ...chip(`${record.filePath} ${record.rangeLabel}\n${record.text}`),
          review: {
            sectionId: record.sectionId,
            sectionTitle: record.sectionTitle,
            filePath: record.filePath,
            rangeLabel: record.rangeLabel,
            text: record.text,
            diff: record.diff,
            ...(record.fenceLanguage !== undefined ? { fenceLanguage: record.fenceLanguage } : {}),
            ...(record.pullRequest !== undefined ? { pullRequest: record.pullRequest } : {}),
          },
        };
      case "element":
        return chip(`${record.tagName} on ${record.pageUrl}`);
      case "preview-annotation":
        return {
          ...chip(record.comment),
          screenshot: annotationScreenshot(records, record.screenshotContextId),
          annotation: record,
        };
      case "mention":
        return chip(record.path);
      case "thread":
        return {
          ...chip(record.title, record.threadId),
          threadEnvironmentId: record.environmentId,
        };
      case "response":
        return chip(record.citation.text);
      default:
        return chip("");
    }
  });
}

// apps/web resolvePreviewAnnotationImage: an annotation owns only the screenshot its record names.
function annotationScreenshot(
  records: ReadonlyArray<ComposerContextRecord>,
  screenshotContextId: string | undefined,
): ImageRef | null {
  if (screenshotContextId === undefined) return null;
  const screenshot = records.find((record) => record.contextId === screenshotContextId);
  return screenshot !== undefined && !("payload" in screenshot) && screenshot.kind === "image"
    ? {
        attachmentId: screenshot.attachmentId,
        name: screenshot.name,
        sizeBytes: screenshot.sizeBytes,
      }
    : null;
}

const isSnapShotSource = Schema.is(SnapShotSource);

// apps/web isImageAttachment: legacy file attachments with an image type are images too.
export const isImageAttachment = (attachment: ChatAttachment) =>
  attachment.type === "image" || (attachment.type === "file" && imageMimeType(attachment) !== null);

/** apps/web isFileAttachment: a file that is not one of those images. */
export const isFileAttachment = (
  attachment: ChatAttachment,
): attachment is Extract<ChatAttachment, { type: "file" }> =>
  attachment.type === "file" && !isImageAttachment(attachment);

function contextImages(
  item: Extract<OrchestrationV2TurnItem, { type: "user_message" }>,
): ReadonlyArray<ImageRef> {
  const imageRecords = (item.context?.records ?? []).flatMap((record) =>
    !("payload" in record) && record.kind === "image" ? [record] : [],
  );
  // apps/web reads the capture from the attachment; the image's record is what a copy carries.
  const snapShotOf = (attachmentId: string, source: SnapShotSource | undefined) => {
    const record = imageRecords.find((candidate) => candidate.attachmentId === attachmentId);
    const capture = source ?? record?.source;
    return capture === undefined ? {} : { snapShot: { source: capture, record: record ?? null } };
  };
  const attached = item.attachments.flatMap((attachment) =>
    isImageAttachment(attachment)
      ? [
          {
            attachmentId: attachment.id,
            name: attachment.name,
            sizeBytes: attachment.sizeBytes,
            ...snapShotOf(
              attachment.id,
              "source" in attachment && isSnapShotSource(attachment.source)
                ? attachment.source
                : undefined,
            ),
          },
        ]
      : [],
  );
  const fromContext = imageRecords.map((record) => ({
    attachmentId: record.attachmentId,
    name: record.name,
    sizeBytes: record.sizeBytes,
    ...snapShotOf(record.attachmentId, record.source),
  }));
  // A preview annotation's screenshot shows in its chip, not again beside the message.
  const seen = new Set(
    (item.context?.records ?? []).flatMap((record) =>
      !("payload" in record) && record.kind === "preview-annotation"
        ? [annotationScreenshot(item.context?.records ?? [], record.screenshotContextId)].flatMap(
            (screenshot) => (screenshot === null ? [] : [screenshot.attachmentId]),
          )
        : [],
    ),
  );
  return [...attached, ...fromContext].filter((image) => {
    if (seen.has(image.attachmentId)) return false;
    seen.add(image.attachmentId);
    return true;
  });
}

function messageFiles(
  item: Extract<OrchestrationV2TurnItem, { type: "user_message" }>,
): ReadonlyArray<FileRef> {
  return item.attachments.flatMap((attachment): ReadonlyArray<FileRef> => {
    if (isImageAttachment(attachment)) return [];
    const file = attachment.type === "file";
    return [
      {
        attachmentId: attachment.id,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        pastedText: file && "source" in attachment && attachment.source?._tag === "pasted-text",
        media: !file
          ? "other"
          : videoMimeType(attachment) !== null
            ? "video"
            : filePreviewKind(attachment) === "audio"
              ? "audio"
              : "file",
      },
    ];
  });
}

/** Work a fold is worth drawing for; a compaction alone stays in view and needs none. */
/** A system notice belongs to no turn: it never folds one, stays in view and adds no time. */
const isSystemNotice = (entry: Entry) =>
  entry.kind === "work"
    ? entry.entry.itemType === "system_notice"
    : "row" in entry && entry.row._tag === "Notice" && entry.row.inline;

const foldsWork = (entry: Entry) =>
  !isSystemNotice(entry) &&
  (entry.kind === "work" || (entry.kind === "card" && entry.row._tag !== "Compaction"));

const isSubagentCard = (entry: Entry) => "row" in entry && entry.row._tag === "Subagent";

/**
 * apps/web liveSubagentCardEntryIds: a small batch with an agent still running stays in view when
 * its turn settles; a larger one waits behind the fold, which counts it.
 */
function showsLiveAgents(entry: Entry): boolean {
  return (
    entry.kind === "card" &&
    entry.row._tag === "Subagent" &&
    entry.row.members.length <= INLINE_AGENT_LIMIT &&
    entry.row.members.some((member) => isOrchestrationV2WorkActive(member.status))
  );
}

const INLINE_AGENT_LIMIT = 3;

/** A turn's agents for its fold or working row: how many still run, when it launched any. */
function agentsOf(entries: ReadonlyArray<Entry>): { agents?: number } {
  let launched = false;
  let running = 0;
  // Follow-ups queued to one linked-environment thread are separate items but one agent.
  const remoteThreads = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== "card" || entry.row._tag !== "Subagent") continue;
    launched = true;
    for (const member of entry.row.members) {
      if (!isOrchestrationV2WorkActive(member.status)) continue;
      if (member.remote !== null) {
        const key = `${member.remote.environmentId}:${member.remote.threadId}`;
        if (remoteThreads.has(key)) continue;
        remoteThreads.add(key);
      }
      running += 1;
    }
  }
  return launched ? { agents: running } : {};
}

const subagentGroupCache = new WeakMap<
  ThreadRow,
  { readonly members: ReadonlyArray<ThreadRow>; readonly row: ThreadRow }
>();

/**
 * apps/web's subagent group: agents one provider turn launched together share one row, drawn
 * as a group when there are several.
 */
function groupSubagents(entries: ReadonlyArray<Entry>): Array<Entry> {
  const out: Array<Entry> = [];
  let batch: Array<Extract<Entry, { kind: "card" }>> = [];
  const flush = () => {
    const first = batch[0];
    if (first === undefined) return;
    if (batch.length === 1) {
      out.push(first);
    } else {
      const rows = batch.map((entry) => entry.row);
      const hit = subagentGroupCache.get(first.row);
      const row =
        hit !== undefined &&
        hit.members.length === rows.length &&
        hit.members.every((member, index) => member === rows[index])
          ? hit.row
          : ThreadRow.Subagent({
              id: first.row.id,
              foldId: null,
              runId: first.runId,
              members: rows.flatMap((member) => (member._tag === "Subagent" ? member.members : [])),
            });
      subagentGroupCache.set(first.row, { members: rows, row });
      out.push({ ...first, end: latestIso(batch.map((entry) => entry.end)) ?? first.end, row });
    }
    batch = [];
  };
  for (const entry of entries) {
    const previous = batch.at(-1);
    if (entry.kind !== "card" || entry.row._tag !== "Subagent") {
      flush();
      out.push(entry);
      continue;
    }
    if (
      previous !== undefined &&
      (previous.item.runId !== entry.item.runId ||
        previous.item.providerTurnId !== entry.item.providerTurnId)
    ) {
      flush();
    }
    batch.push(entry);
  }
  flush();
  return out;
}

/**
 * The words a model divider shows: each model by its catalog name in `names`, or its slug, or
 * else its provider instance; a handoff's sources, then where it went.
 */
export function dividerModelText(
  models: typeof ModelSwitch.Type | NonNullable<Extract<ThreadRow, { _tag: "Divider" }>["models"]>,
  names: Readonly<Record<string, string>>,
): string {
  const describe = (endpoint: DividerModel) =>
    [
      endpoint.model ? (names[endpoint.model] ?? endpoint.model) : endpoint.instanceId,
      endpoint.effort,
    ]
      .filter(Boolean)
      .join(" ");
  const to = describe(models.to);
  if (models.kind === "switch") return `${models.from.map(describe).join(", ")} → ${to}`;
  const sources = models.from.map(describe).join(", ");
  return sources.length > 0 ? `${sources} → ${to}` : to;
}

function latestIso(values: ReadonlyArray<string>): string | null {
  let latest: string | null = null;
  for (const value of values) if (value && (latest === null || value > latest)) latest = value;
  return latest;
}

function elapsedMs(from: string, to: string): number | null {
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/** As apps/web TimelineWorkEntryRow.logic workEntryIconName for notifications. */
function notificationIcon(
  item: Extract<OrchestrationV2TurnItem, { type: "notification" }>,
): Extract<ThreadRow, { _tag: "Notification" }>["icon"] {
  if (item.outcome === "failed") return "alert";
  switch (item.source.kind) {
    case "subagent":
    case "delegated_task":
      return "bot";
    case "command":
      return "terminal";
    case "monitor":
      return "eye";
    case "system":
      return "t3";
    default:
      return "zap";
  }
}

const statusCache = new Map<string, ThreadRow>();

/** The status row keeps its identity while it says the same, so the list skips it. */
function statusRow(threadId: ThreadId, settledAt: string | null, snoozedUntil: string | null) {
  const id = `status:${threadId}`;
  const hit = statusCache.get(id);
  if (hit?._tag === "Status" && hit.settledAt === settledAt && hit.snoozedUntil === snoozedUntil)
    return hit;
  const row = ThreadRow.Status({ id, settledAt, snoozedUntil });
  statusCache.set(id, row);
  return row;
}

export interface ThreadHistoryState {
  readonly hasEarlier: boolean;
  readonly loadingEarlier: boolean;
  readonly earlierError: string | null;
  /** Where the loaded history skips turns, oldest first. */
  readonly gaps?: ReadonlyArray<ThreadHistoryGapSeam> | undefined;
  /** Deferred-work anchors whose last load failed. */
  readonly failedWork?: ReadonlySet<string>;
  /** A sync is under way that can still add messages newer than the loaded copy. */
  readonly catchingUp?: boolean | undefined;
}

const NO_HISTORY: ThreadHistoryState = {
  hasEarlier: false,
  loadingEarlier: false,
  earlierError: null,
};

const deferredAnchors = (entries: ReadonlyArray<Entry>) =>
  entries.flatMap((entry) =>
    entry.kind === "work" && entry.deferred !== null ? [entry.deferred] : [],
  );

// The rows already carry every item; the detail keeps only what ThreadView's derivedOf reads
// (prompt history, turn count, diff files), so a snapshot doesn't hold the thread twice.
/**
 * apps/web groupTimelineEntriesByTurn's subagent wakes: a finished wake right after the turn that
 * launched every subagent it reports on joins that turn, unless its run is still answering
 * (`separate`). Returns each joined run's target and the wake notifications themselves.
 */
function subagentWakeTargets(
  entries: ReadonlyArray<Entry>,
  separate: ReadonlySet<RunId>,
  /** Labs: a pull request or monitor update joins the turn above it too. */
  foldBackgroundUpdates = false,
) {
  const wakeTargets = new Map<RunId, RunId>();
  const wakes = new Set<Entry>();
  const matcher = createSubagentWakeMatcher();
  const turns = new Set<RunId>();
  let previous: RunId | null = null;
  for (const entry of entries) {
    if (
      previous !== null &&
      entry.kind === "notification" &&
      entry.runId !== null &&
      entry.runId !== previous &&
      !separate.has(entry.runId) &&
      (matcher.matches(entry.item, previous) ||
        (foldBackgroundUpdates && turns.has(previous) && isMonitorWake(entry.item)))
    ) {
      wakeTargets.set(entry.runId, previous);
      wakes.add(entry);
      continue;
    }
    if (startsResponse(entry)) {
      previous =
        (foldBackgroundUpdates && entry.runId !== null
          ? wakeTargets.get(entry.runId)
          : undefined) ?? entry.runId;
      continue;
    }
    if (entry.kind === "user") continue;
    const runId = entry.runId === null ? null : (wakeTargets.get(entry.runId) ?? entry.runId);
    if (runId !== null) {
      matcher.record(entry.item, runId);
      turns.add(runId);
    }
    previous = runId;
  }
  return { wakeTargets, wakes };
}

/** apps/web timelineEntryStartsResponse: a prompt or a notification opens a response; a steer opens none. */
const startsResponse = (entry: Entry) =>
  (entry.kind === "user" && !entry.steer) || entry.kind === "notification";

/** apps/web workShownAsFinalAnswerOnly: what zen keeps besides the replies it picks. */
function zenKeeps(entry: Entry): boolean {
  switch (entry.kind) {
    case "user":
    case "notification":
    case "standalone":
      return true;
    case "assistant":
      return false;
    case "work":
      return entry.item.type === "user_input_request" && entry.item.questionAnswer !== undefined;
    case "card":
      switch (entry.row._tag) {
        case "Subagent":
        case "Notice":
          return false;
        case "ProviderError":
          // apps/web: a failure, or a provider error that no retry recovered.
          return (
            entry.item.type === "error" &&
            (entry.item.status !== "completed" || entry.item.retry === undefined)
          );
        default:
          return true;
      }
  }
}

/** apps/web deriveTerminalAssistantMessageIds: each response's last reply, async ones aside. */
function terminalReplies(entries: ReadonlyArray<Entry>): ReadonlySet<Entry> {
  const last = new Map<string, Entry>();
  let prompts = 0;
  for (const entry of entries) {
    if (entry.kind === "user") prompts += 1;
    if (entry.kind !== "assistant" || isAsyncReply(entry.item)) continue;
    last.set(entry.runId === null ? `unkeyed:${prompts}` : `turn:${entry.runId}`, entry);
  }
  return new Set(last.values());
}

/** apps/web deriveInFlightSteerAnswerIds: a steer's answer, once another reply follows it. */
function steerAnswers(entries: ReadonlyArray<Entry>): ReadonlySet<Entry> {
  const answers = new Set<Entry>();
  let awaitingReply = false;
  let candidate: Entry | null = null;
  for (const entry of entries) {
    if (entry.kind === "work" && entry.entry.itemType === "reasoning") continue;
    const reply = entry.kind === "assistant" ? entry : null;
    if (candidate !== null && reply !== null) answers.add(candidate);
    candidate = null;
    if (entry.kind === "user" && entry.steer) {
      awaitingReply = true;
    } else if (entry.kind === "user") {
      awaitingReply = false;
    } else if (reply !== null && awaitingReply) {
      candidate = reply;
      awaitingReply = false;
    }
  }
  return answers;
}

/** apps/web deriveFoldRetainedAssistantEntryIds across the thread: settled turns only. */
function threadFoldRetainedReplies(entries: ReadonlyArray<Entry>): ReadonlySet<Entry> {
  const retained = new Set<Entry>();
  let index = 0;
  while (index < entries.length) {
    const runId = entries[index]!.runId;
    let end = index;
    while (end < entries.length && entries[end]!.runId === runId) end += 1;
    const segment = entries.slice(index, end);
    index = end;
    if (segment.some((entry) => entry.item.type === "assistant_message" && entry.item.streaming)) {
      continue;
    }
    const leading = segment.findIndex(
      (entry) => entry.kind !== "user" && entry.kind !== "notification",
    );
    if (leading === -1) continue;
    for (const entry of foldRetainedReplies(segment.slice(leading)).retained) retained.add(entry);
  }
  return retained;
}

/**
 * apps/web timelineRowEntries for zen: final answers only. A running turn's replies wait for it
 * to end, but a steer's answer, a retained reply and the cited message still show.
 */
function zenEntries(
  entries: ReadonlyArray<Entry>,
  answeringRunId: string | null,
  answering: boolean,
  revealedMessageId: string | undefined,
): ReadonlyArray<Entry> {
  const answeringFrom = answering ? entries.findLastIndex(startsResponse) + 1 : entries.length;
  const terminal = terminalReplies(entries);
  const steered = steerAnswers(entries);
  const retained = retainedReplies(entries);
  const foldRetained = threadFoldRetainedReplies(entries);
  return entries.filter((entry, index) => {
    if (entry.kind !== "assistant") return zenKeeps(entry);
    return (
      (revealedMessageId !== undefined &&
        entry.item.type === "assistant_message" &&
        entry.item.messageId === revealedMessageId) ||
      steered.has(entry) ||
      retained.has(entry) ||
      ((terminal.has(entry) || foldRetained.has(entry)) &&
        index < answeringFrom &&
        (answeringRunId === null || entry.runId !== answeringRunId))
    );
  });
}

/** apps/web liveAnswerPreview: the opening line of the running response's latest reply or thought. */
function liveAnswerPreview(entries: ReadonlyArray<Entry>): string | null {
  const boundary = entries.findLastIndex(startsResponse);
  for (let index = entries.length - 1; index > boundary; index -= 1) {
    const entry = entries[index]!;
    const text =
      entry.kind === "assistant" && entry.row._tag === "AssistantMessage"
        ? entry.row.text
        : entry.kind === "work" && entry.entry.itemType === "reasoning"
          ? (entry.presentation.detail ?? "")
          : "";
    if (!text) continue;
    const line = liveThoughtLine(text);
    if (line !== "") return line;
  }
  return null;
}

const readByThreadView = (item: OrchestrationV2TurnItem) =>
  item.type === "user_message" || item.type === "checkpoint" || item.type === "file_change";

export function projectThreadSnapshot(
  projection: OrchestrationV2ThreadProjection,
  { failedWork, gaps = [], catchingUp = false, ...history }: ThreadHistoryState = NO_HISTORY,
  toolCallVisibility: ToolCallVisibility = "showAll",
  revealedMessageId?: string,
  /** The environment's provider instances, so a starting run names its instance. */
  providers?: ProviderDrivers,
  /** Labs: a brief background update folds once a newer reply replaces it; zen ignores it. */
  foldBackgroundUpdates = false,
  /**
   * No thread behind the view, as on a guest page: as apps/web, its requests read as answered
   * elsewhere and offer no form, and nothing offers a retry.
   */
  viewOnly = false,
): ThreadSnapshot {
  let attemptFolds = NO_ATTEMPT_FOLDS;
  const foldWork = (hidden: ReadonlyArray<Entry>) => {
    // A superseded attempt's own fold loads its work, not the turn's.
    const deferredWork = deferredAnchors(hidden.filter((entry) => !attemptFolds.idOf.has(entry)));
    return {
      deferredWork,
      workFailed: deferredWork.some((anchor) => failedWork?.has(anchor) === true),
    };
  };
  const detail = projectThreadDetail(projection, readByThreadView);
  const messageText = new Map(projection.messages.map((m) => [m.id as string, m.text]));
  const pendingRequests = new Map(
    projection.runtimeRequests
      .filter((r) => r.status === "pending")
      .map((r) => [r.id as string, r]),
  );
  const planStatus = new Map(
    projection.plans.map((plan) => [
      plan.id as string,
      "status" in plan ? String(plan.status) : "",
    ]),
  );
  const runById = new Map(projection.runs.map((run) => [run.id as string, run]));
  // The finished run the loaded history starts inside: its loaded rows cannot tell when it began.
  const cutOff = cutOffRun(
    history.hasEarlier ? projection.visibleTurnItems[0]?.item : undefined,
    projection.runs,
  );
  const rewind = rewindTargets(projection);
  // apps/web hasThreadStartCheckpoint: this thread's fork marker separates the paged parent
  // prefix from every local run; without it, older local runs may be paged out.
  const startLoaded =
    !history.hasEarlier ||
    projection.visibleTurnItems.some(
      (row) =>
        row.visibility === "synthetic" &&
        row.item.type === "fork" &&
        row.item.targetThreadId === projection.thread.id,
    );
  const retryableRuns = workspacePreparationRetryRunIds(projection.runs, projection.turnItems);
  // apps/web MessagesTimeline.logic embeddedResultRunIds: an empty reply beside these says nothing.
  const embeddedResultRuns = new Set<string>();
  for (const { item } of projection.visibleTurnItems) {
    if (
      item.runId !== null &&
      item.type === "dynamic_tool" &&
      ((item.status === "completed" && htmlRenderFromToolItem(item) !== undefined) ||
        mcpAppFromToolItem(item) !== undefined)
    ) {
      embeddedResultRuns.add(item.runId);
    }
  }
  const activeRun = projection.runs.find(
    (run) => isThreadActiveStatus(run.status) && run.status !== "queued",
  );
  const attemptOf = attemptResolver(projection);
  const liveSubagents = new Map(projection.subagents.map((agent) => [agent.id as string, agent]));

  const entries: Array<Entry> = [];
  const interruptedRuns = new Set<string | null>();
  const compactionRuns = new Map<string, OrchestrationV2IdleCompaction | null>();
  const compactedRuns = new Set<string>();
  const failedRuns = new Set<string>();
  const usageLimitedRuns = new Set<string>();
  let previousRunId: string | null = null;
  let nextGap = 0;
  for (const visible of projection.visibleTurnItems) {
    const item = visible.item as OrchestrationV2TurnItem;
    const runId = item.runId;
    if (turnItemIsWorkspacePreparation(item) && !item.deferredWork) continue;
    if (item.type === "checkpoint") continue;
    if (
      item.type === "user_message" &&
      item.inputIntent === "queued_turn" &&
      item.status === "pending"
    )
      continue;
    const createdAt = iso(item.startedAt ?? item.updatedAt);
    const time = { runId, at: createdAt, end: createdAt, item, attempt: attemptOf(item) };
    const local = visible.visibility === "local";
    const eventVisibility = viewOnly ? "inherited" : visible.visibility;
    // Turns across a gap are not adjacent, so a rewind there has no known previous turn.
    if (local && nextGap < gaps.length && item.ordinal >= gaps[nextGap]!.ordinal) {
      while (nextGap < gaps.length && item.ordinal >= gaps[nextGap]!.ordinal) nextGap += 1;
      previousRunId = null;
    }
    const card = (kind: "card" | "standalone", sig: string, build: () => ThreadRow) =>
      entries.push({ kind, ...time, row: cached(rowCache, item, sig, build) });
    switch (item.type) {
      case "user_message": {
        // A /compact turn shows as its compaction, or as a bare divider until one lands.
        const command = { role: "user", ...item };
        if (runId !== null && isCompactionCommandMessage(command)) {
          const reason = idleCompactionOf(command) ?? null;
          compactionRuns.set(runId, reason);
          // apps/web: a /compact turn still running reads "Compacting…" until its compaction lands.
          const pending = activeRun?.id === runId;
          entries.push({
            kind: "user",
            ...time,
            steer: false,
            row: cached(rowCache, item, pending ? "compacting" : "compaction", () =>
              ThreadRow.Compaction({
                id: `compaction:${runId}`,
                foldId: null,
                title: "",
                label: pending
                  ? reason
                    ? IDLE_COMPACTING_LABELS[reason]
                    : msg("Compacting context")
                  : msg("Context compaction"),
                before: null,
                after: null,
                failure: null,
                active: pending,
              }),
            ),
          });
          continue;
        }
        const run = runId ? runById.get(runId) : undefined;
        let target: RewindTarget | null = null;
        if (
          local &&
          runId !== null &&
          run !== undefined &&
          !isThreadActiveStatus(run.status) &&
          (item.inputIntent === "turn_start" || item.inputIntent === "queued_turn")
        ) {
          const ordinal =
            previousRunId === null
              ? rewind.hasStart && startLoaded && nextGap === 0
                ? 0
                : undefined
              : rewind.ordinalByRun.get(previousRunId);
          const checkpoint = ordinal === undefined ? undefined : rewind.byOrdinal(ordinal);
          if (checkpoint) {
            // The server refuses file restore outside an isolated worktree.
            const worktreePath = projection.thread.worktreePath;
            const restore =
              worktreePath === null
                ? null
                : rewindFileRestore({
                    projection,
                    checkpoint,
                    taskFolder: { projectIsWorktree: false },
                  });
            target = {
              checkpointId: checkpoint.id,
              scopeId: checkpoint.scopeId,
              canRestoreFiles: restore === "files",
              ...(restore === "repositories" && worktreePath !== null
                ? { repositoriesFrom: worktreePath }
                : {}),
            };
          }
        }
        if (runId !== null && local) previousRunId = runId;
        // apps/web UserMessageRow: a fresh session draws a divider above the message.
        const divider = (
          key: keyof typeof dividerCaches,
          fields: Partial<Extract<ThreadRow, { _tag: "Divider" }>>,
        ) =>
          entries.push({
            kind: "user",
            ...time,
            steer: false,
            row: cached(dividerCaches[key], item, key, () =>
              ThreadRow.Divider({
                id: `${key}:${item.id}`,
                foldId: null,
                label: "",
                detail: "",
                icon: "none",
                threadId: null,
                actionLabel: "",
                ...fields,
              }),
            ),
          });
        if (item.freshContext === true) {
          divider("fresh-session", { label: msg("New session"), icon: "eraser" });
        }
        const modelChange =
          item.modelSwitch === undefined ? null : resolveModelSwitchChange(item.modelSwitch, []);
        // The view names each model from the environment's catalog.
        const modelSwitch =
          item.modelSwitch === undefined || modelChange === null
            ? null
            : {
                kind: "switch" as const,
                from: [
                  {
                    model: modelChange.modelChanged ? item.modelSwitch.from.model : "",
                    instanceId: "",
                    effort: modelChange.effort?.from ?? "",
                  },
                ],
                to: {
                  model: modelChange.modelChanged ? item.modelSwitch.to.model : "",
                  instanceId: "",
                  effort: modelChange.effort?.to ?? "",
                },
              };
        const switchNote = modelSwitch === null ? {} : { modelSwitch };
        // apps/web ThreadMovedRow: a moved thread's first message is where it picks up.
        if (isThreadMoveMessage({ id: item.messageId, linkedSender: item.linkedSender })) {
          divider("thread-move", {
            label: msg("Thread moved"),
            detail: msg("from another machine"),
            detailSeparator: false,
            icon: "monitorUp",
            ...switchNote,
          });
          continue;
        }
        const text = item.text || messageText.get(item.messageId) || "";
        const presentation = resolveUserMessagePresentation({
          id: item.messageId,
          role: "user",
          text,
          createdBy: item.createdBy,
          creationSource: item.creationSource,
          scheduledTaskId: item.scheduledTaskId,
          context: item.context,
        });
        const sig = `${text.length}:${item.status}:${target?.checkpointId ?? ""}:${target?.canRestoreFiles ?? ""}:${target?.repositoriesFrom ?? ""}`;
        entries.push({
          kind: "user",
          ...time,
          steer: item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer",
          row: cached(rowCache, item, sig, () =>
            ThreadRow.UserMessage({
              id: item.id,
              messageId: item.messageId,
              runId,
              text: presentation.text,
              createdAt,
              attachments: messageFiles(item),
              images: contextImages(item),
              context: contextChips(item),
              ...((item.context?.records.length ?? 0) > 0
                ? { records: item.context?.records ?? [] }
                : {}),
              guest: item.context?.guest?.name ?? null,
              attribution: presentation.attribution,
              sender: item.linkedSender?.title?.trim() || null,
              ...(item.linkedSender === undefined && item.senderThreadId !== undefined
                ? { senderThreadId: item.senderThreadId }
                : {}),
              ...(presentation.scheduledTaskId === undefined
                ? {}
                : { scheduledTaskId: presentation.scheduledTaskId }),
              intent: item.inputIntent,
              unread: item.status === "pending",
              ...(item.status === "completed" ||
              item.status === "pending" ||
              item.status === "waiting"
                ? {}
                : { projectedStatus: item.status }),
              rewind: target,
              ...switchNote,
            }),
          ),
        });
        continue;
      }
      case "assistant_message": {
        const text = item.text || messageText.get(item.messageId) || "";
        const embedsResult = runId !== null && embeddedResultRuns.has(runId);
        const replySubagents = item.streaming ? [] : responseSubagents(projection, item.id);
        entries.push({
          kind: "assistant",
          ...time,
          end: iso(item.updatedAt),
          row: cached(
            rowCache,
            item,
            `${text.length}:${item.status}:${iso(item.updatedAt)}:${embedsResult}:${JSON.stringify(replySubagents)}`,
            () =>
              ThreadRow.AssistantMessage({
                id: item.id,
                messageId: item.messageId,
                foldId: null,
                runId,
                text,
                streaming: item.streaming,
                createdAt,
                updatedAt: iso(item.updatedAt),
                status: item.status,
                embedsResult,
                canFork: local && runId !== null && !item.streaming,
                ...(replySubagents.length > 0 ? { replySubagents } : {}),
                ...(item.mediaSizes === undefined ? {} : { mediaSizes: item.mediaSizes }),
              }),
          ),
        });
        continue;
      }
      case "proposed_plan":
        card("card", planStatus.get(item.planId) ?? "active", () =>
          ThreadRow.ProposedPlan({
            id: item.id,
            foldId: null,
            markdown: item.markdown,
            streaming: item.streaming,
            status: planStatus.get(item.planId) ?? "active",
          }),
        );
        continue;
      case "approval_request": {
        const request = pendingRequests.get(item.requestId);
        if (request !== undefined) {
          const live = request.responseCapability.type === "live";
          card("standalone", `pending:${live}`, () =>
            ThreadRow.ApprovalRequest({
              id: item.id,
              requestId: item.requestId,
              requestKind: item.requestKind,
              prompt: item.prompt ?? "",
              reason: item.reason ?? "",
              status: "pending",
              appName: item.appName ?? "",
              options:
                item.options?.map((option) => ({
                  decision: option.decision,
                  label: option.label,
                  warning: option.warning ?? null,
                  ...(option.scope === undefined ? {} : { scope: option.scope }),
                })) ?? null,
              live,
              fullAccessOverride: item.fullAccessOverride ?? null,
              pushHooks: item.pushHooks ?? null,
            }),
          );
          continue;
        }
        break;
      }
      case "subagent": {
        // apps/web reads the agent's live state from the projection's subagents.
        const member = subagentMemberOf(
          item,
          liveSubagents.get(item.subagentId),
          formatSubagentDisplayTitle(item.title ?? msg("Subagent")),
        );
        card("card", JSON.stringify(member), () =>
          ThreadRow.Subagent({ id: item.id, foldId: null, runId: item.runId, members: [member] }),
        );
        continue;
      }
      case "handoff_request": {
        const display = handoffRequestDisplay(item, eventVisibility, encode);
        card("standalone", display.kind === "answered" ? display.label : display.kind, () =>
          ThreadRow.HandoffRequest({
            id: item.id,
            foldId: null,
            label: display.kind === "pending" ? "" : display.label,
            icon: display.kind === "answered" ? (display.accepted ? "check" : "minus") : "lock",
            pending:
              display.kind === "pending"
                ? {
                    threadId: item.threadId,
                    itemId: item.id,
                    environmentId: item.environmentId ?? null,
                    projectId: item.projectId ?? null,
                  }
                : null,
          }),
        );
        continue;
      }
      case "error": {
        if (runId !== null && item.status === "failed" && item.parentItemId === null) {
          (item.failure.class === "usage_limit" ? usageLimitedRuns : failedRuns).add(runId);
        }
        const retryRunId =
          item.runId !== null &&
          retryableRuns.has(item.runId) &&
          item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE
            ? item.runId
            : null;
        card("card", `${item.status}:${retryRunId ?? ""}`, () =>
          ThreadRow.ProviderError({
            id: item.id,
            foldId: null,
            createdAt,
            status: item.status,
            usageLimit: item.failure.class === "usage_limit",
            resetAt: item.failure.resetAt ?? null,
            ...providerErrorPresentation(item),
            verificationUrl: item.failure.verificationUrl ?? null,
            ...(retryRunId === null ? {} : { retryRunId }),
          }),
        );
        continue;
      }
      case "system_notice":
        card("card", "", () =>
          ThreadRow.Notice({
            id: item.id,
            foldId: null,
            tone: item.level === "info" ? "info" : "warning",
            message: item.message,
            detail: "",
            inline: true,
            mcpSignIn:
              item.mcpSignIn !== undefined && item.providerThreadId !== null
                ? {
                    server: item.mcpSignIn.server,
                    providerThreadId: item.providerThreadId,
                    threadId: item.threadId,
                    noticeAt: DateTime.toEpochMillis(item.updatedAt),
                    requested: item.mcpSignIn.requested === true,
                  }
                : null,
          }),
        );
        continue;
      case "fork": {
        const fromRun = item.source.type === "run";
        card("standalone", "", () =>
          ThreadRow.Divider({
            id: item.id,
            foldId: null,
            label: fromRun ? msg("Forked from conversation") : msg("Conversation fork"),
            detail: "",
            icon: "fork",
            threadId: fromRun ? item.source.threadId : item.targetThreadId,
            actionLabel: fromRun ? msg("Open source conversation") : msg("Open fork"),
          }),
        );
        continue;
      }
      case "handoff": {
        // apps/web HandoffRow: the models it left, then the one it went to, each named by the
        // view from the catalog, or else by its provider instance.
        const { from, to } = resolveHandoffEndpoints(item, projection.runs);
        const endpoint = (value: {
          readonly instanceId: string;
          readonly model?: string | undefined;
        }) => ({ model: value.model?.trim() ?? "", instanceId: value.instanceId, effort: "" });
        const models = { kind: "handoff" as const, from: from.map(endpoint), to: endpoint(to) };
        card("standalone", "", () =>
          ThreadRow.Divider({
            id: item.id,
            foldId: null,
            label: msg("Context handoff"),
            detail: dividerModelText(models, {}),
            detailSeparator: false,
            models,
            icon: "handoff",
            threadId: null,
            actionLabel: "",
            ...(item.status === "failed" ? { failed: true } : {}),
          }),
        );
        continue;
      }
      case "run_interrupt_request":
        interruptedRuns.add(runId);
        continue;
      case "run_interrupt_result": {
        interruptedRuns.add(runId);
        const retryRunId =
          eventVisibility === "local" && item.runId !== null && retryableRuns.has(item.runId)
            ? item.runId
            : null;
        card("standalone", retryRunId ?? "", () =>
          ThreadRow.Divider({
            id: item.id,
            foldId: null,
            label: msg("Run interrupted"),
            detail: item.message,
            icon: "stop",
            threadId: null,
            actionLabel: "",
            workRow: true,
            ...(retryRunId === null ? {} : { retryRunId }),
          }),
        );
        continue;
      }
      case "compaction": {
        if (runId !== null) compactedRuns.add(runId);
        const reason = runId === null ? undefined : compactionRuns.get(runId);
        const tokens = contextCompactionTokenCounts(item);
        const failed = item.status === "failed";
        const compacted =
          !failed &&
          item.status !== "cancelled" &&
          item.status !== "interrupted" &&
          !isThreadActiveStatus(item.status);
        const active = isThreadActiveStatus(item.status);
        card("card", `${item.status}:${tokens?.after ?? ""}`, () =>
          ThreadRow.Compaction({
            id: item.id,
            foldId: null,
            title: compacted && reason ? IDLE_COMPACTION_TITLES[reason] : "",
            label:
              active && reason
                ? IDLE_COMPACTING_LABELS[reason]
                : contextCompactionLabel(item, encode),
            before: tokens === null ? null : (item.beforeTokenCount ?? null),
            after: tokens === null ? null : (item.afterTokenCount ?? null),
            failure: failed ? item.summary?.trim() || null : null,
            active,
          }),
        );
        continue;
      }
      case "notification":
        entries.push({
          kind: "notification",
          ...time,
          row: cached(rowCache, item, item.summary, () =>
            ThreadRow.Notification({
              id: item.id,
              foldId: null,
              summary: item.summary,
              icon: notificationIcon(item),
              childThreadId: notificationChildThreadId(item.source) ?? null,
              createdAt,
            }),
          ),
        });
        continue;
      case "secret_request": {
        const display = secretRequestDisplay(item, eventVisibility, encode);
        const reason = secretRequestReasonParts(item);
        card("standalone", display.kind, () =>
          ThreadRow.SecretRequest({
            id: item.id,
            threadId: item.threadId,
            label: item.label,
            reasonBefore: reason.before,
            link: reason.link,
            reasonAfter: reason.after,
            outcome:
              display.kind === "answered"
                ? display.outcome
                : display.kind === "pending-elsewhere"
                  ? "elsewhere"
                  : "pending",
            inputs: secretRequestInputs(item, encode),
            privacyNote: secretRequestPrivacyNote(item, encode),
            privacyLabel: secretRequestPrivacyLabel(item, encode),
            pending: display.kind === "pending",
            statusLabel: display.kind === "pending" ? "" : display.label,
          }),
        );
        continue;
      }
      case "feedback_request": {
        const display = feedbackRequestDisplay(item, eventVisibility, encode);
        const outcome =
          display.kind === "answered"
            ? display.outcome
            : display.kind === "pending-elsewhere"
              ? "elsewhere"
              : "pending";
        card("standalone", outcome, () =>
          ThreadRow.FeedbackRequest({
            id: item.id,
            threadId: item.threadId,
            fields: feedbackPreviewFields(item.preview, encode),
            traceSummary: item.preview.trace
              ? feedbackTraceSummary(item.preview.trace, encode)
              : "",
            conversationHint:
              item.conversationTrace === undefined
                ? null
                : feedbackConversationHint(item.conversationTrace, encode),
            outcome,
            pending: display.kind === "pending",
            statusLabel: display.kind === "pending" ? "" : display.label,
          }),
        );
        continue;
      }
      case "link_request": {
        const display = linkRequestDisplay(item, eventVisibility, (access) => access);
        card("standalone", display.kind, () =>
          ThreadRow.LinkRequest({
            id: item.id,
            threadId: item.threadId,
            reason: item.reason,
            url: item.url ?? "",
            targetEnvironmentId: item.environmentId ?? null,
            hint: item.hint ?? null,
            requestedAccess: item.requestedAccess ?? "approval-required",
            linkStatus: item.linkStatus,
            linkedLabel: item.linkedLabel ?? null,
            linkedAccess: item.linkedAccess ?? null,
            failure: item.failure ?? null,
            local: eventVisibility === "local",
            pending: display.kind === "pending",
            statusLabel: display.kind === "pending" ? "" : display.label,
          }),
        );
        continue;
      }
      case "dynamic_tool": {
        if (item.status !== "completed") break;
        const htmlRender = htmlRenderFromToolItem(item);
        if (htmlRender !== undefined) {
          card("card", "", () =>
            ThreadRow.HtmlRender({
              id: item.id,
              foldId: null,
              attachmentId: htmlRender.attachmentId,
              title: htmlRender.title,
              height: htmlRenderFitHeight(htmlRender, HTML_RENDER_COLUMN_WIDTH),
            }),
          );
          continue;
        }
        const homeWidgetId = homeWidgetIdFromToolItem(item);
        if (homeWidgetId !== undefined) {
          card("card", "", () =>
            ThreadRow.HomeWidget({ id: item.id, foldId: null, widgetId: homeWidgetId }),
          );
          continue;
        }
        const sent = sentMessageFromToolItem(item);
        if (sent !== undefined) {
          card("card", "", () => ThreadRow.SentMessage({ id: item.id, foldId: null, text: sent }));
          continue;
        }
        break;
      }
      default:
        break;
    }
    let work = workCache.get(item);
    if (work === undefined) {
      const presentation = presentationEntry(item);
      work = {
        presentation,
        entry: workEntryFor(item, presentation, {
          threadId: visible.sourceThreadId,
          itemId: visible.sourceItemId,
        }),
      };
      workCache.set(item, work);
      itemByEntry.set(work.entry, item);
    }
    entries.push({
      kind: "work",
      ...time,
      ...work,
      deferred: item.deferredWork ? visible.sourceItemId : null,
    });
    const app = item.type === "dynamic_tool" ? mcpAppFromToolItem(item) : undefined;
    if (app !== undefined) {
      const revision = turnItemDetailRevision(item);
      entries.push({
        kind: "card",
        ...time,
        row: cached(extraRowCache, item, revision, () =>
          ThreadRow.McpApp({
            id: `mcp-app:${item.id}`,
            foldId: null,
            threadId: visible.sourceThreadId,
            itemId: visible.sourceItemId,
            revision,
            server: app.server,
            appJson: JSON.stringify(app),
          }),
        ),
      });
    }
  }

  // A /compact turn whose compaction landed shows only that compaction. One compacting on return
  // shows in the working row instead, as apps/web's activeCompactionRunId.
  const compactingOnReturn =
    activeRun !== undefined && compactionRuns.get(activeRun.id) === "onReturn"
      ? activeRun.id
      : null;
  const shown = entries.filter(
    (entry) =>
      !(
        "row" in entry &&
        entry.row._tag === "Compaction" &&
        entry.runId !== null &&
        ((entry.kind === "user" && compactedRuns.has(entry.runId)) ||
          (entry.runId === compactingOnReturn && entry.row.active))
      ),
  );
  const latestRun = deriveThreadActivityRun(projection, providers);
  const zen = toolCallVisibility === "zen";
  const turnEnded = latestRun?.turnEnded === true;
  // apps/web timelineRowEntries: the tool calls the setting hides, except a deferred turn's
  // anchor, which keeps its fold reachable.
  const hidesTools = toolCallVisibility === "hideSuccessful" || toolCallVisibility === "hideAll";
  const hiddenAnchors = new Set<Entry>();
  const blankless = withoutSupersededBlankReplies(shown);
  const visibleEntries = zen
    ? zenEntries(
        blankless,
        activeRun !== undefined && !turnEnded ? activeRun.id : null,
        activeRun !== undefined && !turnEnded,
        revealedMessageId,
      )
    : blankless.filter((entry) => {
        if (
          !hidesTools ||
          entry.kind !== "work" ||
          !workEntryHiddenByToolCallVisibility(entry.presentation, toolCallVisibility)
        ) {
          return true;
        }
        if (entry.item.deferredWork?.deferredTurn !== true) return false;
        hiddenAnchors.add(entry);
        return true;
      });
  // apps/web: a compaction replaces the one shown right before it in the same run, unless that
  // one failed.
  const isCompaction = (entry: Entry | undefined): entry is Entry =>
    entry !== undefined && "row" in entry && entry.row._tag === "Compaction";
  const kept = visibleEntries.filter((entry, index) => {
    const next = visibleEntries[index + 1];
    return !(
      isCompaction(entry) &&
      isCompaction(next) &&
      next.runId === entry.runId &&
      entry.item.status !== "failed"
    );
  });
  // apps/web: a steer the agent has not read yet starts no reply, so it waits below the running
  // turn's work and live row instead of splitting them, until the provider places it.
  const isPendingSteer = (entry: Entry): entry is Extract<Entry, { kind: "user" }> =>
    entry.kind === "user" &&
    entry.steer &&
    entry.row._tag === "UserMessage" &&
    entry.row.unread &&
    activeRun !== undefined &&
    !turnEnded &&
    entry.runId === activeRun.id;
  const pendingSteers = kept.filter(isPendingSteer);
  // apps/web: a secret request this thread still waits on stays below newer replies, in view.
  const isPendingSecret = (entry: Entry): entry is Extract<Entry, { kind: "standalone" }> =>
    entry.kind === "standalone" && entry.row._tag === "SecretRequest" && entry.row.pending;
  const pendingSecrets = kept.filter(isPendingSecret);
  entries.length = 0;
  entries.push(
    ...groupSubagents(
      pendingSteers.length === 0 && pendingSecrets.length === 0
        ? kept
        : kept.filter((entry) => !isPendingSteer(entry) && !isPendingSecret(entry)),
    ),
  );
  const background = foldBackgroundUpdates && !zen;
  const { wakeTargets, wakes } = subagentWakeTargets(
    kept,
    new Set([
      ...projection.runs.filter((run) => isThreadActiveStatus(run.status)).map((run) => run.id),
      ...(latestRun !== null && latestRun.status !== "completed" ? [latestRun.runId] : []),
    ]),
    background,
  );
  const foldTargets = wakeFoldTargetsOf(entries, wakeTargets, wakes, background);
  const runOf = (entry: Entry) =>
    entry.runId === null
      ? null
      : (foldTargets.get(entry.runId) ?? wakeTargets.get(entry.runId) ?? entry.runId);
  // apps/web: a wake that starts its own fold is a response of its own, its notice above its work.
  for (const wake of wakes) {
    if (wake.runId !== null && foldTargets.get(wake.runId) === wake.runId) wakes.delete(wake);
  }
  const wakeRuns: ReadonlySet<RunId> = new Set(
    [...wakeTargets.keys()].filter((run) => foldTargets.get(run) !== run),
  );
  // apps/web: the launching turn already shows the result of every task a finished wake reports.
  for (const wake of wakes) {
    const item = wake.item;
    if (
      item.type === "notification" &&
      item.outcome === "completed" &&
      item.source.kind === "delegated_task"
    ) {
      const at = entries.indexOf(wake);
      if (at !== -1) entries.splice(at, 1);
    }
  }

  // Split into run segments and fold settled turns behind "Worked for", as apps/web
  // MessagesTimeline.logic deriveTurnFolds; zen folds none.
  // Usage-limit pauses keep their folds; any other failure itemizes the run's work.
  const itemized = new Set(failedRuns);
  if (latestRun?.status === "failed" && !usageLimitedRuns.has(latestRun.runId)) {
    itemized.add(latestRun.runId);
  }
  const retained = retainedReplies(entries);
  attemptFolds = {
    ...supersededAttemptFolds(entries, itemized, retained),
    failedWork,
    awaitingApproval: pendingRequests.size > 0,
    hiddenAnchors,
  };
  const rows: Array<ThreadRow> = [];
  let index = 0;
  while (index < entries.length) {
    const runId = runOf(entries[index]!);
    let end = index;
    while (end < entries.length && runOf(entries[end]!) === runId) end += 1;
    const segment = entries.slice(index, end);
    index = end;
    const run = runId ? runById.get(runId) : undefined;
    const active = run !== undefined && isThreadActiveStatus(run.status);
    // A finished wake folds with the turn that launched its subagents; another notice from a
    // wake's run stays in view where it is, as apps/web's response boundaries do.
    const isBreak = (entry: Entry) =>
      entry.kind === "user" ||
      (entry.kind === "notification" && !wakes.has(entry) && entry.runId === runId);
    const foreignNotices = segment.filter(
      (entry) => entry.kind === "notification" && !wakes.has(entry) && entry.runId !== runId,
    );
    const leading = segment.findIndex((entry) => !isBreak(entry));
    const start = leading === -1 ? segment.length : leading;
    for (const entry of segment.slice(0, start)) if (entry.kind !== "work") rows.push(entry.row);
    const body = segment.slice(start);
    // An async notification mid-turn is not the turn's answer, as apps/web's fold reads it.
    const terminal = body.findLastIndex(
      (entry) => entry.kind === "assistant" && !isAsyncReply(entry.item),
    );
    const hiddenEnd = terminal === -1 ? body.length : terminal;
    const hides = body.slice(0, hiddenEnd).some(foldsWork);
    // Paged-in history has no run records; its turns fold all the same, as apps/web's do. A
    // stopped run stays itemized only until a newer run starts.
    const stoppedAndLatest =
      interruptedRuns.has(runId) && (latestRun === null || latestRun.runId === runId);
    if (zen || runId === null || active || stoppedAndLatest || !hides) {
      appendSegment(rows, body, null, active, attemptFolds);
      continue;
    }
    // A subagent card after the answer was spawned once the turn settled; it adds no turn time.
    const turnEntries = body.filter(
      (entry, at) =>
        entry.kind !== "user" &&
        entry.kind !== "notification" &&
        !isSystemNotice(entry) &&
        !(at > terminal && isSubagentCard(entry)),
    );
    const lastEnd = latestIso(turnEntries.map((entry) => entry.end));
    // A steer above the loaded work is a boundary too, so the cut off start goes first.
    const boundary =
      (cutOff?.id === runId && cutOff.startedAt ? DateTime.formatIso(cutOff.startedAt) : null) ??
      segment[start - 1]?.at ??
      turnEntries[0]?.at ??
      null;
    const latest = latestRun?.runId === runId ? latestRun : null;
    // Wake runs folded into this turn count their own time, not the wait before them.
    const spans: Array<{ runId: RunId; at: number; start: string | null }> = [
      { runId, at: 0, start: boundary },
    ];
    body.forEach((entry, at) => {
      if (entry.runId !== null && entry.runId !== runId && spans.at(-1)!.runId !== entry.runId) {
        spans.push({ runId: entry.runId, at, start: entry.at });
      }
    });
    const durationMs = spans.reduce<number | null>((total, span, spanIndex) => {
      if (total === null) return null;
      const nextAt = spans[spanIndex + 1]?.at;
      const spanEnd =
        nextAt === undefined
          ? lastEnd
          : (latestIso(
              body
                .slice(span.at, nextAt)
                .filter((entry) => turnEntries.includes(entry))
                .map((entry) => entry.end),
            ) ?? span.start);
      const spanMs =
        latestRun?.runId === span.runId && latestRun.startedAt && latestRun.completedAt
          ? elapsedMs(latestRun.startedAt, latestRun.completedAt)
          : span.start !== null && spanEnd !== null
            ? elapsedMs(span.start, spanEnd)
            : null;
      return spanMs === null ? null : total + spanMs;
    }, 0);

    // A steer after the turn has output splits it: the steer stays visible and the work after
    // it folds under its own "Continued for" row.
    // apps/web: a failed turn folds too, its failure kept in view.
    const replies = foldRetainedReplies(body, wakeRuns, background ? { wakes } : undefined);
    const kept = new Set([
      ...[...retained].filter((entry) => !replies.superseded.has(entry)),
      ...replies.retained,
      // A wake that ended without a reply is still the newest update.
      ...(background
        ? body.filter((entry, at) => wakes.has(entry) && (terminal === -1 || at > terminal))
        : []),
      ...body.filter((entry) => isRunFailure(entry.item)),
      ...body.filter(showsLiveAgents),
      ...foreignNotices,
    ]);
    // Work after the answer that is still running or failed stands alone, outside any group.
    const alone = new Set(
      body.filter(
        (entry, at) =>
          at > terminal &&
          entry.kind === "work" &&
          !workEntryIsFoldableTrailingActivity(entry.presentation),
      ),
    );
    type Break = Extract<Entry, { kind: "user" | "notification" }>;
    const parts: Array<{ breaks: Array<Break>; entries: Array<[Entry, number]> }> = [
      { breaks: [], entries: [] },
    ];
    body.forEach((entry, at) => {
      const part = parts.at(-1)!;
      if (isBreak(entry) && (entry.kind === "user" || entry.kind === "notification")) {
        if (part.entries.length > 0) parts.push({ breaks: [entry], entries: [] });
        else part.breaks.push(entry);
      } else {
        part.entries.push([entry, at]);
      }
    });
    parts.forEach((part, partIndex) => {
      for (const entry of part.breaks) rows.push(entry.row);
      // apps/web: a reply a steer cut short but that still answered stays in view.
      const hidden = part.entries
        .filter(([entry, at]) => at < hiddenEnd && !kept.has(entry))
        .map(([entry]) => entry);
      const shown = part.entries
        .filter(([entry, at]) => at >= hiddenEnd || kept.has(entry))
        .map(([entry]) => entry);
      const lead = part.breaks.at(-1);
      const own = part.entries.map(([entry]) => entry);
      let foldId: string | null = null;
      // apps/web: work a steer split off folds on its own, so the part before it folds only
      // when it hid some too.
      if (partIndex === 0 && (parts.length === 1 || hidden.some(foldsWork))) {
        foldId = `fold:${runId}`;
        rows.push(
          ThreadRow.TurnFold({
            id: foldId,
            durationMs,
            createdAt: boundary ?? "",
            variant: latest?.status === "interrupted" ? "stopped" : "worked",
            ...foldWork(hidden),
            // Each fold counts the agents it holds, as apps/web.
            ...agentsOf(own),
          }),
        );
      } else if (lead !== undefined && hidden.some(foldsWork)) {
        foldId = `fold:${runId}:steer:${lead.row.id}`;
        const partEnd = latestIso(
          part.entries
            .filter(([entry, at]) => !(at > terminal && isSubagentCard(entry)))
            .map(([entry]) => entry.end),
        );
        rows.push(
          ThreadRow.TurnFold({
            id: foldId,
            durationMs: elapsedMs(lead.at, partEnd ?? lead.at),
            createdAt: lead.at,
            variant: "continued",
            ...foldWork(hidden),
            ...agentsOf(own),
          }),
        );
      }
      appendFolded(rows, hidden, foldId, attemptFolds);
      appendSegment(rows, shown, null, false, attemptFolds, alone);
    });
  }

  // apps/web zenAnswerLanded: once the turn ended with its answer in view, nothing is working.
  const endedRunId = turnEnded ? (latestRun?.runId ?? null) : null;
  const zenAnswerLanded =
    zen &&
    endedRunId !== null &&
    entries.findLastIndex((entry) => entry.runId === endedRunId) >
      entries.findLastIndex(startsResponse);
  if (activeRun && !zenAnswerLanded) {
    // apps/web activeTurnHeaderIndex: the row heads the running turn, after the message that
    // started it (a steer starts none).
    const boundary = rows.findLastIndex(
      (row) =>
        (row._tag === "UserMessage" &&
          row.intent !== "steer" &&
          row.intent !== "promoted_queued_to_steer") ||
        row._tag === "Notification",
    );
    rows.splice(
      boundary + 1,
      0,
      ThreadRow.Working({
        id: `working:${activeRun.id}`,
        startedAt: iso(activeRun.workStartedAt ?? activeRun.startedAt ?? activeRun.requestedAt),
        ...(activeRun.status === "preparing" ? { preparing: true } : {}),
        compacting: compactingOnReturn !== null,
        ...agentsOf(entries.filter((entry) => runOf(entry) === activeRun.id)),
      }),
    );
  }

  // apps/web's thinking row: the running turn shows nothing live, no reply streams and nothing
  // waits on the user.
  if (activeRun && activeRun.status !== "preparing" && compactingOnReturn === null && !turnEnded) {
    const last = rows.at(-1);
    const live =
      last !== undefined &&
      ((last._tag === "WorkGroup" && last.live && last.idle !== true) ||
        (last._tag === "AssistantMessage" && last.streaming));
    const awaiting =
      pendingRequests.size > 0 || rows.some((row) => row._tag === "SecretRequest" && row.pending);
    // apps/web ChatView providerStartingRun: until the provider answers, the row names it.
    const starting =
      latestRun?.runId === activeRun.id && latestRun.providerStartingLabelMsg !== undefined
        ? {
            label: asText(latestRun.providerStartingLabelMsg),
            driver: latestRun.providerStarting?.driver ?? "",
          }
        : null;
    // apps/web: zen hides the work, so the row reads the opening of the reply or thought instead.
    const preview = zen ? liveAnswerPreview(shown) : null;
    if (!live && !awaiting) {
      const waitingOn = runningSubagentsAtRunTail(projection.visibleTurnItems, activeRun.id);
      rows.push(
        ThreadRow.Thinking({
          id: `thinking:${activeRun.id}`,
          ...(starting === null ? {} : { starting }),
          ...(preview === null ? {} : { preview }),
          ...(waitingOn > 0 ? { waitingOn } : {}),
        }),
      );
    }
  }
  for (const secret of pendingSecrets) rows.push(secret.row);
  for (const steer of pendingSteers) rows.push(steer.row);

  const settledAt =
    projection.thread.settledOverride === "settled" ? iso(projection.thread.settledAt) : null;
  const snoozedUntil = iso(projection.thread.snoozedUntil) || null;
  if (settledAt !== null || snoozedUntil !== null) {
    rows.push(statusRow(projection.thread.id, settledAt, snoozedUntil));
  }

  const activeProviderThread = projection.providerThreads.find(
    (thread) => thread.id === projection.thread.activeProviderThreadId,
  );
  const liveUsage = latestProviderTurnTokenUsage(
    keptProviderTurns(projection),
    projection as never,
    activeProviderThread,
  );
  const context = deriveLatestContextWindowSnapshot(
    projection.visibleTurnItems as never,
    liveUsage,
    activeProviderThread,
  );
  const driver =
    projection.providerSessions.find(
      (session) => session.providerInstanceId === projection.thread.providerInstanceId,
    )?.driver ?? projection.thread.providerInstanceId;

  const runtime = deriveThreadStructureRuntime(projection);
  const missingPath = missingWorkspacePath(runtime?.lastError);

  const queuedRuns = projection.runs
    .filter((run) => run.status === "queued")
    .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal));
  const queueHeld = queuedRuns.some((run) => run.queueHeld === true);
  const resumableRunId = deriveResumableRunId(projection, runtime);

  return {
    detail,
    rows: withAssistantMeta(rows, projection, entries),
    meta: {
      latestRun: latestRun === null ? null : { runId: latestRun.runId, status: latestRun.status },
      queued: queuedMessages(projection),
      guestShare: projection.thread.guestShare ?? null,
      queueHeld,
      rewoundEdits: rewoundEditsOf(projection),
      contextUsage: context
        ? {
            usedTokens: context.usedTokens,
            maxTokens: context.maxTokens ?? null,
            usedPercentage: context.usedPercentage,
            updatedAt: context.updatedAt,
            promptCacheTtlMs: liveUsage?.promptCacheTtlMs ?? null,
            driver,
          }
        : null,
      resumeCompactionDismissed: hasDismissedResumeCompaction(
        projection.runtimeRequests
          .filter((request) => request.kind === "user_input" && request.status === "resolved")
          .map((request) => ({
            kind: "user-input.resolved",
            payload: { answers: request.answers },
          })),
      ),
      rollbackFailure: projection.thread.rollbackFailure?.message ?? null,
      parentThreadId: projection.thread.lineage.parentThreadId ?? null,
      worktreePath: projection.thread.worktreePath,
      startsSideChats:
        projection.thread.lineage.sideChat !== true &&
        projection.thread.lineage.relationshipToParent !== "subagent" &&
        projection.thread.delegatedFrom == null,
      parentLink:
        projection.thread.lineage.parentThreadId === null
          ? null
          : projection.thread.lineage.sideChat === true
            ? "sideChat"
            : projection.thread.lineage.relationshipToParent === "subagent"
              ? "subagent"
              : null,
      contextThreadId:
        projection.thread.lineage.sideChat === true
          ? null
          : (projection.thread.lineage.sideChatContextThreadId ?? null),
      providerSubagent: providerSubagentOf(projection),
      missingWorkspace:
        missingPath === undefined
          ? null
          : {
              path: missingPath,
              failureKey: runtime?.lastErrorSource ?? latestRun?.runId ?? projection.thread.id,
            },
      runtimeError:
        runtime?.lastError == null || missingPath !== undefined
          ? null
          : {
              message: runtime.lastError,
              source: runtime.lastErrorSource ?? null,
              usageLimit: runtime.lastErrorClass === "usage_limit",
            },
      archived: projection.thread.archivedAt != null,
      resumableRunId,
      canResume: canResumeThread(projection, resumableRunId, queueHeld),
      handoffActive: !threadCanStartHandoff(projection.thread.handoff),
      pendingHandoffSource: handoffSourceOf(projection),
      mergeBackPending: hasPendingMergeBack(projection.thread.id, projection.contextTransfers),
      lockedProvider:
        threadHasStarted(projection, runtime) && !threadSupportsProviderHandoff(projection)
          ? projection.thread.providerInstanceId
          : null,
      ...(threadProviderSwitchAwaitsWorktree(projection)
        ? { providerSwitchAwaitsWorktree: true }
        : {}),
      providerStartups: Object.fromEntries(
        projection.providerSessions.map(({ providerInstanceId }) => {
          const startup = pendingProviderStartup(projection, providerInstanceId);
          return [
            providerInstanceId,
            startup === null ? null : startup.phase === undefined ? {} : { phase: startup.phase },
          ];
        }),
      ),
      startedProvider: threadHasStarted(projection, runtime)
        ? {
            instanceId: projection.thread.providerInstanceId,
            sessionDriver: runtime?.providerName ?? null,
          }
        : null,
      workflowOpening: workflowOpeningOf(projection),
      ...history,
      catchingUp,
      historyGaps: gapAnchors(projection, rows, gaps),
      deferredTurnFolds: projection.visibleTurnItems.filter(
        ({ item }) => item.deferredWork?.deferredTurn === true,
      ).length,
      forkTarget: latestForkTarget(projection, gaps, history.hasEarlier),
      pendingQuestions: pendingQuestionsOf(projection),
      extensionStatuses: deriveProviderExtensionStatuses(projection),
      worktreePending: orchestrationV2WorktreePending(
        projection.thread.worktreePath,
        projection.runs,
      ),
      runtimeStatus: runtime?.status ?? null,
      workspaceRevision: deriveWorkspaceMutationId(
        projection.visibleTurnItems,
        deriveThreadCheckpointSummaries(projection).at(-1)?.completedAt ?? null,
      ),
    },
  };
}

const handoffSourceOf = (projection: OrchestrationV2ThreadProjection) => {
  const source = pendingHandoffSource(projection);
  return source === null ? null : { instanceId: source.instanceId, model: source.model };
};

/** apps/web ChatView's workflowOpeningParentId, with the script message it opens on. */
const workflowOpeningOf = (projection: OrchestrationV2ThreadProjection) => {
  const parentThreadId = workflowOpeningParentThreadId({
    thread: projection.thread,
    messages: projection.messages,
  });
  const first = projection.messages.find((message) => message.role === "user");
  return parentThreadId === null || first === undefined
    ? null
    : { parentThreadId, messageId: first.id, script: first.text };
};

/**
 * apps/web runningSubagentsAtRunTail over withoutSubagentDelegationRows: the children still
 * running at the end of `runId`. The run's settled reply is the parent parking on them, and a
 * `delegate_task` call whose child has its own card is that child's, so neither ends the tail.
 */
function runningSubagentsAtRunTail(
  items: OrchestrationV2ThreadProjection["visibleTurnItems"],
  runId: RunId,
): number {
  const appOwnedChildren = new Set<string>(
    items.flatMap(({ item }) =>
      item.type === "subagent" && item.origin === "app_owned" && item.runId === runId
        ? [item.subagentId]
        : [],
    ),
  );
  const tail: Array<OrchestrationV2TurnItem> = [];
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!.item;
    if (item.type === "assistant_message" && !item.streaming && item.runId === runId) continue;
    if (
      item.type === "dynamic_tool" &&
      item.runId === runId &&
      (item.status === "running" || item.status === "completed") &&
      resolveT3McpToolDefinition(item.toolName)?.summaryAction === "delegate"
    ) {
      const output = compactDynamicToolOutput(item.output);
      if (output?.isError !== true && output?.taskId !== undefined) {
        if (appOwnedChildren.has(output.taskId)) continue;
      }
    }
    if (item.type !== "subagent" || item.runId !== runId) break;
    tail.push(item);
  }
  return countLiveSubagentTurnItems(tail);
}

/** apps/web's threadHasStarted: the thread ran, holds items, or has a runtime. */
const threadHasStarted = (
  projection: OrchestrationV2ThreadProjection,
  runtime: ReturnType<typeof deriveThreadStructureRuntime>,
) => projection.runs.length > 0 || projection.turnItems.length > 0 || runtime !== null;

/**
 * apps/web deriveTerminalAssistantMessageIds + showAssistantMeta: the meta row belongs to each
 * response's last reply (a run's, or the replies between two user messages without one), and not
 * while its run is still active.
 */
function withAssistantMeta(
  rows: ReadonlyArray<ThreadRow>,
  projection: OrchestrationV2ThreadProjection,
  entries: ReadonlyArray<Entry>,
): ReadonlyArray<ThreadRow> {
  const activeRuns = new Set<string>(
    projection.runs.filter((run) => isThreadActiveStatus(run.status)).map((run) => run.id),
  );
  const asyncReplies = new Set<string>(
    projection.visibleTurnItems.flatMap(({ item }) => (isAsyncReply(item) ? [item.id] : [])),
  );
  const lastByResponse = new Map<string, string>();
  let unkeyed = 0;
  for (const row of rows) {
    if (row._tag === "UserMessage") unkeyed += 1;
    if (row._tag === "AssistantMessage" && !asyncReplies.has(row.id)) {
      lastByResponse.set(row.runId === null ? `unkeyed:${unkeyed}` : `run:${row.runId}`, row.id);
    }
  }
  const terminal = new Set(lastByResponse.values());
  const withMeta = rows.map((row) =>
    row._tag === "AssistantMessage"
      ? ThreadRow.AssistantMessage({
          ...row,
          showMeta: terminal.has(row.id) && (row.runId === null || !activeRuns.has(row.runId)),
        })
      : row,
  );
  return withTrailingAssistantMeta(withMeta, entries);
}

/**
 * apps/web attachTrailingToolGroupsToAssistant: when tool work of the reply's run follows it, the
 * reply's footer moves below that work, so the work reads as part of the answer.
 */
function withTrailingAssistantMeta(
  rows: ReadonlyArray<ThreadRow>,
  entries: ReadonlyArray<Entry>,
): ReadonlyArray<ThreadRow> {
  const workById = new Map<string, Extract<Entry, { kind: "work" }>>();
  const itemByRowId = new Map<string, OrchestrationV2TurnItem>();
  for (const entry of entries) {
    if (entry.kind === "work") workById.set(entry.entry.id, entry);
    else itemByRowId.set(entry.row.id, entry.item);
  }
  const trailsRun = (row: ThreadRow, runId: RunId): "tool" | "other" | "none" => {
    switch (row._tag) {
      case "WorkGroup": {
        const work = row.entries.flatMap((entry) => workById.get(entry.id) ?? []);
        if (!work.some((entry) => entry.runId === runId)) return "none";
        return work.some(
          ({ presentation, item }) =>
            isToolLike(presentation) || (item.type === "error" && item.status === "failed"),
        )
          ? "tool"
          : "other";
      }
      case "Divider": {
        const item = itemByRowId.get(row.id);
        return item?.runId === runId && item.type === "run_interrupt_result" ? "tool" : "none";
      }
      case "ProviderError": {
        const item = itemByRowId.get(row.id);
        return item?.runId === runId && item.type === "error" && item.status === "failed"
          ? "tool"
          : "none";
      }
      default:
        return "none";
    }
  };
  const movedAfter = new Map<number, Extract<ThreadRow, { _tag: "AssistantMessage" }>>();
  const moved = new Set<string>();
  rows.forEach((row, at) => {
    if (row._tag !== "AssistantMessage" || row.runId === null || !assistantShowsMeta(row)) {
      return;
    }
    let last = -1;
    let hasTool = false;
    for (let index = at + 1; index < rows.length; index += 1) {
      const candidate = rows[index]!;
      if (candidate._tag === "UserMessage" || candidate._tag === "AssistantMessage") break;
      const trails = trailsRun(candidate, row.runId);
      if (trails === "none") continue;
      if (trails === "tool") hasTool = true;
      if (hasTool) last = index;
    }
    if (last < 0) return;
    moved.add(row.id);
    movedAfter.set(last, row);
  });
  if (moved.size === 0) return rows;
  return rows.flatMap((row, index) => {
    const reply = movedAfter.get(index);
    const shown =
      row._tag === "AssistantMessage" && moved.has(row.id)
        ? ThreadRow.AssistantMessage({ ...row, showMeta: false, metaBelow: true })
        : row;
    if (reply === undefined) return [shown];
    return [shown, ThreadRow.AssistantMeta({ id: `assistant-meta:${reply.id}`, reply })];
  });
}

/** As apps/web, only a run's settled answer carries the meta row, not the messages before it. */
export const assistantShowsMeta = (row: Extract<ThreadRow, { _tag: "AssistantMessage" }>) =>
  row.foldId === null && !row.streaming && row.showMeta !== false;

/** apps/web timelineEntryFailedItem: the failure that ended a run, not a nested one. */
const isRunFailure = (item: OrchestrationV2TurnItem) =>
  item.type === "error" && item.status === "failed" && item.parentItemId === null;

const isAsyncReply = (item: OrchestrationV2TurnItem) =>
  item.type === "assistant_message" && item.delivery === "async";

/** client-runtime latestForkTargetAtom, over this thread's projection and loaded history. */
export function latestForkTarget(
  projection: OrchestrationV2ThreadProjection,
  gaps: ReadonlyArray<ThreadHistoryGapSeam>,
  hasEarlier: boolean,
): ThreadMeta["forkTarget"] {
  const activeRun = resolveActiveThreadRun(projection);
  if (activeRun && !canForkFromRun(activeRun)) return null;
  const projectedItem = projection.visibleTurnItems.findLast(
    ({ item }) => item.type === "assistant_message" && item.status === "completed",
  );
  // A jump can leave an older reply on screen with newer history still missing above the seam.
  const gap = gaps.at(-1);
  if (!projectedItem || (gap && projectedItem.item.ordinal < gap.ordinal)) {
    if (gap)
      return { _tag: "load", cursor: `gap:${gap.seamItemId}`, gapSeamItemId: gap.seamItemId };
    const oldest = projection.visibleTurnItems[0]?.item.id ?? "";
    return hasEarlier ? { _tag: "load", cursor: `start:${oldest}` } : null;
  }
  const { sourceThreadId, item } = projectedItem;
  if (item.runId === null) return null;
  // An inherited reply's provider session lives on the original thread, which this one lacks.
  const own = sourceThreadId === projection.thread.id;
  const provider = own
    ? projection.providerThreads.find((thread) => thread.id === item.providerThreadId)
    : undefined;
  const capabilities = projection.providerSessions.find(
    (session) => session.id === provider?.providerSessionId,
  )?.capabilities;
  return canForkProjectedAssistantItem({ projectedItem, capabilities })
    ? { _tag: "run", sourceThreadId, runId: item.runId }
    : null;
}

/** apps/web MessagesTimeline's gap rows: each before the first row at or past its seam. */
function gapAnchors(
  projection: OrchestrationV2ThreadProjection,
  rows: ReadonlyArray<ThreadRow>,
  gaps: ReadonlyArray<ThreadHistoryGapSeam>,
): ThreadMeta["historyGaps"] {
  if (gaps.length === 0) return [];
  const ordinals = new Map(
    projection.visibleTurnItems.map((visible) => [visible.item.id as string, visible.item.ordinal]),
  );
  const endOrdinal = (row: ThreadRow) =>
    row._tag === "WorkGroup"
      ? row.entries.map((entry) => ordinals.get(entry.id)).findLast((o) => o !== undefined)
      : ordinals.get(row.id);
  return [...historyGapSeamsByRow(gaps, rows, endOrdinal)].flatMap(([rowId, seams]) =>
    seams.map((seamItemId) => ({ seamItemId, rowId })),
  );
}

function queuedMessages(projection: OrchestrationV2ThreadProjection): Array<QueuedMessage> {
  const workflow = deriveThreadQueueWorkflowState(projection);
  const activeRunId = workflow.activeRun?.id ?? null;
  return workflow.queuedRuns.map(({ run, text, attachments, context, message, startsOwnTurn }) => {
    const presentation = message ? resolveUserMessagePresentation(message) : null;
    // A fresh session or a requested result starts its own turn: it may skip compaction, not steer.
    const canSend =
      workflow.canSendNow ||
      (workflow.canPromoteToSteer && (!startsOwnTurn || workflow.promoteSkipsCompaction));
    const sent = { text: message?.text ?? text, attachments };
    return {
      runId: run.id,
      text: presentation?.text ?? text,
      attachmentCount: attachments.length,
      attribution: presentation?.attribution ?? null,
      sender:
        presentation?.attribution === "guest"
          ? (presentation.guestName ?? "")
          : (message?.linkedSender?.title.trim() ?? ""),
      images: attachments.flatMap((attachment) =>
        attachment.type === "image"
          ? [
              {
                attachmentId: attachment.id,
                name: attachment.name,
                sizeBytes: attachment.sizeBytes,
              },
            ]
          : [],
      ),
      files: attachments.flatMap((attachment) =>
        attachment.type === "image" ? [] : [attachment.name],
      ),
      editable: context?.guest === undefined,
      send: !canSend
        ? null
        : workflow.canSendNow
          ? "start"
          : workflow.promoteSkipsCompaction
            ? "skip-compaction"
            : isSlashCommand(sent) && parseGoalCommand(sent) === null
              ? "move-command"
              : "steer",
      targetRunId: workflow.canSendNow ? null : activeRunId,
      targetAttemptId: workflow.canSendNow ? null : (workflow.activeRun?.activeAttemptId ?? null),
    };
  });
}

/** apps/web derivePendingUserInputs: open questions, oldest first. */
function pendingQuestionsOf(
  projection: OrchestrationV2ThreadProjection,
): ReadonlyArray<PendingQuestion> {
  return derivePendingThreadRequests(projection)
    .userInputs.toSorted((left, right) => left.createdAt.localeCompare(right.createdAt))
    .map((input) => ({
      requestId: input.requestId,
      questions: input.questions.map(userInputQuestionOf),
      dismissible: input.dismissible,
      canRespond: input.responseCapability !== "not_resumable",
      ...(input.responseCapability === "message" ? { answersByMessage: true } : {}),
    }));
}

function providerSubagentOf(
  projection: OrchestrationV2ThreadProjection,
): ThreadMeta["providerSubagent"] {
  const kind = sideThreadKindOf(projection.thread);
  if (kind === null || sideThreadComposer(kind) !== "read-only") return null;
  return { status: deriveProviderSubagentStatus(projection) };
}

/** Rows for a detail that came without its projection (memory server, App cache). */
const NO_REWOUND_EDITS: ReadonlyArray<string> = [];

/** The file edits of rewound runs, as apps/web's DiffPanel finds a discarded tool call. */
function rewoundEditsOf(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
): ReadonlyArray<string> {
  const rewound = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  if (rewound.size === 0) return NO_REWOUND_EDITS;
  return projection.turnItems.flatMap((item) =>
    item.type === "file_change" && item.runId !== null && rewound.has(item.runId) ? [item.id] : [],
  );
}

export function snapshotFromDetail(
  detail: ThreadDetail,
  visibility: ToolCallVisibility = "showAll",
): ThreadSnapshot {
  const rows: Array<ThreadRow> = [];
  const pendingQuestions: Array<PendingQuestion> = [];
  const work: Array<WorkEntry> = [];
  const zen = visibility === "zen";
  // apps/web workEntryHiddenByToolCallVisibility for the work an old server describes; zen keeps none.
  const pushWork = (entry: WorkEntry) => {
    const hideable = entry.itemType === "command_execution" || entry.itemType === "file_change";
    const hidden =
      zen ||
      (hideable &&
        (visibility === "hideAll" ||
          (visibility === "hideSuccessful" && entry.status === "completed" && !entry.failed)));
    if (!hidden) work.push(entry);
  };
  // apps/web zen: each turn's last reply, once the turn is no longer running.
  const answering = isThreadActiveStatus(detail.status);
  const lastPrompt = detail.items.findLastIndex((item) => item._tag === "UserMessage");
  const finalAnswers = new Set<string>();
  let lastReply: string | null = null;
  for (const item of detail.items) {
    if (item._tag === "UserMessage" && lastReply !== null) finalAnswers.add(lastReply);
    if (item._tag === "UserMessage") lastReply = null;
    if (item._tag === "AssistantMessage") lastReply = item.id;
  }
  if (lastReply !== null) finalAnswers.add(lastReply);
  const flush = () => {
    if (work.length === 0) return;
    rows.push(
      ThreadRow.WorkGroup({
        id: `group:${work[0]!.id}`,
        foldId: null,
        summary: work.length === 1 ? work[0]!.label : `${work.length} steps`,
        hasFailure: work.some((entry) => entry.failed),
        live: isThreadActiveStatus(detail.status) && isThreadActiveStatus(work.at(-1)!.status),
        kind: "mixed",
        entries: [...work],
      }),
    );
    work.length = 0;
  };
  const blank = {
    createdAt: "",
    detail: "",
    command: "",
    failed: false,
    output: "",
    fileName: "",
    diffStr: "",
    oldStr: "",
    newStr: "",
    additions: 0,
    deletions: 0,
    steps: [],
    answer: "",
    qa: [],
    links: [],
    fetch: null,
  };
  for (const [index, item] of detail.items.entries()) {
    const pushRow = (row: ThreadRow) => {
      flush();
      rows.push(row);
    };
    TimelineItem.match(item, {
      UserMessage: ({ id, text, createdAt }) =>
        pushRow(
          ThreadRow.UserMessage({
            id,
            messageId: id,
            runId: null,
            text,
            createdAt,
            attachments: [],
            images: [],
            context: [],
            guest: null,
            attribution: null,
            sender: null,
            intent: "turn_start",
            unread: false,
            rewind: null,
          }),
        ),
      AssistantMessage: ({ id, text, streaming, createdAt }) => {
        if (zen && (!finalAnswers.has(id) || (answering && index > lastPrompt))) return;
        pushRow(
          ThreadRow.AssistantMessage({
            id,
            messageId: id,
            foldId: null,
            runId: null,
            text,
            streaming,
            createdAt,
            updatedAt: createdAt,
            status: streaming ? "running" : "completed",
            embedsResult: false,
            canFork: false,
          }),
        );
      },
      Reasoning: ({ id, text, streaming }) =>
        pushWork({
          ...blank,
          id,
          itemType: "reasoning",
          label:
            text.trim().split(/\s+/).join(" ") ||
            (streaming
              ? asText(msg({ context: "status of an agent reasoning" })`Thinking`)
              : asText(msg({ context: "noun, a reasoning step" })`Thought`)),
          status: streaming ? "running" : "completed",
          action: "other",
          output: text,
        }),
      ProposedPlan: ({ id, markdown, streaming }) =>
        pushRow(
          ThreadRow.ProposedPlan({ id, foldId: null, markdown, streaming, status: "active" }),
        ),
      CommandExecution: ({ id, input, output, exitCode, status }) =>
        pushWork({
          ...blank,
          id,
          itemType: "command_execution",
          label: commandDisplayText(input),
          command: input,
          status,
          failed: exitCode !== null && exitCode !== 0,
          action: "command",
          output,
        }),
      FileChange: ({ id, fileName, additions, deletions, diffStr, oldStr, newStr, status }) =>
        pushWork({
          ...blank,
          id,
          itemType: "file_change",
          label: fileName,
          status,
          action: "edit",
          fileName,
          diffStr,
          oldStr,
          newStr,
          additions,
          deletions,
        }),
      // As the projection path, only a pending approval asks; an answered one leaves no row.
      ApprovalRequest: (approval) => {
        if (approval.status !== "pending") return;
        pushRow(
          ThreadRow.ApprovalRequest({
            ...approval,
            appName: "",
            options: null,
            live: true,
            fullAccessOverride: null,
            pushHooks: null,
          }),
        );
      },
      // apps/web: the question is asked in the composer; the timeline keeps a work line for it.
      UserInputRequest: ({ id, requestId, questions, status }) => {
        if (status === "pending") {
          pendingQuestions.push({ requestId, questions, dismissible: false, canRespond: true });
        }
        pushWork({
          ...blank,
          id,
          itemType: "user_input_request",
          label: asText(msg("Input requested")),
          status: status === "pending" ? "running" : "completed",
          action: "other",
        });
      },
      TodoList: ({ id, steps }) =>
        pushWork({
          ...blank,
          id,
          itemType: "todo_list",
          label: asText(
            msg`Tasks ${{ done: steps.filter((s) => s.status === "completed").length }}/${{ total: steps.length }}`,
          ),
          status: "completed",
          action: "update",
          steps: steps.map((s) => ({ text: s.step, status: s.status })),
        }),
      Checkpoint: () => undefined,
      ErrorItem: ({ id, message }) =>
        pushRow(
          ThreadRow.Notice({
            inline: false,
            mcpSignIn: null,
            id,
            foldId: null,
            tone: "error",
            message: msg("Provider error"),
            detail: message,
          }),
        ),
      SystemNotice: ({ id, message }) => {
        if (zen) return;
        pushRow(
          ThreadRow.Notice({
            inline: false,
            mcpSignIn: null,
            id,
            foldId: null,
            tone: "info",
            message,
            detail: "",
          }),
        );
      },
    });
  }
  flush();
  if (isThreadActiveStatus(detail.status)) {
    rows.push(
      ThreadRow.Working({ id: `working:${detail.threadId}`, startedAt: "", compacting: false }),
    );
  }
  return { detail, rows, meta: { ...emptyThreadMeta, pendingQuestions } };
}

/** Text a find query searches, per row. */
export function rowSearchText(row: ThreadRow): string {
  switch (row._tag) {
    case "UserMessage":
    case "AssistantMessage":
      return row.text;
    case "ProposedPlan":
      return row.markdown;
    case "WorkGroup":
      return [row.summary, ...row.entries.map((e) => `${e.label}\n${e.detail}\n${e.output}`)].join(
        "\n",
      );
    case "Notice":
    case "ProviderError":
      return `${row.message}\n${row.detail}`;
    case "Notification":
      return row.summary;
    case "Subagent":
      return row.members.map((member) => `${member.title}\n${member.result}`).join("\n");
    case "ApprovalRequest":
      return `${row.prompt}\n${row.reason}`;
    case "SentMessage":
      return row.text;
    case "SecretRequest":
      return `${row.label}\n${row.reasonBefore}${row.link?.host ?? ""}${row.reasonAfter}`;
    case "FeedbackRequest":
      return row.fields.map((field) => field.value).join("\n");
    case "LinkRequest":
      return row.reason;
    default:
      return "";
  }
}
