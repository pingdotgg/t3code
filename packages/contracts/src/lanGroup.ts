import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { BoardColumn } from "./board.ts";
import { ModelSelection } from "./modelSelection.ts";

/**
 * LAN groups (局域网协作): a group lives on its owner's T3 server, see
 * docs/internals/lan-group-design.md. The four work lines build against this module: change it
 * only by adding optional fields, and list every change in the hand-off.
 */

export const LanGroupId = TrimmedNonEmptyString.pipe(Schema.brand("LanGroupId"));
export type LanGroupId = typeof LanGroupId.Type;
export const LanGroupMemberId = TrimmedNonEmptyString.pipe(Schema.brand("LanGroupMemberId"));
export type LanGroupMemberId = typeof LanGroupMemberId.Type;
export const LanGroupMessageId = TrimmedNonEmptyString.pipe(Schema.brand("LanGroupMessageId"));
export type LanGroupMessageId = typeof LanGroupMessageId.Type;
export const LanGroupTaskId = TrimmedNonEmptyString.pipe(Schema.brand("LanGroupTaskId"));
export type LanGroupTaskId = typeof LanGroupTaskId.Type;
export const LanGroupDraftId = TrimmedNonEmptyString.pipe(Schema.brand("LanGroupDraftId"));
export type LanGroupDraftId = typeof LanGroupDraftId.Type;
/** One offer of one round of an AI task: `${taskId}#${round}`, so a repeated offer is the same job. */
export const LanGroupJobId = TrimmedNonEmptyString.pipe(Schema.brand("LanGroupJobId"));
export type LanGroupJobId = typeof LanGroupJobId.Type;
export const LanGroupAttachmentId = TrimmedNonEmptyString.pipe(
  Schema.brand("LanGroupAttachmentId"),
);
export type LanGroupAttachmentId = typeof LanGroupAttachmentId.Type;
export const LanGroupTaskChangeId = TrimmedNonEmptyString.pipe(
  Schema.brand("LanGroupTaskChangeId"),
);
export type LanGroupTaskChangeId = typeof LanGroupTaskChangeId.Type;
/** Chosen by the sender of a command; the host answers a repeated id with the first result. */
export const LanGroupRequestId = TrimmedNonEmptyString.pipe(Schema.brand("LanGroupRequestId"));
export type LanGroupRequestId = typeof LanGroupRequestId.Type;

export const lanGroupJobId = (taskId: LanGroupTaskId, round: number): LanGroupJobId =>
  LanGroupJobId.make(`${taskId}#${round}`);

export const LAN_GROUP_NAME_MAX_LENGTH = 60;
export const LAN_GROUP_MEMBER_NAME_MAX_LENGTH = 40;
export const LAN_GROUP_MESSAGE_MAX_LENGTH = 8_000;
export const LAN_GROUP_RETURN_REASON_MAX_LENGTH = 4_000;
/** Messages a snapshot carries; older ones are not shown in the first version. */
export const LAN_GROUP_SNAPSHOT_MESSAGE_LIMIT = 300;
export const LAN_GROUP_ATTACHMENT_MAX_BYTES = 4 * 1024 * 1024;
/** Files one chat message can carry. */
export const LAN_GROUP_MESSAGE_ATTACHMENTS_MAX = 4;
/** All chat files a group keeps, uploaded but not yet sent included. */
export const LAN_GROUP_ATTACHMENTS_TOTAL_MAX_BYTES = 256 * 1024 * 1024;
/** Tasks AIs may hand out under one task a person asked for, and how deep the hand-offs go. */
export const LAN_GROUP_DELEGATION_MAX_TASKS = 8;
export const LAN_GROUP_DELEGATION_MAX_DEPTH = 3;
/** Changes to group tasks one AI job may propose. */
export const LAN_GROUP_TASK_CHANGE_PROPOSALS_MAX = 5;
/** Image types shown inline; every other file is only offered as a download. */
export const LAN_GROUP_INLINE_IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
] as const;
export const LAN_GROUP_DEFAULT_PORT = 3774;
/** Every host route sits under this prefix on the group port. */
export const LAN_GROUP_HOST_PREFIX = "/lan-group/v1";
/** Browser pages, served by the group port from the web bundle. */
export const LAN_GROUP_BROWSER_JOIN_PATH = "/lan-group/join";
export const LAN_GROUP_BROWSER_APP_PATH = "/lan-group/app";
/**
 * On a member's own T3 server: `${path}/<groupId>/<attachmentId>` reads a group's file for this
 * machine's screens, from its store when it hosts the group, over the member link when it joined.
 */
export const LAN_GROUP_LOCAL_ATTACHMENT_PATH = "/api/lan-group/attachments";
/** One cookie per group a browser joined. */
export const lanGroupSessionCookieName = (groupId: string) => `t3_lan_group_${groupId}`;

export const LanGroupName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(LAN_GROUP_NAME_MAX_LENGTH),
);
export const LanGroupMemberName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(LAN_GROUP_MEMBER_NAME_MAX_LENGTH),
);

export const LanGroupMemberRole = Schema.Literals(["owner", "member"]);
export type LanGroupMemberRole = typeof LanGroupMemberRole.Type;
/** desktop: a member's T3 server joined. browser: a person joined from a browser page. */
export const LanGroupMemberClient = Schema.Literals(["desktop", "browser"]);
export type LanGroupMemberClient = typeof LanGroupMemberClient.Type;
export const LanGroupAiStatus = Schema.Literals(["idle", "working", "offline"]);
export type LanGroupAiStatus = typeof LanGroupAiStatus.Type;

export const LanGroupMember = Schema.Struct({
  id: LanGroupMemberId,
  name: LanGroupMemberName,
  role: LanGroupMemberRole,
  client: LanGroupMemberClient,
  online: Schema.Boolean,
  joinedAt: IsoDateTime,
  /** The member's own AI, when their T3 Code offers it to groups. Never for browser members. */
  ai: Schema.NullOr(Schema.Struct({ status: LanGroupAiStatus })),
});
export type LanGroupMember = typeof LanGroupMember.Type;

/** Who can be @-mentioned, and who a task can go to. */
export const LanGroupAssignee = Schema.Union([
  Schema.Struct({ type: Schema.Literal("member"), memberId: LanGroupMemberId }),
  Schema.Struct({ type: Schema.Literal("group-ai") }),
  Schema.Struct({ type: Schema.Literal("member-ai"), memberId: LanGroupMemberId }),
]);
export type LanGroupAssignee = typeof LanGroupAssignee.Type;
export const LanGroupMention = LanGroupAssignee;
export type LanGroupMention = LanGroupAssignee;

/** An AI that takes jobs: the group's, or one member's. */
export const LanGroupAiRef = Schema.Union([
  Schema.Struct({ type: Schema.Literal("group-ai") }),
  Schema.Struct({ type: Schema.Literal("member-ai"), memberId: LanGroupMemberId }),
]);
export type LanGroupAiRef = typeof LanGroupAiRef.Type;

/** Who wrote a message. Only `member` authors can wake an AI. */
export const LanGroupActor = Schema.Union([
  Schema.Struct({ type: Schema.Literal("member"), memberId: LanGroupMemberId }),
  Schema.Struct({ type: Schema.Literal("group-ai") }),
  Schema.Struct({ type: Schema.Literal("member-ai"), memberId: LanGroupMemberId }),
  Schema.Struct({ type: Schema.Literal("system") }),
]);
export type LanGroupActor = typeof LanGroupActor.Type;

export const LanGroupInfo = Schema.Struct({
  id: LanGroupId,
  name: LanGroupName,
  ownerMemberId: LanGroupMemberId,
  createdAt: IsoDateTime,
  groupAi: Schema.Struct({
    /** The host project's name, for members; the project id stays on the host. */
    projectLabel: Schema.NullOr(Schema.String),
    /** Members whose requests the group AI takes without asking the owner. The owner always is. */
    directCommanders: Schema.Array(LanGroupMemberId),
    /** The model and its options (reasoning effort) the owner picked for the group AI; none: defaults. */
    modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
    /** Members whose AI may hand the group AI tasks that start without asking the owner. */
    trustedDispatchers: Schema.optional(Schema.Array(LanGroupMemberId)),
    /** Whether a task's requester may approve the group AI's requests (default true). */
    requesterMayApprove: Schema.optional(Schema.Boolean),
  }),
});
export type LanGroupInfo = typeof LanGroupInfo.Type;

export const LanGroupAttachment = Schema.Struct({
  id: LanGroupAttachmentId,
  name: TrimmedNonEmptyString,
  mimeType: TrimmedNonEmptyString,
  bytes: NonNegativeInt,
});
export type LanGroupAttachment = typeof LanGroupAttachment.Type;

export const LanGroupMessageCard = Schema.Union([
  /** A plan the group AI drafted; the owner confirms it onto the group board. */
  Schema.Struct({ type: Schema.Literal("task-draft"), draftId: LanGroupDraftId }),
  /** The one card per AI task that updates in place: started, pull request, waiting for review. */
  Schema.Struct({ type: Schema.Literal("task-progress"), taskId: LanGroupTaskId }),
  Schema.Struct({
    type: Schema.Literal("member-event"),
    event: Schema.Literals(["joined", "left", "removed"]),
    memberId: LanGroupMemberId,
  }),
  /** An AI at work needs a person: a command to approve or a question to answer. */
  Schema.Struct({
    type: Schema.Literal("job-request"),
    jobId: LanGroupJobId,
    requestId: TrimmedNonEmptyString,
  }),
  /** An AI at work proposes to change or delete a task; a person agrees or not. */
  Schema.Struct({ type: Schema.Literal("task-change"), proposalId: LanGroupTaskChangeId }),
]);
export type LanGroupMessageCard = typeof LanGroupMessageCard.Type;

/** Where an @ sits in the message text (UTF-16 offsets), so the host strips it in any language. */
export const LanGroupMentionSpan = Schema.Struct({
  mention: LanGroupMention,
  start: NonNegativeInt,
  end: NonNegativeInt,
});
export type LanGroupMentionSpan = typeof LanGroupMentionSpan.Type;

export const LanGroupMessage = Schema.Struct({
  id: LanGroupMessageId,
  /** The host's event sequence when the message was first written; orders the chat. */
  seq: NonNegativeInt,
  author: LanGroupActor,
  text: Schema.String.check(Schema.isMaxLength(LAN_GROUP_MESSAGE_MAX_LENGTH)),
  mentions: Schema.Array(LanGroupMention),
  replyTo: Schema.NullOr(LanGroupMessageId),
  card: Schema.NullOr(LanGroupMessageCard),
  /** Files sent with the message; a message may carry files and no text. */
  attachments: Schema.optional(Schema.Array(LanGroupAttachment)),
  /** Where the @s sit in `text`, when the sender's client said. */
  mentionSpans: Schema.optional(Schema.Array(LanGroupMentionSpan)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type LanGroupMessage = typeof LanGroupMessage.Type;

/** work: something to do. review: a person checks the work tasks in `reviews`. */
export const LanGroupTaskKind = Schema.Literals(["work", "review"]);
export type LanGroupTaskKind = typeof LanGroupTaskKind.Type;

export const LanGroupJobStage = Schema.Literals([
  "offered",
  "waiting-approval",
  "declined",
  "started",
  "pr-opened",
  "awaiting-review",
  "failed",
]);
export type LanGroupJobStage = typeof LanGroupJobStage.Type;

export const LanGroupChecksState = Schema.Literals(["none", "pending", "passing", "failing"]);
export type LanGroupChecksState = typeof LanGroupChecksState.Type;

/** What the AI doing an AI task last reported, for its round. */
export const LanGroupTaskProgress = Schema.Struct({
  round: NonNegativeInt,
  stage: LanGroupJobStage,
  prUrl: Schema.NullOr(Schema.String),
  prTitle: Schema.NullOr(Schema.String),
  checks: LanGroupChecksState,
  /** The pushed branch, so a task that waits on this one can start from it. */
  branch: Schema.NullOr(Schema.String),
  summary: Schema.NullOr(Schema.String),
  screenshots: Schema.Array(LanGroupAttachment),
  /** The AI's machine took this round, though it may not have started (no project yet, say). */
  accepted: Schema.optional(Schema.Boolean),
  updatedAt: IsoDateTime,
});
export type LanGroupTaskProgress = typeof LanGroupTaskProgress.Type;

export const LanGroupRoundKind = Schema.Literals(["first", "returned", "retry"]);
export type LanGroupRoundKind = typeof LanGroupRoundKind.Type;

/** An AI handed the task out: who started the chain, and how far down it the task is. */
export const LanGroupTaskOrigin = Schema.Struct({
  /** The AI that handed it out. */
  dispatchedBy: LanGroupAiRef,
  /** The task that AI was working on. */
  parentTaskId: LanGroupTaskId,
  /** The first task in the chain, which a person asked for; limits count against it. */
  rootTaskId: LanGroupTaskId,
  /** 1 for a task handed out by the AI of a task a person asked for. */
  depth: NonNegativeInt,
});
export type LanGroupTaskOrigin = typeof LanGroupTaskOrigin.Type;

export const LanGroupTask = Schema.Struct({
  id: LanGroupTaskId,
  groupId: LanGroupId,
  /** The requirement it is part of, e.g. 导出支持 Excel; the draft's title. */
  requirement: Schema.NullOr(Schema.String),
  draftId: Schema.NullOr(LanGroupDraftId),
  title: TrimmedNonEmptyString,
  details: Schema.String,
  acceptanceCriteria: Schema.Array(Schema.String),
  kind: LanGroupTaskKind,
  assignee: LanGroupAssignee,
  /** Tasks that must be done first. A task under review is not done until its review passes. */
  waitsOn: Schema.Array(LanGroupTaskId),
  /** Review tasks only: the work tasks it checks. */
  reviews: Schema.Array(LanGroupTaskId),
  column: BoardColumn,
  requestedBy: LanGroupMemberId,
  /** Starts at 0; a returned review sends its work tasks to the next round. */
  round: NonNegativeInt,
  returnReason: Schema.NullOr(Schema.String),
  progress: Schema.NullOr(LanGroupTaskProgress),
  sourceMessageId: Schema.NullOr(LanGroupMessageId),
  /** Images and files that go to the AI with the task, from the message that asked for it. */
  attachments: Schema.optional(Schema.Array(LanGroupAttachment)),
  /** Set when an AI handed this task out while working on another one. */
  origin: Schema.optional(Schema.NullOr(LanGroupTaskOrigin)),
  /**
   * The model (and its options) the assignee picked when handing their own task to their AI;
   * only that member's machine uses it. Null: that machine's settings decide.
   */
  aiModel: Schema.optional(Schema.NullOr(ModelSelection)),
  /** Why the current round started: the first offer, a review sent it back, or a retry. */
  roundKind: Schema.optional(LanGroupRoundKind),
  /**
   * The person whose task this was before they handed it to an AI. Until that AI takes the
   * round, or after it declines, they can take it back or hand it to another AI.
   */
  handedOnBy: Schema.optional(Schema.NullOr(LanGroupMemberId)),
  /** Taken off the board (removed or deleted, when nothing waits on it); never counts as done. */
  archivedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
});
export type LanGroupTask = typeof LanGroupTask.Type;

export const LanGroupDraftTask = Schema.Struct({
  /** Names the task inside the draft; `waitsOn` and `reviews` use these. */
  ref: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  details: Schema.String,
  acceptanceCriteria: Schema.Array(Schema.String),
  kind: LanGroupTaskKind,
  assignee: LanGroupAssignee,
  waitsOn: Schema.Array(TrimmedNonEmptyString),
  reviews: Schema.Array(TrimmedNonEmptyString),
});
export type LanGroupDraftTask = typeof LanGroupDraftTask.Type;

export const LanGroupDraftStatus = Schema.Literals(["pending", "confirmed", "discarded"]);
export type LanGroupDraftStatus = typeof LanGroupDraftStatus.Type;

export const LanGroupDraft = Schema.Struct({
  id: LanGroupDraftId,
  title: TrimmedNonEmptyString,
  requestedBy: LanGroupMemberId,
  sourceMessageId: Schema.NullOr(LanGroupMessageId),
  tasks: Schema.Array(LanGroupDraftTask),
  status: LanGroupDraftStatus,
  createdAt: IsoDateTime,
});
export type LanGroupDraft = typeof LanGroupDraft.Type;

export const LanGroupJob = Schema.Struct({
  id: LanGroupJobId,
  groupId: LanGroupId,
  groupName: LanGroupName,
  taskId: LanGroupTaskId,
  round: NonNegativeInt,
  ai: LanGroupAiRef,
  requestedBy: Schema.Struct({ memberId: LanGroupMemberId, name: LanGroupMemberName }),
  task: Schema.Struct({
    title: TrimmedNonEmptyString,
    details: Schema.String,
    acceptanceCriteria: Schema.Array(Schema.String),
    requirement: Schema.NullOr(Schema.String),
  }),
  /** Why the last round was returned; null on the first round. */
  returnReason: Schema.NullOr(Schema.String),
  /** A pushed branch of a task this one waited on, to start from; null starts from the default. */
  baseBranch: Schema.NullOr(Schema.String),
  /** Images and files to hand the AI; the machine fetches them from the host. */
  attachments: Schema.optional(Schema.Array(LanGroupAttachment)),
  /** Set when another AI handed the task out; the approval rules treat that AI as the requester. */
  origin: Schema.optional(Schema.NullOr(LanGroupTaskOrigin)),
  /**
   * With `origin`: the member whose AI handed it out, the group owner for the group AI, which a
   * machine that only joined the group cannot tell by itself.
   */
  dispatcherOwnerId: Schema.optional(LanGroupMemberId),
  /** The assignee's own pick when they handed their task to their AI. */
  aiModel: Schema.optional(Schema.NullOr(ModelSelection)),
  roundKind: Schema.optional(LanGroupRoundKind),
  offeredAt: IsoDateTime,
});
export type LanGroupJob = typeof LanGroupJob.Type;

/** A question the AI asks, simplified from the thread's own request. */
export const LanGroupJobQuestion = Schema.Struct({
  id: TrimmedNonEmptyString,
  question: TrimmedNonEmptyString,
  options: Schema.Array(TrimmedNonEmptyString),
  multiSelect: Schema.Boolean,
  /** Whether an answer outside `options` is accepted. */
  allowCustom: Schema.Boolean,
});
export type LanGroupJobQuestion = typeof LanGroupJobQuestion.Type;

export const LanGroupJobRequestStatus = Schema.Literals([
  "pending",
  "approved",
  "declined",
  "answered",
  /** Settled in the thread itself, or no longer needed. */
  "closed",
]);
export type LanGroupJobRequestStatus = typeof LanGroupJobRequestStatus.Type;

/**
 * Something an AI at work waits on a person for, mirrored into the group: approve a command (or
 * another action) or answer questions. The AI's owner can always settle it; the task's requester
 * too unless the owner turned that off for the group.
 */
export const LanGroupJobRequest = Schema.Struct({
  jobId: LanGroupJobId,
  taskId: LanGroupTaskId,
  /** The thread's own request id, unique within the job. */
  requestId: TrimmedNonEmptyString,
  kind: Schema.Literals(["approval", "question"]),
  /** approval: what the AI wants to do, e.g. the command line. */
  title: Schema.String,
  /** approval: the AI's reason or the tool's details, as plain text. */
  detail: Schema.String,
  /** question only. */
  questions: Schema.Array(LanGroupJobQuestion),
  /** Members who may settle it, decided by the AI's machine. */
  deciders: Schema.Array(LanGroupMemberId),
  status: LanGroupJobRequestStatus,
  resolvedBy: Schema.NullOr(LanGroupMemberId),
  /** declined: the reason given. */
  reason: Schema.NullOr(Schema.String),
  /** answered: question id → chosen or typed answers. */
  answers: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type LanGroupJobRequest = typeof LanGroupJobRequest.Type;

/** A person settling a job request, passed on to the AI's machine. */
export const LanGroupJobRequestAnswer = Schema.Struct({
  jobId: LanGroupJobId,
  requestId: TrimmedNonEmptyString,
  decision: Schema.Literals(["approve", "decline", "answer"]),
  reason: Schema.NullOr(Schema.String),
  answers: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  by: Schema.Struct({ memberId: LanGroupMemberId, name: LanGroupMemberName }),
});
export type LanGroupJobRequestAnswer = typeof LanGroupJobRequestAnswer.Type;

/** A group reply to a task's progress card, passed into the AI's thread. */
export const LanGroupJobMessage = Schema.Struct({
  jobId: LanGroupJobId,
  messageId: LanGroupMessageId,
  from: Schema.Struct({ memberId: LanGroupMemberId, name: LanGroupMemberName }),
  text: Schema.String,
  attachments: Schema.Array(LanGroupAttachment),
});
export type LanGroupJobMessage = typeof LanGroupJobMessage.Type;

/** What changes on a task; the fields left out stay as they are. */
export const LanGroupTaskEdit = Schema.Struct({
  title: Schema.optional(TrimmedNonEmptyString),
  details: Schema.optional(Schema.String),
  acceptanceCriteria: Schema.optional(Schema.Array(Schema.String)),
  assignee: Schema.optional(LanGroupAssignee),
});
export type LanGroupTaskEdit = typeof LanGroupTaskEdit.Type;

export const LanGroupTaskChange = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("update"), fields: LanGroupTaskEdit }),
  Schema.Struct({ kind: Schema.Literal("delete") }),
]);
export type LanGroupTaskChange = typeof LanGroupTaskChange.Type;

export const LanGroupTaskChangeStatus = Schema.Literals([
  "pending",
  "approved",
  "declined",
  /** Approved, but the task could no longer be changed that way (it started, say). */
  "stale",
]);
export type LanGroupTaskChangeStatus = typeof LanGroupTaskChangeStatus.Type;

/**
 * An AI at work proposes to change or delete a group task. The task's requester or the group
 * owner agrees or not; an agreed change is made as that person, by the same rules.
 */
export const LanGroupTaskChangeProposal = Schema.Struct({
  id: LanGroupTaskChangeId,
  /** The job of the AI that proposed it; that AI hears how it was settled. */
  jobId: LanGroupJobId,
  proposedBy: LanGroupAiRef,
  taskId: LanGroupTaskId,
  change: LanGroupTaskChange,
  /** The task as it was when proposed, so the card shows before and after. */
  before: Schema.Struct({
    title: TrimmedNonEmptyString,
    details: Schema.String,
    acceptanceCriteria: Schema.Array(Schema.String),
    assignee: LanGroupAssignee,
  }),
  reason: Schema.String,
  /** The task's requester and the group owner. */
  deciders: Schema.Array(LanGroupMemberId),
  status: LanGroupTaskChangeStatus,
  resolvedBy: Schema.NullOr(LanGroupMemberId),
  /** declined: the reason given, if any. */
  declineReason: Schema.NullOr(Schema.String),
  /** stale: why the change could not be made. */
  staleReason: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type LanGroupTaskChangeProposal = typeof LanGroupTaskChangeProposal.Type;

export const LanGroupJobDecision = Schema.Literals(["accept", "decline"]);
export type LanGroupJobDecision = typeof LanGroupJobDecision.Type;

export const LanGroupSnapshot = Schema.Struct({
  group: LanGroupInfo,
  me: LanGroupMemberId,
  members: Schema.Array(LanGroupMember),
  /** The newest messages, oldest first. */
  messages: Schema.Array(LanGroupMessage),
  tasks: Schema.Array(LanGroupTask),
  drafts: Schema.Array(LanGroupDraft),
  /** Requests of AIs at work that are pending or were settled recently. */
  jobRequests: Schema.optional(Schema.Array(LanGroupJobRequest)),
  /** Task changes AIs proposed that are pending or were settled recently. */
  taskChanges: Schema.optional(Schema.Array(LanGroupTaskChangeProposal)),
  /** The last event sequence the snapshot includes; subscribe after it. */
  lastSeq: NonNegativeInt,
  /** The last message sequence `me` has read. */
  readSeq: NonNegativeInt,
  /** Owner only: the current invite link. */
  inviteUrl: Schema.NullOr(Schema.String),
});
export type LanGroupSnapshot = typeof LanGroupSnapshot.Type;

export const LanGroupEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("group.updated"), group: LanGroupInfo }),
  Schema.Struct({ type: Schema.Literal("member.upserted"), member: LanGroupMember }),
  Schema.Struct({ type: Schema.Literal("member.removed"), memberId: LanGroupMemberId }),
  Schema.Struct({ type: Schema.Literal("message.upserted"), message: LanGroupMessage }),
  Schema.Struct({ type: Schema.Literal("task.upserted"), task: LanGroupTask }),
  Schema.Struct({ type: Schema.Literal("draft.upserted"), draft: LanGroupDraft }),
  /** Only to the member it is about. */
  Schema.Struct({ type: Schema.Literal("read.updated"), readSeq: NonNegativeInt }),
  /** Only to the member whose machine runs that AI (the host itself for the group AI). */
  Schema.Struct({ type: Schema.Literal("job.offered"), job: LanGroupJob }),
  Schema.Struct({ type: Schema.Literal("job.withdrawn"), jobId: LanGroupJobId }),
  /** Only to the machine running the job's AI: a person settled one of its requests. */
  Schema.Struct({ type: Schema.Literal("job.answered"), answer: LanGroupJobRequestAnswer }),
  /** Only to the machine running the job's AI: someone replied to the task's progress card. */
  Schema.Struct({ type: Schema.Literal("job.message"), message: LanGroupJobMessage }),
  Schema.Struct({ type: Schema.Literal("job-request.upserted"), request: LanGroupJobRequest }),
  Schema.Struct({
    type: Schema.Literal("task-change.upserted"),
    proposal: LanGroupTaskChangeProposal,
  }),
  /** Only to the removed member; the connection closes after it. */
  Schema.Struct({ type: Schema.Literal("you.removed") }),
  /** The host no longer has the events after the subscriber's position: take a new snapshot. */
  Schema.Struct({ type: Schema.Literal("resync.required") }),
]);
export type LanGroupEvent = typeof LanGroupEvent.Type;

export const LanGroupEventEnvelope = Schema.Struct({
  seq: NonNegativeInt,
  event: LanGroupEvent,
});
export type LanGroupEventEnvelope = typeof LanGroupEventEnvelope.Type;

export const LanGroupJobReport = Schema.Struct({
  jobId: LanGroupJobId,
  stage: LanGroupJobStage,
  prUrl: Schema.optional(Schema.NullOr(Schema.String)),
  prTitle: Schema.optional(Schema.NullOr(Schema.String)),
  checks: Schema.optional(LanGroupChecksState),
  branch: Schema.optional(Schema.NullOr(Schema.String)),
  summary: Schema.optional(Schema.NullOr(Schema.String)),
  screenshots: Schema.optional(Schema.Array(LanGroupAttachmentId)),
  /**
   * Counts up with each new report of the job; a retry repeats it. The host applies a report only
   * when it is newer than the last one it applied.
   */
  seq: Schema.optional(NonNegativeInt),
});
export type LanGroupJobReport = typeof LanGroupJobReport.Type;

/** One step of work a message hands out: who does it and what, with the @ already taken out. */
export const LanGroupWorkStep = Schema.Struct({
  assignee: LanGroupAssignee,
  title: TrimmedNonEmptyString,
  details: Schema.String,
});
export type LanGroupWorkStep = typeof LanGroupWorkStep.Type;

/**
 * Work the sender confirmed before sending a message that @s several AIs or people: in order
 * (each step waits on the one before) or all at once. Without it, the host turns each @ of an AI
 * into its own task as before.
 */
export const LanGroupWorkPlan = Schema.Struct({
  mode: Schema.Literals(["sequential", "parallel"]),
  steps: Schema.Array(LanGroupWorkStep).check(Schema.isMinLength(1)),
});
export type LanGroupWorkPlan = typeof LanGroupWorkPlan.Type;

const LanGroupAttachmentIds = Schema.Array(LanGroupAttachmentId).check(
  Schema.isMaxLength(LAN_GROUP_MESSAGE_ATTACHMENTS_MAX),
);

export const LanGroupCommand = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("message.send"),
    /** May be empty when the message carries attachments. */
    text: TrimmedString.check(Schema.isMaxLength(LAN_GROUP_MESSAGE_MAX_LENGTH)),
    mentions: Schema.Array(LanGroupMention),
    replyTo: Schema.NullOr(LanGroupMessageId),
    /** Files uploaded with `attachment.upload` (purpose `message`) by the sender. */
    attachmentIds: Schema.optional(LanGroupAttachmentIds),
    mentionSpans: Schema.optional(Schema.Array(LanGroupMentionSpan)),
    workPlan: Schema.optional(LanGroupWorkPlan),
  }),
  Schema.Struct({ type: Schema.Literal("read.mark"), seq: NonNegativeInt }),
  // Owner
  Schema.Struct({ type: Schema.Literal("draft.confirm"), draftId: LanGroupDraftId }),
  Schema.Struct({ type: Schema.Literal("draft.discard"), draftId: LanGroupDraftId }),
  Schema.Struct({
    type: Schema.Literal("group.update"),
    name: Schema.optional(LanGroupName),
    /** A project on the host. Only the owner's own client can name one. */
    groupAiProjectId: Schema.optional(Schema.NullOr(ProjectId)),
    directCommanders: Schema.optional(Schema.Array(LanGroupMemberId)),
    /** Only the owner's own client: a model on the host. */
    groupAiModel: Schema.optional(Schema.NullOr(ModelSelection)),
    groupAiTrustedDispatchers: Schema.optional(Schema.Array(LanGroupMemberId)),
    groupAiRequesterMayApprove: Schema.optional(Schema.Boolean),
  }),
  // Any member
  Schema.Struct({
    type: Schema.Literal("task.create"),
    title: TrimmedNonEmptyString,
    details: Schema.String,
    acceptanceCriteria: Schema.Array(Schema.String),
    assignee: LanGroupAssignee,
    /** e.g. "做完后交给…": the new task waits on these. */
    waitsOn: Schema.Array(LanGroupTaskId),
    attachmentIds: Schema.optional(LanGroupAttachmentIds),
  }),
  /** The assignee of a person's work task hands it to their own AI. Older clients send it. */
  Schema.Struct({
    type: Schema.Literal("task.assignToMyAi"),
    taskId: LanGroupTaskId,
    aiModel: Schema.NullOr(ModelSelection),
  }),
  /**
   * The assignee of a person's work task hands it to an AI: their own, the group AI or another
   * member's. A model can only be picked for their own AI.
   */
  Schema.Struct({
    type: Schema.Literal("task.handToAi"),
    taskId: LanGroupTaskId,
    ai: LanGroupAiRef,
    aiModel: Schema.NullOr(ModelSelection),
  }),
  /**
   * An AI task's current round that failed or was declined, offered again: its AI's owner, its
   * requester or the group owner.
   */
  Schema.Struct({
    type: Schema.Literal("task.retry"),
    taskId: LanGroupTaskId,
    expectedRound: NonNegativeInt,
  }),
  /** A failed or declined task nothing waits on, off the board: its requester or the group owner. */
  Schema.Struct({ type: Schema.Literal("task.remove"), taskId: LanGroupTaskId }),
  /**
   * Its requester or the group owner changes a task that has not started or that failed; who it
   * is for only before it starts.
   */
  Schema.Struct({
    type: Schema.Literal("task.update"),
    taskId: LanGroupTaskId,
    ...LanGroupTaskEdit.fields,
  }),
  /** Its requester or the group owner takes such a task off the board, when nothing waits on it. */
  Schema.Struct({ type: Schema.Literal("task.delete"), taskId: LanGroupTaskId }),
  /** A decider agrees to an AI's proposed task change, which is then made as them, or not. */
  Schema.Struct({
    type: Schema.Literal("task-change.answer"),
    proposalId: LanGroupTaskChangeId,
    decision: Schema.Literals(["approve", "decline"]),
    reason: Schema.optional(
      Schema.NullOr(TrimmedString.check(Schema.isMaxLength(LAN_GROUP_RETURN_REASON_MAX_LENGTH))),
    ),
  }),
  /** A member settling an AI's request in the group; the host passes it to the AI's machine. */
  Schema.Struct({
    type: Schema.Literal("job-request.answer"),
    jobId: LanGroupJobId,
    requestId: TrimmedNonEmptyString,
    decision: Schema.Literals(["approve", "decline", "answer"]),
    reason: Schema.NullOr(
      TrimmedString.check(Schema.isMaxLength(LAN_GROUP_RETURN_REASON_MAX_LENGTH)),
    ),
    answers: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  }),
  Schema.Struct({ type: Schema.Literal("invite.renew") }),
  Schema.Struct({ type: Schema.Literal("member.remove"), memberId: LanGroupMemberId }),
  // The assignee of a person's work task, or the reviewer of a review task
  Schema.Struct({ type: Schema.Literal("task.complete"), taskId: LanGroupTaskId }),
  Schema.Struct({ type: Schema.Literal("review.pass"), taskId: LanGroupTaskId }),
  Schema.Struct({
    type: Schema.Literal("review.return"),
    taskId: LanGroupTaskId,
    reason: TrimmedNonEmptyString.check(Schema.isMaxLength(LAN_GROUP_RETURN_REASON_MAX_LENGTH)),
  }),
  // A member's T3 server, about the AI it runs
  Schema.Struct({
    type: Schema.Literal("ai.presence"),
    offered: Schema.Boolean,
    status: LanGroupAiStatus,
  }),
  Schema.Struct({
    type: Schema.Literal("job.decide"),
    jobId: LanGroupJobId,
    decision: LanGroupJobDecision,
  }),
  Schema.Struct({ type: Schema.Literal("job.report"), report: LanGroupJobReport }),
  /** The machine mirrors (or updates) a request its AI waits on into the group. */
  Schema.Struct({ type: Schema.Literal("job-request.upsert"), request: LanGroupJobRequest }),
  /**
   * The AI working on `parentJobId` hands out a task (the `lan_group_delegate` tool). The host
   * checks the job is that machine's, current and running, and the chain's limits.
   */
  Schema.Struct({
    type: Schema.Literal("job.delegate"),
    parentJobId: LanGroupJobId,
    /** Stable per tool call, so a retried call creates one task. */
    callId: TrimmedNonEmptyString,
    assignee: LanGroupAssignee,
    title: TrimmedNonEmptyString,
    details: Schema.String,
    acceptanceCriteria: Schema.Array(Schema.String),
    /** true: wait until the parent task is done. false: start now, alongside it. */
    afterParent: Schema.Boolean,
    /** Attachments of the parent task to pass on. */
    attachmentIds: Schema.optional(LanGroupAttachmentIds),
  }),
  /**
   * The AI working on `parentJobId` proposes to change or delete a task (the
   * `lan_group_propose_task_change` tool); a person settles it with `task-change.answer`.
   */
  Schema.Struct({
    type: Schema.Literal("task-change.propose"),
    parentJobId: LanGroupJobId,
    /** Stable per tool call, so a retried call files one proposal. */
    callId: TrimmedNonEmptyString,
    taskId: LanGroupTaskId,
    change: LanGroupTaskChange,
    reason: TrimmedString.check(Schema.isMaxLength(LAN_GROUP_RETURN_REASON_MAX_LENGTH)),
  }),
  Schema.Struct({
    type: Schema.Literal("attachment.upload"),
    name: TrimmedNonEmptyString,
    mimeType: TrimmedNonEmptyString,
    /** Base64 of at most LAN_GROUP_ATTACHMENT_MAX_BYTES bytes. */
    base64: Schema.String,
    /**
     * message: any member, for a message they send next; kept 24 h until sent.
     * screenshot (default): an AI's screenshot, only from a member whose AI has a job running.
     */
    purpose: Schema.optional(Schema.Literals(["message", "screenshot"])),
  }),
]);
export type LanGroupCommand = typeof LanGroupCommand.Type;
export type LanGroupCommandType = LanGroupCommand["type"];

export const LanGroupCommandEnvelope = Schema.Struct({
  requestId: LanGroupRequestId,
  command: LanGroupCommand,
});
export type LanGroupCommandEnvelope = typeof LanGroupCommandEnvelope.Type;

export const LanGroupCommandResult = Schema.Struct({
  /** invite.renew */
  inviteUrl: Schema.optional(Schema.String),
  /** attachment.upload */
  attachmentId: Schema.optional(LanGroupAttachmentId),
  /** message.send */
  messageId: Schema.optional(LanGroupMessageId),
  /** task.create, job.delegate, and message.send with a work plan: the tasks created. */
  taskIds: Schema.optional(Schema.Array(LanGroupTaskId)),
  /** task-change.propose */
  proposalId: Schema.optional(LanGroupTaskChangeId),
});
export type LanGroupCommandResult = typeof LanGroupCommandResult.Type;

export const LanGroupJoinRequest = Schema.Struct({
  /** The code in the invite link's fragment. */
  inviteCode: TrimmedNonEmptyString,
  name: LanGroupMemberName,
  client: LanGroupMemberClient,
  /** desktop: whether this member's T3 Code offers its AI to the group. */
  offersAi: Schema.Boolean,
});
export type LanGroupJoinRequest = typeof LanGroupJoinRequest.Type;

export const LanGroupJoinResult = Schema.Struct({
  groupId: LanGroupId,
  memberId: LanGroupMemberId,
  /** desktop: the bearer credential for later requests. browser: empty; a cookie carries it. */
  credential: Schema.String,
  snapshot: LanGroupSnapshot,
});
export type LanGroupJoinResult = typeof LanGroupJoinResult.Type;

/** What an invite link carries in its fragment, so it never reaches a server log. */
export interface LanGroupInviteParts {
  readonly hostUrl: string;
  readonly code: string;
  /** SHA-256 of the host certificate's public key (SPKI DER), hex; a desktop member pins it. */
  readonly certFingerprint: string;
}

export function formatLanGroupInviteUrl(parts: LanGroupInviteParts): string {
  const fragment = new URLSearchParams({ code: parts.code, fp: parts.certFingerprint });
  return `${parts.hostUrl.replace(/\/+$/, "")}${LAN_GROUP_BROWSER_JOIN_PATH}#${fragment.toString()}`;
}

export function parseLanGroupInviteUrl(url: string): LanGroupInviteParts | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.pathname !== LAN_GROUP_BROWSER_JOIN_PATH) return null;
  const fragment = new URLSearchParams(parsed.hash.replace(/^#/, ""));
  const code = fragment.get("code")?.trim() ?? "";
  const certFingerprint = fragment.get("fp")?.trim().toLowerCase() ?? "";
  if (code === "" || !/^[0-9a-f]{64}$/.test(certFingerprint)) return null;
  return { hostUrl: parsed.origin, code, certFingerprint };
}

export const LanGroupConnectionState = Schema.Literals(["connected", "reconnecting", "offline"]);
export type LanGroupConnectionState = typeof LanGroupConnectionState.Type;

export const LanGroupSummary = Schema.Struct({
  groupId: LanGroupId,
  name: LanGroupName,
  role: LanGroupMemberRole,
  connection: LanGroupConnectionState,
  unread: NonNegativeInt,
  /** Unread messages that mention me. */
  mentions: NonNegativeInt,
});
export type LanGroupSummary = typeof LanGroupSummary.Type;

export const LanGroupListInput = Schema.Struct({});
export type LanGroupListInput = typeof LanGroupListInput.Type;
export const LanGroupListResult = Schema.Struct({
  groups: Schema.Array(LanGroupSummary),
  /** Job requests on this machine waiting for my yes or no. */
  pendingAiRequests: NonNegativeInt,
});
export type LanGroupListResult = typeof LanGroupListResult.Type;

export const LanGroupCreateInput = Schema.Struct({
  name: LanGroupName,
  ownerName: LanGroupMemberName,
});
export type LanGroupCreateInput = typeof LanGroupCreateInput.Type;
export const LanGroupJoinInput = Schema.Struct({
  inviteUrl: TrimmedNonEmptyString,
  name: LanGroupMemberName,
});
export type LanGroupJoinInput = typeof LanGroupJoinInput.Type;
export const LanGroupRef = Schema.Struct({ groupId: LanGroupId });
export type LanGroupRef = typeof LanGroupRef.Type;
export const LanGroupEmptyResult = Schema.Struct({});
export type LanGroupEmptyResult = typeof LanGroupEmptyResult.Type;

export const LanGroupStreamItem = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), snapshot: LanGroupSnapshot }),
  Schema.Struct({ type: Schema.Literal("event"), envelope: LanGroupEventEnvelope }),
  Schema.Struct({ type: Schema.Literal("connection"), state: LanGroupConnectionState }),
]);
export type LanGroupStreamItem = typeof LanGroupStreamItem.Type;

export const LanGroupClientCommandInput = Schema.Struct({
  groupId: LanGroupId,
  requestId: LanGroupRequestId,
  command: LanGroupCommand,
});
export type LanGroupClientCommandInput = typeof LanGroupClientCommandInput.Type;

export const LanGroupAutoAcceptEntry = Schema.Struct({
  groupId: LanGroupId,
  memberId: LanGroupMemberId,
  /** Shown in settings; refreshed from the group when it changes. */
  name: TrimmedString,
  groupName: TrimmedString,
});
export type LanGroupAutoAcceptEntry = typeof LanGroupAutoAcceptEntry.Type;

export const LanGroupPersonalAiGroupSettings = Schema.Struct({
  groupId: LanGroupId,
  projectId: Schema.NullOr(ProjectId),
  modelSelection: Schema.NullOr(ModelSelection),
  /** Whether the person who asked for a task may approve my AI's requests in the group. */
  requesterMayApprove: Schema.Boolean,
  /** Members whose AI may hand my AI tasks that start without asking me. */
  trustedDispatchers: Schema.Array(LanGroupMemberId),
});
export type LanGroupPersonalAiGroupSettings = typeof LanGroupPersonalAiGroupSettings.Type;

export const LanGroupPersonalAiSettings = Schema.Struct({
  /** Offer my AI to the groups I joined. */
  enabled: Schema.Boolean,
  /** The project my AI works in; jobs wait until one is set. */
  projectId: Schema.NullOr(ProjectId),
  /** Requests from these members start without asking me. */
  autoAcceptFrom: Schema.Array(LanGroupAutoAcceptEntry),
  /** My AI's model and its options (reasoning effort); null: the project's default for new threads. */
  modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  /** What differs in one group; each null field falls back to the values above. */
  groups: Schema.optional(Schema.Array(LanGroupPersonalAiGroupSettings)),
});
export type LanGroupPersonalAiSettings = typeof LanGroupPersonalAiSettings.Type;

export const LanGroupAiRequestStatus = Schema.Literals([
  "pending",
  "declined",
  "running",
  "awaiting-review",
  "done",
  "failed",
  "withdrawn",
]);
export type LanGroupAiRequestStatus = typeof LanGroupAiRequestStatus.Type;

/** A job this machine received, for the group AI (on the host) or my AI. */
export const LanGroupAiRequest = Schema.Struct({
  job: LanGroupJob,
  status: LanGroupAiRequestStatus,
  threadId: Schema.NullOr(ThreadId),
  decidedAt: Schema.NullOr(IsoDateTime),
});
export type LanGroupAiRequest = typeof LanGroupAiRequest.Type;

export const LanGroupPersonalAiState = Schema.Struct({
  settings: LanGroupPersonalAiSettings,
  /** Newest first. */
  requests: Schema.Array(LanGroupAiRequest),
  /** People in the groups I joined, to pick from for `autoAcceptFrom`. */
  knownMembers: Schema.Array(LanGroupAutoAcceptEntry),
});
export type LanGroupPersonalAiState = typeof LanGroupPersonalAiState.Type;

export const LanGroupPersonalAiDecideInput = Schema.Struct({
  jobId: LanGroupJobId,
  decision: LanGroupJobDecision,
});
export type LanGroupPersonalAiDecideInput = typeof LanGroupPersonalAiDecideInput.Type;

/**
 * The AI's owner settling a request of their own AI's job on their own machine, which answers the
 * thread without asking the host: only the requester's answers come through the group.
 */
export const LanGroupPersonalAiAnswerInput = Schema.Struct({
  jobId: LanGroupJobId,
  requestId: TrimmedNonEmptyString,
  decision: Schema.Literals(["approve", "decline", "answer"]),
  reason: Schema.NullOr(
    TrimmedString.check(Schema.isMaxLength(LAN_GROUP_RETURN_REASON_MAX_LENGTH)),
  ),
  answers: Schema.Record(Schema.String, Schema.Array(Schema.String)),
});
export type LanGroupPersonalAiAnswerInput = typeof LanGroupPersonalAiAnswerInput.Type;

export class LanGroupError extends Schema.TaggedError<LanGroupError>()("LanGroupError", {
  message: Schema.String,
  /** not-found, forbidden, unreachable, invalid, conflict */
  code: Schema.optional(Schema.String),
}) {}
