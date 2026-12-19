import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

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
