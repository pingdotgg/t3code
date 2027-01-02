import { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import {
  RuntimeRequestId,
  CheckpointId,
  CheckpointScopeId,
  RunId,
  RunAttemptId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ResponseContextRecord } from "@t3tools/contracts/composerContext";
import { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as UiSchema from "effect/ui/UiSchema";
import { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { GuestMessageId, GuestShareId } from "@t3tools/contracts/baseSchemas";
import { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";
import { AskDraft, PullRequestHandoff } from "../pullRequest/pullRequestHandoff.ts";

import {
  CitedContextRecord,
  ModelOptionSelection,
  ThreadMention,
} from "../../domain/composer/composerSchemas.ts";
import { ResponseSubagent } from "../../domain/thread/timeline.ts";
import { QuestionAnswers, QuestionAttachments, UploadedAttachment } from "../../model.ts";
import { RestoredFile } from "../composer/composerState.ts";
import { LinkResolution } from "../panel/openChangeRequest.ts";
import { AttachmentTarget, LinkedThreadTarget, PanelAsk } from "../panel/panelRequest.ts";
import { RelatedThreadOpen } from "../../services/ThreadApi.ts";
import { SideThreadIntent } from "./sideThreadOpen.ts";
import { PoppedOutThreadAction } from "./PoppedOutThreadState.ts";
import { DeviceTabTarget } from "../device/deviceTarget.ts";
import { ArtifactTemplate } from "../../lib/markdown/codexDirectives.ts";
import { MessageFind } from "../sidebar/messageFind.ts";

const RuntimeMode = Schema.Literals(["full-access", "auto", "approval-required"]);

/** A server find match: its entry (a message or item id), occurrence and index of all. */
export const ServerFindMatch = Schema.Struct({
  entryId: Schema.String,
  /** The match's run, so a jump opens only that run's deferred turn. */
  runId: Schema.NullOr(RunId),
  occurrence: Schema.Number,
  index: Schema.Number,
});
export type ServerFindMatch = typeof ServerFindMatch.Type;

/** What App asks of a thread's view. */
export const ThreadAsk = UiSchema.TaggedEnum({
  /** Open the find bar. */
  Find: {},
  /**
   * Open the find bar on `query`, its first match at or after message `entryId`, on the hit there
   * that reads most like `near`.
   */
  FindText: MessageFind.fields,
  /** Something for the right panel, which opens for it. */
  Panel: { ask: PanelAsk },
  /** A linked prompt's text for the composer, its first `hiddenCharacters` kept out of sight. */
  PlacePrompt: { text: Schema.String, hiddenCharacters: Schema.Number },
  /** A linked prompt could not be placed; the composer says why. */
  LinkedPromptFailed: { message: Schema.String },
  /** The "Linked prompt ready" toast's Replace draft: the waiting linked prompt replaces the draft. */
  ReplaceDraftWithLinkedPrompt: {},
  /**
   * The queued-skill toast's choice: Keep queued closes it; Stop turn and send (`send`) stops that
   * attempt and starts the skill.
   */
  RestartForQueuedSkill: {
    runId: RunId,
    targetRunId: RunId,
    attemptId: RunAttemptId,
    send: Schema.Boolean,
  },
  /** Open the terminal drawer on this terminal. */
  RevealTerminal: { terminalId: Schema.String },
  /** A `script.<id>.run` shortcut: run the project's script, as apps/web's chat route does. */
  RunProjectScript: { scriptId: Schema.String },
  /** Its open sidebar row was clicked: focus goes back into the thread, as on entry. */
  Reentered: {},
});
export type ThreadAsk = typeof ThreadAsk.Type;

export const ThreadRequest = Schema.Struct({ seq: Schema.Number, ask: ThreadAsk });
export type ThreadRequest = typeof ThreadRequest.Type;

export const ThreadViewMessage = UiSchema.TaggedEnum({
  /** The thread's timeline query stored a new snapshot. */
  ReceivedSnapshot: {},
  /** The client settings arrived, which say where a thread opens. */
  LoadedClientSettings: {},
  /** The timeline's stream failed and the reader asked for it again. */
  PressedRetryStream: {},
  PressedRunScript: { command: Schema.String },
  /** apps/web insertArtifactTemplate: a template card's "Use template". */
  PressedUseArtifactTemplate: { template: ArtifactTemplate },
  ToggledDetailsCard: {},
  /** `fits`: the canvas is wide enough for the inline card; `tall`: enough height is left for it. */
  ChangedCanvasFit: { fits: Schema.Boolean, tall: Schema.Boolean },
  DismissedDetailsPopover: {},
  RequestedTitleMenu: { open: Schema.Boolean },
  /** A right-click on the breadcrumb's parent thread, which opens that thread's menu. */
  PressedParentMenuAt: { threadId: ThreadId, x: Schema.Number, y: Schema.Number },
  PickedThreadAction: { value: Schema.String },
  OpenedTitleSubmenu: { menuItemId: Schema.NullOr(Schema.String) },
  ConfirmedDeleteThread: {},
  CancelledDeleteThread: {},
  /** The custom snooze dialog's answer: a time, or nothing when it was dismissed. */
  PickedCustomSnooze: { snoozedUntil: Schema.String },
  CancelledCustomSnooze: {},
  PressedSnoozeOptions: {},
  PressedNewThreadInProject: {},
  StartedCloneToMachine: { project: ScopedProjectRef },
  PressedOpenProjectSettings: {},
  ToggledFind: {},
  ReceivedRequest: { seq: Schema.Number, ask: ThreadAsk },
  UpdatedFindQuery: { value: Schema.String },
  /** Cmd+E on text in this thread's timeline: Find's query, without opening or focusing Find. */
  SelectedFindText: { value: Schema.String },
  PressedFindNext: {},
  PressedFindPrevious: {},
  ScrolledTimeline: { firstRowId: Schema.NullOr(Schema.String), atEnd: Schema.Boolean },
  /** The reader moved the timeline up, letting go of the live end. */
  NavigatedTimelineAway: {},
  /** The composer sent a prompt into this thread itself. */
  SentComposerPrompt: {},
  RequestedNextThread: {},
  DismissedErrors: {},
  /** The runtime error banner's Dismiss; `key` names the error, so a new one shows again. */
  DismissedRuntimeError: { key: Schema.String },
  SubmittedComposerPrompt: {
    text: Schema.String,
    attachments: Schema.optional(Schema.Array(UploadedAttachment)),
  },
  RequestedStopComposer: {},
  /** apps/web: the stop shortcut goes through the composer's Stop, which shows Stopping. */
  PressedStopShortcut: {},
  /** The composer's "Resume thread", or Enter in its empty draft. */
  RequestedResumeComposer: {},
  SelectedComposerModel: {
    provider: ProviderInstanceId,
    model: Schema.String,
    options: Schema.optional(Schema.Array(ModelOptionSelection)),
  },
  ChangedComposerFreshSession: { armed: Schema.Boolean },
  /** The thread took the draft's model pick, which the draft then lets go of. */
  AppliedComposerModel: { provider: ProviderInstanceId, model: Schema.String },
  /** The thread refused the pick; the draft keeps it for the next message to carry. */
  FailedComposerModel: { message: Schema.NullOr(Schema.String) },
  SelectedComposerInteractionMode: { interactionMode: Schema.Literals(["default", "plan"]) },
  SelectedRuntimeMode: { runtimeMode: RuntimeMode },
  PressedApprovalDecision: { requestId: RuntimeRequestId, decision: ProviderApprovalDecision },
  SubmittedQuestionAnswers: {
    requestId: RuntimeRequestId,
    answers: QuestionAnswers,
    attachments: QuestionAttachments,
  },
  DismissedQuestion: { requestId: RuntimeRequestId },
  TickedClock: { now: Schema.Number },
  /** `sourceThreadId` names the thread an inherited reply came from; this one when omitted. */
  PressedForkFromRun: { runId: RunId, sourceThreadId: Schema.optional(ThreadId) },
  /** The composer's `/fork`: `expected` is its draft, and the command spans the range. */
  RequestedForkLatest: {
    expected: Schema.String,
    rangeStart: Schema.Number,
    rangeEnd: Schema.Number,
  },
  /** A page of history toward `/fork`'s reply finished loading. */
  LoadedForkPage: { failed: Schema.Boolean },
  PressedRetryWorkspacePreparation: { runId: RunId },
  /** The worktree setup card's Open terminal: the drawer opens on the setup script's terminal. */
  RequestedOpenSetupTerminal: { terminalId: Schema.String },
  SucceededForkFromRun: { threadId: ThreadId },
  RequestedRewind: {
    checkpointId: CheckpointId,
    scopeId: CheckpointScopeId,
    restoreFiles: Schema.Boolean,
    text: Schema.String,
    messageId: Schema.String,
  },
  /** The rewound message has `count` attachments, which the composer must have room for. */
  CountedRewindAttachments: { count: Schema.Number },
  /** The composer's answer to the rewind's room check. */
  CheckedRewindRoom: { error: Schema.NullOr(Schema.String) },
  SucceededRewind: {
    text: Schema.String,
    restore: Schema.Array(RestoredFile),
    /** The message's terminal excerpts and diff comments, which its chips cite. */
    context: Schema.Array(CitedContextRecord),
    /** The response the message replied to, while its text still points at it. */
    replyTo: Schema.NullOr(ResponseContextRecord),
  },
  PressedLoadEarlier: {},
  /** The composer's Home key: the conversation's start, loading the history above it first. */
  PressedScrollToStart: { loadHistory: Schema.Boolean },
  LoadedThroughStart: {},
  PressedLoadGap: { seamItemId: Schema.String },
  OpenedDeferredFold: { anchorIds: Schema.Array(TurnItemId) },
  SelectedMinimapTurn: { rowId: Schema.String },
  HoveredMinimapTurn: { rowId: Schema.NullOr(Schema.String) },
  /** An arrow, Home or End on a focused minimap strip: preview that turn and focus its strip. */
  SteppedMinimapTurn: { rowId: Schema.String },
  RequestedComposerInsert: { text: Schema.String },
  /** A response's Reply: the composer's next message replies to it (apps/web replyToResponse). */
  RequestedComposerReply: {
    citation: AssistantCitation,
    itemId: TurnItemId,
    subagents: Schema.Array(ResponseSubagent),
  },
  /** A response's selection cited from the timeline, for this thread's composer. */
  CitedSelection: { citation: AssistantCitation },
  /** apps/web's askInSideChat: a side chat starts with the selection cited in its unsent draft. */
  AskedSelectionInSideChat: { citation: AssistantCitation },
  FailedStartSideChat: { message: Schema.String },
  /** The location, whose hash may name a quote to reveal. */
  ReceivedCitationLocation: { pathname: Schema.String, hash: Schema.String },
  /** A page of history toward the cited response finished loading. */
  LoadedCitedPage: { nonce: Schema.Number, failed: Schema.Boolean },
  RequestedComposerThreadMention: { threadId: ThreadId, title: Schema.String },
  PressedSideChat: { threadId: ThreadId },
  /** The composer's `/side` started this side chat. */
  StartedSideChat: { threadId: ThreadId },
  /** A details-card Changes row: its checkout (null for the thread's folder) and scope. */
  PressedOpenChanges: {
    repositoryPath: Schema.NullOr(Schema.String),
    scope: Schema.Literals(["branch", "unstaged"]),
  },
  /** The composer context strip's pull request or issue chip: the Linked items tab. */
  PressedLinkedItemsChip: {},
  /** The right panel's Subagents tab, as apps/web's Lineage and command palette open it. */
  PressedOpenSubagentsPanel: {},
  /**
   * apps/web's useOpenPrLink and openIssue: a pull request or issue opens in the right panel,
   * `ask` naming it when the click already knows it; a modified click, or the setting turned
   * off, opens `url` in the browser.
   */
  RequestedOpenChangeRequest: {
    url: Schema.String,
    ask: Schema.NullOr(PanelAsk),
    external: Schema.Boolean,
  },
  /** A followed link resolved: a pull request or issue the panel opens, or a commit to look up. */
  ResolvedChangeRequestLink: { resolution: LinkResolution },
  /** A commit link's workspace lookup answered; null when a newer link open replaced it. */
  LookedUpCommitLink: { token: Schema.String, found: Schema.NullOr(Schema.Boolean) },
  /** The right panel or the composer acted on the ask with this `seq`. */
  HandledPanelRequest: { seq: Schema.Number },
  /** The cited quote was scrolled to and highlighted. */
  RevealedCitation: { nonce: Schema.Number },
  HandledComposerRequest: { seq: Schema.Number },
  ReceivedFavicon: { url: Schema.NullOr(Schema.String) },
  ReceivedParentTitle: { title: Schema.String },
  ReceivedContextTitle: { title: Schema.String },
  /** apps/web useProactivePanels: the thread's latest run started, or completed with a diff to show. */
  ObservedProactiveRun: { running: Schema.Boolean, runId: RunId },
  /** apps/web useProactivePanels: the thread's visible pull requests, offered once per set. */
  OfferedProactivePullRequests: { key: Schema.String, links: Schema.Array(ThreadPullRequestLink) },
  /** apps/web useProactivePanels: the thread's subagents, and the ones at work, as offer keys. */
  ObservedProactiveSubagents: {
    key: Schema.NullOr(Schema.String),
    activeKey: Schema.NullOr(Schema.String),
  },
  /** apps/web's workspace mutation id for the thread's checkout moved, or was first seen. */
  ChangedWorkspaceRevision: { cwd: Schema.String, revision: Schema.NullOr(Schema.String) },
  RequestedFloatPreview: { tabId: Schema.String },
  /** An agent or another client revealed one of this thread's browser tabs. */
  RevealedPreviewTab: { tabId: Schema.String, force: Schema.Boolean, known: Schema.Boolean },
  ClosedFloatingPreview: {},
  /** A browser tab revealed for a thread this one's panel hosts, as a side chat; it floats here. */
  RevealedPanelThreadPreviewTab: {
    threadId: ThreadId,
    tabId: Schema.String,
    force: Schema.Boolean,
  },
  /** The device this thread floats over its chat, as apps/web's floating devices hold it. */
  ChangedFloatingDevice: { target: Schema.NullOr(DeviceTabTarget) },
  ClosedFloatingDevice: {},
  ExpandedFloatingDevice: {},
  EndedFloatingPreview: { openerTabId: Schema.NullOr(Schema.String) },
  /** The open panel brought this browser tab to the front. */
  PanelShowedPreviewTab: { tabId: Schema.String },
  ExpandedFloatingPreview: {},
  RequestedOpenFileInPanel: {
    path: Schema.String,
    line: Schema.Number,
    directory: Schema.optional(Schema.Boolean),
    /** A relative chat link as written, looked up as apps/web's before the panel opens it. */
    lookup: Schema.optional(Schema.Struct({ path: Schema.String, rowId: Schema.String })),
    /** A chat file link: it opens where "Open file links in" says, as apps/web's. */
    link: Schema.optional(Schema.Boolean),
  },
  ClosedFileDialog: {},
  /** The dialog's file left its line for the rendered view, so the panel opens it rendered too. */
  SettledFileDialogReveal: { line: Schema.Number },
  PressedFileDialogOpenInPanel: {},
  RequestedFileDialogFolder: { path: Schema.String },
  RequestedOpenPreviewInPanel: { tabId: Schema.String },
  /** "Preview media" on a relative chat link: found as apps/web's resolveHostPath, then shown. */
  RequestedPreviewMedia: {
    path: Schema.String,
    kind: Schema.Literals(["image", "video"]),
    lookup: Schema.Struct({ path: Schema.String, rowId: Schema.String }),
  },
  FoundPreviewMedia: { path: Schema.String, kind: Schema.Literals(["image", "video"]) },
  RequestedToolCallDiffInPanel: { itemId: Schema.String, path: Schema.String },
  /** A chat file link's file in the Diff, in the turn that last changed it (apps/web "Open diff"). */
  RequestedOpenInDiff: { path: Schema.String, scope: Schema.String },
  RequestedOpenAttachment: { attachment: AttachmentTarget },
  /** The right panel's pull request actions, which the app routes as the pull request page's. */
  ForwardedLaunchThread: {
    project: ScopedProjectRef,
    prompt: Schema.String,
    draft: Schema.optional(AskDraft),
  },
  ForwardedOpenThread: { thread: ScopedThreadRef },
  ForwardedPoppedOutThread: { threadId: ThreadId, action: PoppedOutThreadAction },
  /** A pull request's ask from the right panel, for this thread's composer. */
  ForwardedAddToComposer: { handoff: PullRequestHandoff },
  ForwardedCheckoutThread: {
    project: ScopedProjectRef,
    branch: Schema.String,
    worktreePath: Schema.NullOr(Schema.String),
    prompt: Schema.String,
  },
  /**
   * apps/web onOpenRelatedThread: a thread link of this environment. Its shell says whether it is
   * a subagent or side chat, which opens as `PressedOpenSideThread` does.
   */
  PressedOpenThread: { threadId: ThreadId },
  ResolvedRelatedThread: { threadId: ThreadId, open: RelatedThreadOpen },
  /**
   * apps/web openSideThread: one of this thread's subagents or side chats, in the right panel or
   * in this thread's place as "Open subagents and side chats in" and `intent` (default a plain
   * click) say. The thread's own parent opens only in its place.
   */
  PressedOpenSideThread: { threadId: ThreadId, intent: Schema.optional(SideThreadIntent) },
  /**
   * apps/web openLinkedThreadRead: a linked environment's thread, read-only in the right panel's
   * tab or on the main screen, as the setting and `intent` say.
   */
  PressedOpenLinkedThread: { target: LinkedThreadTarget, intent: SideThreadIntent },
  PressedCancelQueued: { runId: RunId },
  /** apps/web QueuedRunsControl's Move up and Move down; `expand` shows the folded rest. */
  PressedMoveQueued: { runId: RunId, beforeRunId: Schema.NullOr(RunId), expand: Schema.Boolean },
  PressedResolveGuestMessage: {
    guestMessageId: GuestMessageId,
    decision: Schema.Literals(["send", "dismiss"]),
  },
  /** Stop sharing: ends the link the owner saw, not a newer one on the thread. */
  PressedStopGuestShare: { shareId: GuestShareId },
  FailedStopGuestShare: {},
  PressedSendQueuedNow: { runId: RunId },
  /** The composer's shortcuts: send the first queued message, edit the newest. */
  PressedSendFirstQueued: {},
  PressedEditNewestQueued: {},
  ToggledShowAllQueued: {},
  PressedEditQueued: { runId: RunId, text: Schema.String },
  /** The queued message's own attachments, read to load it for editing; null when unknown. */
  LoadedQueuedEdit: {
    runId: RunId,
    text: Schema.String,
    attachments: Schema.NullOr(Schema.Array(UploadedAttachment)),
    previews: Schema.Record(Schema.String, Schema.String),
    /** The message's records its text cites, as the draft's editable chips. */
    annotations: Schema.optional(Schema.Array(CitedContextRecord)),
    threadMentions: Schema.optional(Schema.Array(ThreadMention)),
    replyTo: Schema.optional(ResponseContextRecord),
  },
  /** The composer's edit of a queued message (its `replaceRequest`) was sent or dropped. */
  SubmittedQueuedEdit: {
    id: Schema.String,
    text: Schema.String,
    existing: Schema.NullOr(Schema.Array(UploadedAttachment)),
    attachments: Schema.Array(UploadedAttachment),
    threadMentions: Schema.Array(ThreadMention),
    annotations: Schema.Array(CitedContextRecord),
    replyTo: Schema.optional(ResponseContextRecord),
  },
  CancelledQueuedEdit: {},
  PressedResumeQueue: {},
  /** The missing-workspace warning's actions, and a check of the folder for one failure. */
  PressedMoveWorkspace: {
    mode: Schema.Literals(["project", "scratch", "directory", "project-directory"]),
  },
  PressedCheckWorkspace: {},
  CheckedWorkspace: {
    key: Schema.String,
    state: Schema.Literals(["present", "missing", "failed"]),
  },
  ReceivedWorkspaceAccess: { canMove: Schema.Boolean, scratchRoot: Schema.NullOr(Schema.String) },
  PressedScrollToBottom: {},
  PressedStartRename: {},
  UpdatedTitleDraft: { value: Schema.String },
  /** `fromKey` when Enter committed it, which hands focus back to the title as Escape does. */
  SubmittedRename: { fromKey: Schema.optional(Schema.Boolean) },
  CancelledRename: {},
  /** A press on another header button while renaming drops the edit (apps/web ChatHeader). */
  PressedHeaderButtonWhileRenaming: {},
  PressedToggleDiffPanel: {},
  PressedToggleTerminal: {},
  PressedToggleDiff: {},
  FailedAction: { message: Schema.String },
  /** The provider can't steer a queued skill into the turn: apps/web offers to stop it instead. */
  RefusedQueuedSkill: {
    runId: RunId,
    targetRunId: RunId,
    attemptId: RunAttemptId,
    title: Schema.String,
    description: Schema.String,
  },
  /** `editor.openFavorite` (⌘O): the details card's Open-in button acts, as apps/web's does. */
  /** The details card opened a server's preview: the right panel shows it. */
  RequestedShowPreview: { tabId: Schema.String },
  /** apps/web openFileInPreview: an HTML or PDF file link opens in the integrated browser. */
  RequestedOpenInBrowser: { path: Schema.String },
  /** An MCP app's approved message: sent as the user's, queued after the active turn. */
  RequestedSendAppMessage: { text: Schema.String },
  /** apps/web's sendStandaloneCommand, such as the goal line's `/goal resume`. */
  RequestedThreadCommand: { text: Schema.String, failureMessage: Schema.String },
  /** A scheduled run's message: its automation's editor in Settings. */
  PressedOpenAutomation: { taskId: ScheduledTaskId },
  /**
   * The server's find over the whole thread: its count and selected match. A progressive find
   * sends its first match before `complete`, while it still counts.
   */
  ReceivedFindResult: {
    query: Schema.String,
    total: Schema.Number,
    match: Schema.NullOr(ServerFindMatch),
    complete: Schema.Boolean,
  },
  FailedFindSearch: { query: Schema.String },
  /** A markdown link asked for its file in the editor, or selected in the file manager. */
  RequestedOpenPath: {
    path: Schema.String,
    line: Schema.NullOr(Schema.Number),
    reveal: Schema.Boolean,
  },
  StartedFileDrag: { path: Schema.String },
  FailedFileDrag: { message: Schema.String },
  /** apps/web's workspace file drop: files dragged over the chat, dropped, or taken away. */
  EnteredFileDrop: {},
  LeftFileDrop: {},
  DroppedFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  /** apps/web's paste-to-focus: a paste made with focus in the conversation goes to the composer. */
  PastedOutsideComposer: { text: Schema.String },
  /** An empty paste in the conversation, which under WSLg may be a Windows screenshot. */
  PastedEmptyOutsideComposer: {},
  /** The find bar's close button: find closes and focus stays where it is. */
  PressedCloseFind: {},
  /** The find bar's Retry after "Search failed". */
  PressedRetryFind: {},
  FailedRename: { message: Schema.String },
  /** Whether this session may change threads on the thread's environment (the operate scope). */
  ReceivedOperateAccess: { granted: Schema.Boolean },
  /** Whether this session may change the environment's settings (the settings-write scope). */
  ReceivedSettingsWriteAccess: { granted: Schema.Boolean },
  ChangedShortcutContext: { values: Schema.Record(Schema.String, Schema.Boolean) },
  ConfirmedArchiveThread: {},
  ConfirmedUnpinThread: {},
  CancelledUnpinThread: {},
  CancelledArchiveThread: {},
  /** The composer's "Restore branch", and the confirmation it asks over uncommitted changes. */
  PressedRestoreBranch: {},
  ConfirmedRestoreBranch: {},
  CancelledRestoreBranch: {},
  SucceededRestoreBranch: {},
  /** `checkout`: the switch failed; `update`: it switched, but the thread kept its branch. */
  FailedRestoreBranch: {
    stage: Schema.Literals(["checkout", "update"]),
    description: Schema.String,
  },
  DismissedBranchMismatch: { key: Schema.String },
  PressedHandoffAction: { action: Schema.Literals(["cancel", "adopt", "open", "retry"]) },
  /** The thread moved to a machine that is not turned off: the view follows it there. */
  ReceivedHandoffDestination: { turnedOff: Schema.Boolean },
  FailedHandoffAction: {
    action: Schema.Literals(["cancel", "adopt"]),
    description: Schema.String,
  },
  DismissedHandoff: { handoffId: Schema.String },
});
export type ThreadViewMessage = typeof ThreadViewMessage.Type;
