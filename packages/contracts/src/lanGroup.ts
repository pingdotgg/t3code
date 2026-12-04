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
export const LAN_GROUP_DEFAULT_PORT = 3774;
/** Every host route sits under this prefix on the group port. */
export const LAN_GROUP_HOST_PREFIX = "/lan-group/v1";
/** Browser pages, served by the group port from the web bundle. */
export const LAN_GROUP_BROWSER_JOIN_PATH = "/lan-group/join";
export const LAN_GROUP_BROWSER_APP_PATH = "/lan-group/app";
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
  }),
});
export type LanGroupInfo = typeof LanGroupInfo.Type;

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
]);
export type LanGroupMessageCard = typeof LanGroupMessageCard.Type;

export const LanGroupMessage = Schema.Struct({
  id: LanGroupMessageId,
  /** The host's event sequence when the message was first written; orders the chat. */
  seq: NonNegativeInt,
  author: LanGroupActor,
  text: Schema.String.check(Schema.isMaxLength(LAN_GROUP_MESSAGE_MAX_LENGTH)),
  mentions: Schema.Array(LanGroupMention),
  replyTo: Schema.NullOr(LanGroupMessageId),
  card: Schema.NullOr(LanGroupMessageCard),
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

export const LanGroupAttachment = Schema.Struct({
  id: LanGroupAttachmentId,
  name: TrimmedNonEmptyString,
  mimeType: TrimmedNonEmptyString,
  bytes: NonNegativeInt,
});
export type LanGroupAttachment = typeof LanGroupAttachment.Type;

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
  updatedAt: IsoDateTime,
});
export type LanGroupTaskProgress = typeof LanGroupTaskProgress.Type;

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
  offeredAt: IsoDateTime,
});
export type LanGroupJob = typeof LanGroupJob.Type;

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

export const LanGroupCommand = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("message.send"),
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(LAN_GROUP_MESSAGE_MAX_LENGTH)),
    mentions: Schema.Array(LanGroupMention),
    replyTo: Schema.NullOr(LanGroupMessageId),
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
  Schema.Struct({
    type: Schema.Literal("attachment.upload"),
    name: TrimmedNonEmptyString,
    mimeType: TrimmedNonEmptyString,
    /** Base64 of at most LAN_GROUP_ATTACHMENT_MAX_BYTES bytes. */
    base64: Schema.String,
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

export const LanGroupPersonalAiSettings = Schema.Struct({
  /** Offer my AI to the groups I joined. */
  enabled: Schema.Boolean,
  /** The project my AI works in; jobs wait until one is set. */
  projectId: Schema.NullOr(ProjectId),
  /** Requests from these members start without asking me. */
  autoAcceptFrom: Schema.Array(LanGroupAutoAcceptEntry),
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

export class LanGroupError extends Schema.TaggedError<LanGroupError>()("LanGroupError", {
  message: Schema.String,
  /** not-found, forbidden, unreachable, invalid, conflict */
  code: Schema.optional(Schema.String),
}) {}
