import * as Schema from "effect/Schema";

import {
  CommandId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

const makeCouncilId = <Brand extends string>(brand: Parameters<typeof Schema.brand<Brand>>[0]) =>
  TrimmedNonEmptyString.pipe(Schema.brand<Brand>(brand));

export const CouncilSessionId = makeCouncilId("CouncilSessionId");
export type CouncilSessionId = typeof CouncilSessionId.Type;

export const CouncilParticipantId = makeCouncilId("CouncilParticipantId");
export type CouncilParticipantId = typeof CouncilParticipantId.Type;

export const CouncilMessageId = makeCouncilId("CouncilMessageId");
export type CouncilMessageId = typeof CouncilMessageId.Type;

export const CouncilFindingId = makeCouncilId("CouncilFindingId");
export type CouncilFindingId = typeof CouncilFindingId.Type;

export const CouncilEventId = makeCouncilId("CouncilEventId");
export type CouncilEventId = typeof CouncilEventId.Type;

export const CouncilMode = Schema.Literals(["ask", "backforth", "handoff", "loop"]);
export type CouncilMode = typeof CouncilMode.Type;

export const CouncilSessionStatus = Schema.Literals([
  "created",
  "running",
  "waiting_approval",
  "completed",
  "failed",
  "cancelled",
]);
export type CouncilSessionStatus = typeof CouncilSessionStatus.Type;

export const COUNCIL_SESSION_TRANSITIONS: Readonly<
  Record<CouncilSessionStatus, ReadonlyArray<CouncilSessionStatus>>
> = {
  created: ["running", "failed", "cancelled"],
  running: ["waiting_approval", "completed", "failed", "cancelled"],
  waiting_approval: ["running", "completed", "failed", "cancelled"],
  completed: [],
  failed: [],
  cancelled: [],
};

export function canTransitionCouncilSession(
  from: CouncilSessionStatus,
  to: CouncilSessionStatus,
): boolean {
  return COUNCIL_SESSION_TRANSITIONS[from].includes(to);
}

export function isCouncilSessionTerminal(status: CouncilSessionStatus): boolean {
  return COUNCIL_SESSION_TRANSITIONS[status].length === 0;
}

export const CouncilParticipantRole = Schema.Literals(["host", "reviewer", "builder", "inspector"]);
export type CouncilParticipantRole = typeof CouncilParticipantRole.Type;

export const CouncilParticipantStatus = Schema.Literals([
  "pending",
  "ready",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export type CouncilParticipantStatus = typeof CouncilParticipantStatus.Type;

export const CouncilFindingSeverity = Schema.Literals(["high", "medium", "low"]);
export type CouncilFindingSeverity = typeof CouncilFindingSeverity.Type;

export const CouncilFindingDisposition = Schema.Literals([
  "pending",
  "accepted",
  "rejected",
  "deferred",
]);
export type CouncilFindingDisposition = typeof CouncilFindingDisposition.Type;

export const CouncilEventType = Schema.Literals([
  "session.created",
  "session.status_changed",
  "participant.created",
  "participant.status_changed",
  "message.created",
  "finding.created",
  "finding.disposition_changed",
]);
export type CouncilEventType = typeof CouncilEventType.Type;

export const CouncilMessageMetadata = Schema.Record(Schema.String, Schema.Json);
export type CouncilMessageMetadata = typeof CouncilMessageMetadata.Type;

export const CouncilSession = Schema.Struct({
  sessionId: CouncilSessionId,
  projectId: ProjectId,
  hostThreadId: ThreadId,
  mode: CouncilMode,
  status: CouncilSessionStatus,
  title: TrimmedNonEmptyString,
  revision: PositiveInt,
  failureReason: Schema.NullOr(Schema.String),
  idempotencyKey: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type CouncilSession = typeof CouncilSession.Type;

export const CouncilParticipant = Schema.Struct({
  participantId: CouncilParticipantId,
  sessionId: CouncilSessionId,
  role: CouncilParticipantRole,
  providerInstanceId: Schema.NullOr(ProviderInstanceId),
  modelId: Schema.NullOr(TrimmedNonEmptyString),
  threadId: Schema.NullOr(ThreadId),
  status: CouncilParticipantStatus,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type CouncilParticipant = typeof CouncilParticipant.Type;

export const CouncilMessage = Schema.Struct({
  messageId: CouncilMessageId,
  sessionId: CouncilSessionId,
  participantId: CouncilParticipantId,
  round: NonNegativeInt,
  content: Schema.String,
  metadata: Schema.NullOr(CouncilMessageMetadata),
  createdAt: IsoDateTime,
});
export type CouncilMessage = typeof CouncilMessage.Type;

export const CouncilFinding = Schema.Struct({
  findingId: CouncilFindingId,
  sessionId: CouncilSessionId,
  participantId: Schema.NullOr(CouncilParticipantId),
  severity: CouncilFindingSeverity,
  path: Schema.NullOr(TrimmedNonEmptyString),
  evidence: Schema.String,
  proposedFix: Schema.String,
  disposition: CouncilFindingDisposition,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type CouncilFinding = typeof CouncilFinding.Type;

export const CouncilEvent = Schema.Struct({
  eventId: CouncilEventId,
  sessionId: CouncilSessionId,
  sequence: PositiveInt,
  type: CouncilEventType,
  payload: Schema.Json,
  occurredAt: IsoDateTime,
});
export type CouncilEvent = typeof CouncilEvent.Type;

export const CouncilSessionSnapshot = Schema.Struct({
  session: CouncilSession,
  participants: Schema.Array(CouncilParticipant),
  messages: Schema.Array(CouncilMessage),
  findings: Schema.Array(CouncilFinding),
  latestEventSequence: NonNegativeInt,
});
export type CouncilSessionSnapshot = typeof CouncilSessionSnapshot.Type;

export const CouncilInitialHostInput = Schema.Struct({
  participantId: Schema.optional(CouncilParticipantId),
  providerInstanceId: Schema.optional(Schema.NullOr(ProviderInstanceId)),
  modelId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  threadId: Schema.optional(Schema.NullOr(ThreadId)),
  status: Schema.optional(CouncilParticipantStatus),
});
export type CouncilInitialHostInput = typeof CouncilInitialHostInput.Type;

export const CouncilCreateSessionInput = Schema.Struct({
  sessionId: Schema.optional(CouncilSessionId),
  projectId: ProjectId,
  hostThreadId: ThreadId,
  mode: CouncilMode,
  title: TrimmedNonEmptyString,
  idempotencyKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  initialHost: Schema.optional(CouncilInitialHostInput),
  eventId: Schema.optional(CouncilEventId),
  hostEventId: Schema.optional(CouncilEventId),
});
export type CouncilCreateSessionInput = typeof CouncilCreateSessionInput.Type;

export const CouncilListSessionsOptions = Schema.Struct({
  status: Schema.optional(CouncilSessionStatus),
  hostThreadId: Schema.optional(ThreadId),
  limit: Schema.optional(PositiveInt),
});
export type CouncilListSessionsOptions = typeof CouncilListSessionsOptions.Type;

export const CouncilTransitionSessionInput = Schema.Struct({
  sessionId: CouncilSessionId,
  toStatus: CouncilSessionStatus,
  expectedRevision: Schema.optional(PositiveInt),
  failureReason: Schema.optional(Schema.NullOr(Schema.String)),
  eventId: Schema.optional(CouncilEventId),
});
export type CouncilTransitionSessionInput = typeof CouncilTransitionSessionInput.Type;

export const CouncilAddParticipantInput = Schema.Struct({
  participantId: Schema.optional(CouncilParticipantId),
  sessionId: CouncilSessionId,
  role: CouncilParticipantRole,
  providerInstanceId: Schema.optional(Schema.NullOr(ProviderInstanceId)),
  modelId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  threadId: Schema.optional(Schema.NullOr(ThreadId)),
  status: Schema.optional(CouncilParticipantStatus),
  eventId: Schema.optional(CouncilEventId),
});
export type CouncilAddParticipantInput = typeof CouncilAddParticipantInput.Type;

export const CouncilUpdateParticipantStatusInput = Schema.Struct({
  participantId: CouncilParticipantId,
  sessionId: Schema.optional(CouncilSessionId),
  status: CouncilParticipantStatus,
  eventId: Schema.optional(CouncilEventId),
});
export type CouncilUpdateParticipantStatusInput = typeof CouncilUpdateParticipantStatusInput.Type;

export const CouncilAppendMessageInput = Schema.Struct({
  messageId: Schema.optional(CouncilMessageId),
  sessionId: CouncilSessionId,
  participantId: CouncilParticipantId,
  round: NonNegativeInt,
  content: Schema.String,
  metadata: Schema.optional(Schema.NullOr(CouncilMessageMetadata)),
  eventId: Schema.optional(CouncilEventId),
});
export type CouncilAppendMessageInput = typeof CouncilAppendMessageInput.Type;

export const CouncilListMessagesOptions = Schema.Struct({
  round: Schema.optional(NonNegativeInt),
  participantId: Schema.optional(CouncilParticipantId),
  limit: Schema.optional(PositiveInt),
});
export type CouncilListMessagesOptions = typeof CouncilListMessagesOptions.Type;

export const CouncilAddFindingInput = Schema.Struct({
  findingId: Schema.optional(CouncilFindingId),
  sessionId: CouncilSessionId,
  participantId: Schema.optional(Schema.NullOr(CouncilParticipantId)),
  severity: CouncilFindingSeverity,
  path: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  evidence: Schema.String,
  proposedFix: Schema.String,
  eventId: Schema.optional(CouncilEventId),
});
export type CouncilAddFindingInput = typeof CouncilAddFindingInput.Type;

export const CouncilListFindingsOptions = Schema.Struct({
  severity: Schema.optional(CouncilFindingSeverity),
  disposition: Schema.optional(CouncilFindingDisposition),
  limit: Schema.optional(PositiveInt),
});
export type CouncilListFindingsOptions = typeof CouncilListFindingsOptions.Type;

export const CouncilUpdateFindingDispositionInput = Schema.Struct({
  findingId: CouncilFindingId,
  sessionId: Schema.optional(CouncilSessionId),
  disposition: CouncilFindingDisposition,
  eventId: Schema.optional(CouncilEventId),
});
export type CouncilUpdateFindingDispositionInput = typeof CouncilUpdateFindingDispositionInput.Type;

export class CouncilRequestError extends Schema.TaggedError<CouncilRequestError>()(
  "CouncilRequestError",
  { message: Schema.String },
) {}

export const CouncilAskInput = Schema.Struct({
  sessionId: Schema.optional(CouncilSessionId),
  projectId: ProjectId,
  hostThreadId: ThreadId,
  title: TrimmedNonEmptyString,
  question: TrimmedNonEmptyString,
  reviewerModelSelection: ModelSelection,
  hostParticipantId: Schema.optional(CouncilParticipantId),
  reviewerParticipantId: Schema.optional(CouncilParticipantId),
  reviewerThreadId: Schema.optional(ThreadId),
  hostAnswer: Schema.optional(Schema.NullOr(Schema.String)),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  idempotencyKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  commandId: Schema.optional(CommandId),
  timeoutMs: Schema.optional(PositiveInt),
});
export type CouncilAskInput = typeof CouncilAskInput.Type;

export const CouncilAskResult = Schema.Struct({
  session: CouncilSession,
  reviewer: CouncilParticipant,
  reply: Schema.String,
  snapshot: CouncilSessionSnapshot,
});
export type CouncilAskResult = typeof CouncilAskResult.Type;

export const CouncilBackforthParticipantInput = Schema.Struct({
  participantId: Schema.optional(CouncilParticipantId),
  modelSelection: ModelSelection,
  threadId: Schema.optional(ThreadId),
});
export type CouncilBackforthParticipantInput = typeof CouncilBackforthParticipantInput.Type;

export const CouncilBackforthInput = Schema.Struct({
  sessionId: Schema.optional(CouncilSessionId),
  projectId: ProjectId,
  hostThreadId: ThreadId,
  title: TrimmedNonEmptyString,
  question: TrimmedNonEmptyString,
  participants: Schema.Array(CouncilBackforthParticipantInput).check(Schema.isMinLength(2)),
  maxRounds: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  idempotencyKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  timeoutMs: Schema.optional(PositiveInt),
});
export type CouncilBackforthInput = typeof CouncilBackforthInput.Type;

export const CouncilBackforthResult = Schema.Struct({
  session: CouncilSession,
  participants: Schema.Array(CouncilParticipant),
  roundsCompleted: NonNegativeInt,
  snapshot: CouncilSessionSnapshot,
});
export type CouncilBackforthResult = typeof CouncilBackforthResult.Type;

export const CouncilHandoffDiffSummary = Schema.Struct({
  baseRef: TrimmedNonEmptyString,
  statusShort: Schema.String,
  diffStat: Schema.String,
  diffPreview: Schema.String,
  truncated: Schema.Boolean,
  changedFileCount: NonNegativeInt,
});
export type CouncilHandoffDiffSummary = typeof CouncilHandoffDiffSummary.Type;

export const CouncilHandoffInput = Schema.Struct({
  sessionId: Schema.optional(CouncilSessionId),
  projectId: ProjectId,
  hostThreadId: ThreadId,
  title: TrimmedNonEmptyString,
  task: TrimmedNonEmptyString,
  baseRef: TrimmedNonEmptyString,
  branch: Schema.optional(TrimmedNonEmptyString),
  startFromOrigin: Schema.optional(Schema.Boolean),
  builderModelSelection: ModelSelection,
  hostModelSelection: Schema.optional(ModelSelection),
  hostParticipantId: Schema.optional(CouncilParticipantId),
  builderParticipantId: Schema.optional(CouncilParticipantId),
  builderThreadId: Schema.optional(ThreadId),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  idempotencyKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  commandId: Schema.optional(CommandId),
  timeoutMs: Schema.optional(PositiveInt),
});
export type CouncilHandoffInput = typeof CouncilHandoffInput.Type;

export const CouncilHandoffResult = Schema.Struct({
  session: CouncilSession,
  builder: CouncilParticipant,
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  baseRef: TrimmedNonEmptyString,
  builderReply: Schema.String,
  reviewSummary: Schema.String,
  diffSummary: Schema.NullOr(CouncilHandoffDiffSummary),
  snapshot: CouncilSessionSnapshot,
});
export type CouncilHandoffResult = typeof CouncilHandoffResult.Type;

export const CouncilHandoffDecision = Schema.Literals(["approve", "reject"]);
export type CouncilHandoffDecision = typeof CouncilHandoffDecision.Type;

export const CouncilResolveHandoffInput = Schema.Struct({
  sessionId: CouncilSessionId,
  decision: CouncilHandoffDecision,
  note: Schema.optional(Schema.NullOr(Schema.String)),
  expectedRevision: Schema.optional(PositiveInt),
  eventId: Schema.optional(CouncilEventId),
});
export type CouncilResolveHandoffInput = typeof CouncilResolveHandoffInput.Type;

export const CouncilResolveHandoffResult = Schema.Struct({
  session: CouncilSession,
  decision: CouncilHandoffDecision,
  snapshot: CouncilSessionSnapshot,
});
export type CouncilResolveHandoffResult = typeof CouncilResolveHandoffResult.Type;

export const CouncilLoopStartInput = Schema.Struct({
  sessionId: Schema.optional(CouncilSessionId),
  projectId: ProjectId,
  hostThreadId: ThreadId,
  title: TrimmedNonEmptyString,
  task: TrimmedNonEmptyString,
  plannerModelSelection: ModelSelection,
  reviewerModelSelection: ModelSelection,
  hostParticipantId: Schema.optional(CouncilParticipantId),
  reviewerParticipantId: Schema.optional(CouncilParticipantId),
  plannerThreadId: Schema.optional(ThreadId),
  reviewerThreadId: Schema.optional(ThreadId),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  idempotencyKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  timeoutMs: Schema.optional(PositiveInt),
});
export type CouncilLoopStartInput = typeof CouncilLoopStartInput.Type;

export const CouncilLoopStartResult = Schema.Struct({
  session: CouncilSession,
  reviewer: CouncilParticipant,
  plan: Schema.String,
  planSha256: TrimmedNonEmptyString,
  planReview: Schema.String,
  snapshot: CouncilSessionSnapshot,
});
export type CouncilLoopStartResult = typeof CouncilLoopStartResult.Type;

export const CouncilLoopApprovePlanInput = Schema.Union([
  Schema.Struct({
    sessionId: CouncilSessionId,
    decision: Schema.Literal("approve"),
    planSha256: TrimmedNonEmptyString,
    baseRef: TrimmedNonEmptyString,
    branch: Schema.optional(TrimmedNonEmptyString),
    startFromOrigin: Schema.optional(Schema.Boolean),
    builderModelSelection: ModelSelection,
    inspectorModelSelection: ModelSelection,
    builderParticipantId: Schema.optional(CouncilParticipantId),
    inspectorParticipantId: Schema.optional(CouncilParticipantId),
    builderThreadId: Schema.optional(ThreadId),
    inspectorThreadId: Schema.optional(ThreadId),
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
    note: Schema.optional(Schema.NullOr(Schema.String)),
    expectedRevision: Schema.optional(PositiveInt),
    eventId: Schema.optional(CouncilEventId),
    timeoutMs: Schema.optional(PositiveInt),
  }),
  Schema.Struct({
    sessionId: CouncilSessionId,
    decision: Schema.Literal("reject"),
    planSha256: Schema.optional(TrimmedNonEmptyString),
    note: Schema.optional(Schema.NullOr(Schema.String)),
    expectedRevision: Schema.optional(PositiveInt),
    eventId: Schema.optional(CouncilEventId),
  }),
]);
export type CouncilLoopApprovePlanInput = typeof CouncilLoopApprovePlanInput.Type;

export const CouncilLoopApprovePlanResult = Schema.Union([
  Schema.Struct({
    session: CouncilSession,
    decision: Schema.Literal("approve"),
    planSha256: TrimmedNonEmptyString,
    builder: CouncilParticipant,
    inspector: CouncilParticipant,
    worktreePath: Schema.NullOr(TrimmedNonEmptyString),
    branch: Schema.NullOr(TrimmedNonEmptyString),
    baseRef: TrimmedNonEmptyString,
    builderReply: Schema.String,
    inspectionReply: Schema.String,
    inspectionSha256: TrimmedNonEmptyString,
    diffSummary: Schema.NullOr(CouncilHandoffDiffSummary),
    snapshot: CouncilSessionSnapshot,
  }),
  Schema.Struct({
    session: CouncilSession,
    decision: Schema.Literal("reject"),
    snapshot: CouncilSessionSnapshot,
  }),
]);
export type CouncilLoopApprovePlanResult = typeof CouncilLoopApprovePlanResult.Type;

export const CouncilLoopResolveInput = Schema.Union([
  Schema.Struct({
    sessionId: CouncilSessionId,
    decision: Schema.Literal("approve"),
    inspectionSha256: TrimmedNonEmptyString,
    note: Schema.optional(Schema.NullOr(Schema.String)),
    expectedRevision: Schema.optional(PositiveInt),
    eventId: Schema.optional(CouncilEventId),
  }),
  Schema.Struct({
    sessionId: CouncilSessionId,
    decision: Schema.Literal("reject"),
    inspectionSha256: Schema.optional(TrimmedNonEmptyString),
    note: Schema.optional(Schema.NullOr(Schema.String)),
    expectedRevision: Schema.optional(PositiveInt),
    eventId: Schema.optional(CouncilEventId),
  }),
]);
export type CouncilLoopResolveInput = typeof CouncilLoopResolveInput.Type;

export const CouncilLoopResolveResult = Schema.Struct({
  session: CouncilSession,
  decision: CouncilHandoffDecision,
  inspectionSha256: Schema.NullOr(TrimmedNonEmptyString),
  snapshot: CouncilSessionSnapshot,
});
export type CouncilLoopResolveResult = typeof CouncilLoopResolveResult.Type;

export const CouncilGetSessionInput = Schema.Struct({
  sessionId: CouncilSessionId,
});
export type CouncilGetSessionInput = typeof CouncilGetSessionInput.Type;

export const CouncilListSessionsInput = Schema.Struct({
  projectId: ProjectId,
  options: Schema.optional(CouncilListSessionsOptions),
});
export type CouncilListSessionsInput = typeof CouncilListSessionsInput.Type;

export const CouncilListEventsInput = Schema.Struct({
  sessionId: CouncilSessionId,
  afterSequence: Schema.optional(NonNegativeInt),
});
export type CouncilListEventsInput = typeof CouncilListEventsInput.Type;

export const CouncilSubscribeInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  sessionId: Schema.optional(CouncilSessionId),
});
export type CouncilSubscribeInput = typeof CouncilSubscribeInput.Type;

export const CouncilChangeNotice = Schema.Struct({
  projectId: ProjectId,
  sessionId: CouncilSessionId,
  sequence: PositiveInt,
});
export type CouncilChangeNotice = typeof CouncilChangeNotice.Type;
