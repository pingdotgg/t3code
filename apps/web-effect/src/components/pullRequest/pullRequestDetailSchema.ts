import * as UiSchema from "effect/ui/UiSchema";
import type * as Html from "effect/ui/html/Html";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PullRequestAction,
  PullRequestDetail,
  PullRequestLabelCandidate,
  PullRequestListEntry,
  PullRequestMergeMethod,
  PullRequestReactionContent,
  PullRequestReviewCommentDraft,
  PullRequestReviewerCandidate,
  PullRequestReviewVerdict,
  PullRequestThreadComment,
} from "@t3tools/contracts/pullRequest";
import { PullRequestReviewGuideStop } from "@t3tools/contracts/pullRequestReviewGuide";
import { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";

import {
  DetailTab,
  PullRequestRefArgs,
  type PullRequestCompletionScope,
} from "./pullRequestRef.ts";
import { AskDraft, PullRequestHandoff } from "./pullRequestHandoff.ts";
import { ReviewCommentContext } from "../panel/reviewCommentContext.ts";
import { CodeTopLine } from "./codeViewTop.ts";
import {
  PullRequestDataCases,
  ReviewThreadId,
  type PullRequestLoaded,
} from "./pullRequestWrites.ts";

export const PullRequestDetailPanelProps = Schema.Struct({
  /** False while its thread stays mounted but hidden: it takes no document keys. */
  onScreen: Schema.optional(Schema.Boolean),
  reference: PullRequestRefArgs,
  /**
   * The machine whose keymap the app's shortcuts follow (App's home environment), as apps/web's
   * primaryServerKeybindingsAtom; this view's own when omitted.
   */
  homeEnvironmentId: Schema.optional(EnvironmentId),
  theme: Schema.Literals(["dark", "light"]),
  /**
   * The thread whose right panel shows the panel: its shortcuts then read that chat's context, as
   * apps/web's; on the pull requests page they read the page's.
   */
  shortcutScope: Schema.optional(Schema.String),
  /** The list row, which the panel shows while its detail loads. */
  seed: Schema.optional(Schema.NullOr(PullRequestListEntry)),
  /** apps/web's initialTab: the tab the panel opens on; Summary by default. */
  initialTab: Schema.optional(DetailTab),
  /** apps/web's composerDraftTarget: a composer sits beside the panel, and asks go into it. */
  besideComposer: Schema.optional(Schema.Boolean),
  /** Counts the right panel's Cmd+Shift+C presses for this tab, which copy its link. */
  copyRequest: Schema.optional(Schema.Number),
  /** apps/web's revealUrl: a link into this pull request to show, numbered so a repeat shows again. */
  revealRequest: Schema.optional(Schema.Struct({ seq: Schema.Number, url: Schema.String })),
});
export type PullRequestDetailPanelProps = typeof PullRequestDetailPanelProps.Type;

/** A line comment waiting to go out with the next review, with the line it shows. */
export const PendingReviewComment = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  draft: PullRequestReviewCommentDraft,
});
export type PendingReviewComment = typeof PendingReviewComment.Type;

/** apps/web's saved PendingReviewComment: the host's draft and its id; this app adds its label. */
export const SavedReviewComment = Schema.Struct({
  ...PullRequestReviewCommentDraft.fields,
  id: Schema.String,
  label: Schema.optional(Schema.String),
});

const ThreadReplies = Schema.Struct({
  comments: Schema.Array(PullRequestThreadComment),
  nextCursor: Schema.NullOr(Schema.String),
  loading: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});

export const PullRequestThreadPicker = Schema.Struct({
  linking: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});

export const StackAction = Schema.Literals(["merge", "enable-auto-merge", "update-branch"]);
export type StackAction = typeof StackAction.Type;

export const PullRequestDetailPanelModel = Schema.Struct({
  /** What the panel's thread publishes of apps/web's shortcut context. */
  shortcutContext: Schema.Record(Schema.String, Schema.Boolean),
  /** apps/web's "Link to thread" picker, while it is open. */
  threadPicker: Schema.NullOr(PullRequestThreadPicker),
  /** A head the server reported that the shown detail predates. */
  unseenHeadSha: Schema.NullOr(Schema.String),
  /** apps/web's Code tab refresh token: a refresh or a refresh signal reads its diff again. */
  codeRefresh: Schema.optional(Schema.Number),
  tab: DetailTab,
  /** A tab that shows the activity has been open, so its read stays; Guide alone never reads it. */
  activityWanted: Schema.Boolean,
  notice: Schema.NullOr(Schema.String),
  writeError: Schema.NullOr(Schema.String),
  pending: Schema.NullOr(Schema.String),
  /** A Check out picked while the detail loads, which runs once it arrives. */
  queuedCheckout: Schema.NullOr(Schema.Literals(["worktree", "local"])),
  armed: Schema.NullOr(Schema.String),
  /** The head the viewer approved from the header, shown as approved until the head moves. */
  approvedHead: Schema.NullOr(Schema.Struct({ sha: Schema.NullOr(Schema.String) })),
  mergeMethod: Schema.NullOr(PullRequestMergeMethod),
  stackOpen: Schema.Boolean,
  /** The stack action waiting on its confirm dialog, which lists the layers it lands. */
  stackConfirm: Schema.NullOr(StackAction),
  headerMenu: Schema.NullOr(Schema.Literals(["actions", "checkout", "freshness"])),
  composerOpen: Schema.Boolean,
  composerMode: Schema.Literals(["comment", "review"]),
  commentDraft: Schema.String,
  /** apps/web's review summary, kept apart from the comment form's text. */
  reviewSummary: Schema.String,
  reviewVerdict: PullRequestReviewVerdict,
  pendingComments: Schema.Array(PendingReviewComment),
  editingTitle: Schema.NullOr(Schema.String),
  /** A saved title the host hasn't confirmed yet, which the header shows as apps/web does. */
  savingTitle: Schema.NullOr(Schema.String),
  editingBody: Schema.NullOr(Schema.String),
  editingCommentId: Schema.NullOr(Schema.String),
  editingCommentBody: Schema.String,
  replyThreadId: Schema.NullOr(ReviewThreadId),
  replyDraft: Schema.String,
  replies: Schema.Record(Schema.String, ThreadReplies),
  reactionPickerFor: Schema.NullOr(Schema.String),
  collapsedSections: Schema.Array(Schema.String),
  commentFilterOpen: Schema.Boolean,
  hideBots: Schema.Boolean,
  hideResolved: Schema.Boolean,
  commentOrder: Schema.Literals(["newest", "oldest"]),
  timelineOrder: Schema.Literals(["newest", "oldest"]),
  /**
   * The Timeline's comment runs and the Summary's resolved or dismissed cards that are open, by
   * key; apps/web starts them closed.
   */
  openTimelineGroups: Schema.Array(Schema.String),
  /** The commit a Timeline commit row opens the Code tab on. */
  codeCommit: Schema.NullOr(Schema.String),
  /** The last link into the pull request; its item stays marked, and scrolls into view once. */
  revealLink: Schema.NullOr(
    Schema.Struct({ seq: Schema.Number, url: Schema.String, shown: Schema.Boolean }),
  ),
  /** apps/web's codeRevealRequest: a file a remark's location asked the Code tab to show. */
  codeFileReveal: Schema.NullOr(
    Schema.Struct({
      seq: Schema.Number,
      path: Schema.String,
      line: Schema.optional(CodeTopLine),
      shown: Schema.Boolean,
    }),
  ),
  picker: Schema.NullOr(Schema.Literals(["labels", "reviewers"])),
  pickerQuery: Schema.String,
  pickerError: Schema.NullOr(Schema.String),
  labelCandidates: Schema.NullOr(Schema.Array(PullRequestLabelCandidate)),
  reviewerCandidates: Schema.NullOr(Schema.Array(PullRequestReviewerCandidate)),
});
export type PullRequestDetailPanelModel = typeof PullRequestDetailPanelModel.Type;

/** The Model with what the panel's queries hold, as the panel's parts draw it. */
export interface DetailState extends PullRequestDetailPanelModel {
  readonly loaded: PullRequestLoaded | null;
  /** The panel's environment, which mints the body's host media. */
  readonly environmentId: EnvironmentId;
  /** A re-read is in flight; the shown detail stays until it answers. */
  readonly refreshing: boolean;
  /** Why the last read failed, while the previous detail stays on screen. */
  readonly error: string | null;
  readonly besideComposer: boolean;
  /** What `@`, `#` and `!` complete in the panel's comment boxes; null completes nothing. */
  readonly completionScope?: PullRequestCompletionScope | null;
  /** The time relative times read, from `AppClock`. */
  readonly nowMs: number;
}

/** The body of the pull request itself reacts under this id. */
export const BODY_REACTION_SUBJECT = "__body__";

export const PullRequestDetailPanelMessage = UiSchema.TaggedEnum({
  ...PullRequestDataCases,
  ChangedShortcutContext: { values: Schema.Record(Schema.String, Schema.Boolean) },
  /** The detail query answered, or failed. */
  ReceivedPullRequestDetail: {},
  SucceededCopy: { label: Schema.String, copied: Schema.Boolean },
  ReceivedRefreshSignal: {},
  RequestedFinishReviewFromGuide: {},
  SelectedTab: { tab: DetailTab },
  ReceivedRevealLink: { seq: Schema.Number, url: Schema.String },
  /** The linked item scrolled into view; a Timeline comment run it sits in stays open. */
  RevealedLink: { seq: Schema.Number, group: Schema.NullOr(Schema.String) },
  /** A remark's file location, which opens the file in the Code tab at its line, if it has one. */
  PressedOpenFileInCode: { path: Schema.String, line: Schema.optional(CodeTopLine) },
  RevealedCodeFile: { seq: Schema.Number },
  /** The pointer rests on a tab, or focus reaches it; null when the pointer leaves the tabs. */
  PointedAtTab: { tab: Schema.NullOr(DetailTab) },
  PressedRefresh: {},
  PressedRetry: {},
  PressedLoadNewCommits: {},
  DismissedNotice: {},
  SelectedMergeMethod: { method: PullRequestMergeMethod },
  /** `primary`: the header's main button, which arms apart from the menu's same action. */
  PressedAction: { action: PullRequestAction, primary: Schema.optional(Schema.Boolean) },
  PressedCancelConfirm: {},
  /** apps/web's header Approve: the first press arms it, the second approves. */
  PressedApprove: {},
  PressedUpdateBranch: { method: Schema.Literals(["merge", "rebase"]) },
  RequestedOpenHeaderMenu: { menu: Schema.Literals(["actions", "checkout", "freshness"]) },
  RequestedCloseHeaderMenu: {},
  PressedOpenExternal: { url: Schema.String },
  RequestedOpenStack: {},
  RequestedCloseStack: {},
  PressedStackLayer: { number: Schema.Number },
  PressedStackAction: { action: StackAction },
  ConfirmedStackAction: {},
  CancelledStackAction: {},
  PressedCancelStackAutoMerge: {},
  PressedRetryStack: {},
  PressedCopy: { text: Schema.String, label: Schema.String },
  PressedCheckout: { mode: Schema.Literals(["worktree", "local"]) },
  PressedLaunchReviewThread: {},
  PressedExplainPullRequest: {},
  PressedFixChecks: {},
  PressedAskPullRequest: {},
  PressedOpenLinkedThread: { threadId: ThreadId },
  RequestedOpenComposer: {},
  RequestedCloseComposer: {},
  SelectedComposerMode: { mode: Schema.Literals(["comment", "review"]) },
  UpdatedCommentDraft: { value: Schema.String },
  UpdatedReviewSummary: { value: Schema.String },
  /** The unsent comment, review summary and line comments kept for this pull request. */
  RestoredCommentDraft: {
    body: Schema.NullOr(Schema.String),
    summary: Schema.NullOr(Schema.String),
    comments: Schema.Array(SavedReviewComment),
  },
  SelectedReviewVerdict: { verdict: PullRequestReviewVerdict },
  PressedSubmitComment: {},
  PressedCommentAndAction: { action: Schema.Literals(["close", "reopen"]) },
  PressedSubmitReview: {},
  PressedEditTitle: {},
  UpdatedTitleDraft: { value: Schema.String },
  PressedSaveTitle: {},
  PressedCancelTitle: {},
  PressedEditBody: {},
  UpdatedBodyDraft: { value: Schema.String },
  PressedSaveBody: {},
  PressedCancelBody: {},
  PressedEditComment: { commentId: Schema.String, body: Schema.String },
  UpdatedEditCommentBody: { value: Schema.String },
  PressedSaveComment: { kind: Schema.Literals(["issue-comment", "review-comment"]) },
  PressedCancelEditComment: {},
  PressedReply: { threadId: ReviewThreadId },
  UpdatedReplyDraft: { value: Schema.String },
  PressedSendReply: {},
  PressedCancelReply: {},
  PressedLoadMoreReplies: { threadId: ReviewThreadId, cursor: Schema.String },
  PressedResolveThread: { threadId: ReviewThreadId, resolved: Schema.Boolean },
  ToggledReactionPicker: { subject: Schema.String },
  PressedToggleReaction: {
    subject: Schema.String,
    content: PullRequestReactionContent,
    reacted: Schema.Boolean,
  },
  ToggledSection: { id: Schema.String },
  RequestedOpenCommentFilter: {},
  PressedResolveConflicts: {},
  RequestedCloseCommentFilter: {},
  ToggledHideBots: {},
  ToggledHideResolved: {},
  ToggledCommentOrder: {},
  ToggledTimelineOrder: {},
  ToggledTimelineGroup: { key: Schema.String },
  /** A collapsed comment's preview, which opens it and moves focus to its status button. */
  PressedFinishedPreview: { key: Schema.String },
  PressedOpenCommit: { oid: Schema.String },
  PressedOpenPicker: { picker: Schema.Literals(["labels", "reviewers"]) },
  ClosedPicker: {},
  UpdatedPickerQuery: { value: Schema.String },
  PressedToggleLabel: { name: Schema.String, applied: Schema.Boolean },
  PressedToggleReviewer: {
    id: Schema.String,
    kind: Schema.Literals(["user", "team"]),
    requested: Schema.Boolean,
  },
  PostedCodeLineComment: {},
  AddedPendingComment: { comment: PendingReviewComment },
  RemovedPendingComment: { id: Schema.String },
  PressedDiscardPending: {},
  RequestedAskAboutSelectedLines: { comment: ReviewCommentContext, request: Schema.String },
  RequestedAskAboutStopFromGuide: {
    index: Schema.Number,
    stop: PullRequestReviewGuideStop,
    question: Schema.String,
  },
  PressedLinkToThread: {},
  PickedThread: { threadId: ThreadId },
  SucceededLinkThread: {},
  FailedLinkThread: { message: Schema.String },
  ClosedThreadPicker: {},
  PressedCopyNumberShortcut: {},
  RequestedCopyReference: {},
  /** A held Cmd+Shift+C repeating, which copies once. */
  HeldCopyReference: {},
  PressedFixReviewThread: { threadId: ReviewThreadId },
  /** apps/web's Add to chat: a remark on a line goes as its conversation, by the conversation's id. */
  PressedAddToChat: { kind: Schema.Literals(["comment", "thread"]), id: Schema.String },
});
export type PullRequestDetailPanelMessage = typeof PullRequestDetailPanelMessage.Type;

/**
 * A detail read's merge verdict: hosts calculate it lazily, so the list can still say unknown
 * when the detail knows.
 */
export const ObservedMergeability = PullRequestDetail.mapFields((fields) => ({
  state: fields.state,
  mergeability: fields.mergeability,
  headBranch: fields.headBranch,
  baseBranch: fields.baseBranch,
  updatedAt: fields.updatedAt,
  observedAt: fields.observedAt,
}));

export const PullRequestDetailPanelEvents = UiSchema.TaggedEnum({
  RequestedLaunchThread: {
    project: ScopedProjectRef,
    prompt: Schema.String,
    draft: Schema.optional(AskDraft),
  },
  RequestedOpenThread: { thread: ScopedThreadRef },
  /** apps/web's writeHandoffToComposer: an ask goes into the composer beside the panel. */
  RequestedAddToComposer: { handoff: PullRequestHandoff },
  /** The user picked another tab, which a reopened panel starts on, as apps/web's onTabChange. */
  ChangedTab: { tab: DetailTab },
  /** A layer of this pull request's stack, in the same repository. */
  RequestedSelectPullRequest: { number: Schema.Number },
  /** The pull request is checked out; a thread should open on that branch and worktree. */
  RequestedCheckoutThread: {
    project: ScopedProjectRef,
    branch: Schema.String,
    worktreePath: Schema.NullOr(Schema.String),
    prompt: Schema.String,
  },
  Changed: {
    state: Schema.Literals(["open", "closed", "merged"]),
    isDraft: Schema.Boolean,
    title: Schema.String,
    observed: Schema.optional(ObservedMergeability),
    /** An open pull request's required check has yet to report, which the host's rollup leaves out. */
    unreportedCheck: Schema.optional(Schema.Boolean),
  },
});
export type PullRequestDetailPanelEvents = typeof PullRequestDetailPanelEvents.Type;

export type DetailH = Html.H<PullRequestDetailPanelMessage>;
