import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { EnvironmentId, MessageId, NonNegativeInt, ThreadId } from "./baseSchemas.ts";

export const DISPATCH_PAIR_THREAD_ID_PREFIX = "thread:dp-pair:";

export function isDispatchPairSeatThreadId(threadId: string): boolean {
  return threadId.startsWith(DISPATCH_PAIR_THREAD_ID_PREFIX);
}

export const DispatchPairRole = Schema.Literals(["driver", "supervisor"]);
export type DispatchPairRole = typeof DispatchPairRole.Type;

export const DispatchPairLifecycle = Schema.Literals([
  "proposed",
  "starting",
  "running",
  "paused",
  "reconciling",
  "degraded",
  "stopping",
  "stopped",
  "settled",
  "declined",
]);
export type DispatchPairLifecycle = typeof DispatchPairLifecycle.Type;

export const DispatchPairSeatStatus = Schema.Literals([
  "launching",
  "active",
  "paused",
  "stuck",
  "late",
  "failed",
  "stopped",
  "settled",
]);
export type DispatchPairSeatStatus = typeof DispatchPairSeatStatus.Type;

export const DispatchPairAttentionKind = Schema.Literals([
  "gate-failing",
  "missed-checkin",
  "near-ceiling",
  "at-ceiling",
  "server-restarted",
  "degraded",
  "needs-person",
  "other",
]);
export type DispatchPairAttentionKind = typeof DispatchPairAttentionKind.Type;

export const DispatchPairNoteFrom = Schema.Literals(["person", "supervisor", "driver", "dp"]);
export type DispatchPairNoteFrom = typeof DispatchPairNoteFrom.Type;

export const DispatchPairNoteKind = Schema.Literals(["deliver", "wake", "reset"]);
export type DispatchPairNoteKind = typeof DispatchPairNoteKind.Type;

export const DispatchPairNoteStage = Schema.Literals([
  "sending",
  "queued",
  "steering",
  "accepted",
  "failed",
  "void",
]);
export type DispatchPairNoteStage = typeof DispatchPairNoteStage.Type;

export const DispatchPairSeat = Schema.Struct({
  role: DispatchPairRole,
  threadId: Schema.NullOr(ThreadId),
  model: Schema.String,
  status: DispatchPairSeatStatus,
  since: Schema.NullOr(Schema.String),
  step: Schema.String,
  spendUsd: Schema.Number,
});
export type DispatchPairSeat = typeof DispatchPairSeat.Type;

export const DispatchPairAttention = Schema.Struct({
  kind: DispatchPairAttentionKind,
  part: Schema.String,
  detail: Schema.String,
  since: Schema.NullOr(Schema.String),
  waitingOnPerson: Schema.Boolean,
});
export type DispatchPairAttention = typeof DispatchPairAttention.Type;

export const DispatchPairDecision = Schema.Struct({
  id: Schema.String,
  question: Schema.String,
  options: Schema.Array(Schema.Struct({ key: Schema.String, label: Schema.String })),
  needsPerson: Schema.Boolean,
  recommended: Schema.String,
  raisedAt: Schema.NullOr(Schema.String),
});
export type DispatchPairDecision = typeof DispatchPairDecision.Type;

export const DispatchPairNote = Schema.Struct({
  intentId: Schema.String,
  to: DispatchPairRole,
  threadId: ThreadId,
  messageId: MessageId,
  from: DispatchPairNoteFrom,
  kind: DispatchPairNoteKind,
  body: Schema.String,
  stage: DispatchPairNoteStage,
  at: Schema.String,
});
export type DispatchPairNote = typeof DispatchPairNote.Type;

export const DispatchPair = Schema.Struct({
  initiative: Schema.String,
  title: Schema.String,
  environmentId: Schema.NullOr(EnvironmentId),
  parentThreadId: Schema.NullOr(ThreadId),
  dir: Schema.String,
  generation: NonNegativeInt,
  lifecycle: DispatchPairLifecycle,
  stateReason: Schema.String,
  startedAt: Schema.NullOr(Schema.String),
  closedAt: Schema.NullOr(Schema.String),
  start: Schema.Struct({
    ceilingUsd: Schema.Number,
    driverModel: Schema.String,
    supervisorModel: Schema.String,
    permissionMode: Schema.String,
    dir: Schema.String,
    statusPath: Schema.String,
    donePath: Schema.String,
    handoffPath: Schema.String,
  }),
  progress: Schema.Struct({
    wave: NonNegativeInt,
    wavesTotal: NonNegativeInt,
    partsMerged: NonNegativeInt,
    partsTotal: NonNegativeInt,
    partsRunning: NonNegativeInt,
  }),
  spend: Schema.Struct({
    totalUsd: Schema.Number,
    ceilingUsd: Schema.Number,
    fraction: Schema.Number,
    nearCeiling: Schema.Boolean,
    atCeiling: Schema.Boolean,
    costState: Schema.Literals(["final", "estimated", "incomplete"]),
    wavesUsd: Schema.Number,
    bySeat: Schema.Struct({ driver: Schema.Number, supervisor: Schema.Number }),
  }),
  supervision: Schema.Struct({
    paused: Schema.Boolean,
    lastCheckinAt: Schema.NullOr(Schema.String),
    lastWakeAt: Schema.NullOr(Schema.String),
    nextDigestAt: Schema.NullOr(Schema.String),
    wakePending: Schema.Boolean,
  }),
  restart: Schema.Struct({
    seenAt: Schema.NullOr(Schema.String),
    reconciledAt: Schema.NullOr(Schema.String),
  }),
  seats: Schema.Array(DispatchPairSeat),
  attention: Schema.Array(DispatchPairAttention),
  decisions: Schema.Array(DispatchPairDecision),
  notes: Schema.Array(DispatchPairNote),
  pendingIntents: NonNegativeInt,
  notNow: Schema.Boolean,
  updatedAt: Schema.String,
});
export type DispatchPair = typeof DispatchPair.Type;

export const DispatchPairSnapshotStatus = Schema.Literals([
  "ready",
  "dp-missing",
  "dp-incompatible",
  "operator-unbound",
  "unreadable",
]);
export type DispatchPairSnapshotStatus = typeof DispatchPairSnapshotStatus.Type;

export const DispatchPairSnapshot = Schema.Struct({
  status: DispatchPairSnapshotStatus,
  detail: Schema.String,
  pairs: Schema.Array(DispatchPair),
});
export type DispatchPairSnapshot = typeof DispatchPairSnapshot.Type;

export const DispatchPairActionResult = Schema.Struct({
  ok: Schema.Literal(true),
  coalesced: Schema.Boolean,
});
export type DispatchPairActionResult = typeof DispatchPairActionResult.Type;

export const DispatchPairErrorReason = Schema.Literals([
  "dp-missing",
  "dp-incompatible",
  "operator-unbound",
  "not-found",
  "refused",
  "deferred",
  "degraded",
  "incomplete",
  "locked",
  "decision-not-open",
  "archive-too-large",
  "failed",
]);
export type DispatchPairErrorReason = typeof DispatchPairErrorReason.Type;

export class DispatchPairError extends Schema.TaggedError<DispatchPairError>()(
  "DispatchPairError",
  {
    reason: DispatchPairErrorReason,
    dpCode: Schema.String,
    dpReason: Schema.String,
    message: Schema.String,
  },
) {}

export const DispatchPairRpcError = Schema.Union([
  DispatchPairError,
  EnvironmentAuthorizationError,
]);
export type DispatchPairRpcError = typeof DispatchPairRpcError.Type;

export const DispatchPairSlugInput = Schema.Struct({ slug: Schema.String });
export type DispatchPairSlugInput = typeof DispatchPairSlugInput.Type;

export const DispatchPairDeclineInput = Schema.Struct({
  ...DispatchPairSlugInput.fields,
  reason: Schema.optionalKey(Schema.String),
});
export type DispatchPairDeclineInput = typeof DispatchPairDeclineInput.Type;

export const DispatchPairSetNotNowInput = Schema.Struct({
  ...DispatchPairSlugInput.fields,
  generation: NonNegativeInt,
  notNow: Schema.Boolean,
});
export type DispatchPairSetNotNowInput = typeof DispatchPairSetNotNowInput.Type;

export const DispatchPairStartInput = Schema.Struct({
  ...DispatchPairSlugInput.fields,
  parentThreadId: ThreadId,
  dir: Schema.String,
  ceilingUsd: Schema.Number,
  driverModel: Schema.String,
  supervisorModel: Schema.String,
  permissionMode: Schema.String,
  statusPath: Schema.optionalKey(Schema.String),
  donePath: Schema.optionalKey(Schema.String),
  handoffPath: Schema.optionalKey(Schema.String),
});
export type DispatchPairStartInput = typeof DispatchPairStartInput.Type;

export const DispatchPairSetSupervisionInput = Schema.Struct({
  ...DispatchPairSlugInput.fields,
  paused: Schema.Boolean,
});
export type DispatchPairSetSupervisionInput = typeof DispatchPairSetSupervisionInput.Type;

export const DispatchPairStopInput = Schema.Struct({
  ...DispatchPairSlugInput.fields,
  abandon: Schema.Boolean,
  reason: Schema.String,
});
export type DispatchPairStopInput = typeof DispatchPairStopInput.Type;

export const DispatchPairRaiseCeilingInput = Schema.Struct({
  ...DispatchPairSlugInput.fields,
  usd: Schema.Number,
});
export type DispatchPairRaiseCeilingInput = typeof DispatchPairRaiseCeilingInput.Type;

export const DispatchPairAnswerDecisionInput = Schema.Struct({
  ...DispatchPairSlugInput.fields,
  decisionId: Schema.String,
  optionKey: Schema.String,
});
export type DispatchPairAnswerDecisionInput = typeof DispatchPairAnswerDecisionInput.Type;

export const DispatchPairPackInput = Schema.Struct({
  ...DispatchPairSlugInput.fields,
  dir: Schema.String,
});
export type DispatchPairPackInput = typeof DispatchPairPackInput.Type;

export const DispatchPairUnpackResult = Schema.Struct({
  ...DispatchPairSlugInput.fields,
  packId: Schema.String,
});
export type DispatchPairUnpackResult = typeof DispatchPairUnpackResult.Type;

export const DispatchPairPackResult = Schema.Struct({
  ...DispatchPairUnpackResult.fields,
  archiveBase64: Schema.String,
  bytes: NonNegativeInt,
});
export type DispatchPairPackResult = typeof DispatchPairPackResult.Type;

export const DispatchPairUnpackInput = Schema.Struct({
  archiveBase64: Schema.String,
  dir: Schema.String,
});
export type DispatchPairUnpackInput = typeof DispatchPairUnpackInput.Type;

export const DispatchPairReleaseInput = Schema.Struct({
  ...DispatchPairPackInput.fields,
  packId: Schema.String,
});
export type DispatchPairReleaseInput = typeof DispatchPairReleaseInput.Type;

export const DispatchPairReleaseResult = Schema.Struct({
  ...DispatchPairSlugInput.fields,
  movedTo: Schema.String,
});
export type DispatchPairReleaseResult = typeof DispatchPairReleaseResult.Type;
