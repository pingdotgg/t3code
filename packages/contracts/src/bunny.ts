import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

/** Hard Depth-1 worker cap and default parallel worker ceiling for Bunny Mode. */
export const BUNNY_MAX_CONCURRENT_WORKERS = 20;
export const BUNNY_CONSTRAINTS_MAX_TOKENS = 500;
/** Conservative UTF-8 byte ceiling (≈ 4 bytes/token) that also fits Codex's 4 KB context cap. */
export const BUNNY_CONSTRAINTS_MAX_BYTES = BUNNY_CONSTRAINTS_MAX_TOKENS * 4;

const makeBunnyId = <Brand extends string>(brand: Parameters<typeof Schema.brand<Brand>>[0]) =>
  TrimmedNonEmptyString.pipe(Schema.brand<Brand>(brand));

export const BunnySpaceId = makeBunnyId("BunnySpaceId");
export type BunnySpaceId = typeof BunnySpaceId.Type;

export const BunnyWorkingStateId = makeBunnyId("BunnyWorkingStateId");
export type BunnyWorkingStateId = typeof BunnyWorkingStateId.Type;

export const BunnyTaskId = makeBunnyId("BunnyTaskId");
export type BunnyTaskId = typeof BunnyTaskId.Type;

export const BunnyInboxItemId = makeBunnyId("BunnyInboxItemId");
export type BunnyInboxItemId = typeof BunnyInboxItemId.Type;

export const BunnyClaimId = makeBunnyId("BunnyClaimId");
export type BunnyClaimId = typeof BunnyClaimId.Type;

export const BunnyDeliverableId = makeBunnyId("BunnyDeliverableId");
export type BunnyDeliverableId = typeof BunnyDeliverableId.Type;

export const BunnyModelRouting = Schema.Struct({
  /** Flagship coordinator model (~10% of tokens). */
  chiefModel: Schema.NullOr(ModelSelection),
  /** High-efficiency worker model (~90% of tokens). */
  workerModel: Schema.NullOr(ModelSelection),
  /** Refuse silent worker model escalation when enabled. */
  enforceAsymmetricRouting: Schema.Boolean,
  /** Maximum concurrently executing background workers (1..20). */
  maxConcurrentWorkers: PositiveInt.check(Schema.isLessThanOrEqualTo(BUNNY_MAX_CONCURRENT_WORKERS)),
});
export type BunnyModelRouting = typeof BunnyModelRouting.Type;

export const BunnySpace = Schema.Struct({
  id: BunnySpaceId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  goal: Schema.NullOr(Schema.String),
  projectIds: Schema.Array(ProjectId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime),
});
export type BunnySpace = typeof BunnySpace.Type;

export const BunnyWorkingStateKind = Schema.Literals(["constraint", "correction", "open_question"]);
export type BunnyWorkingStateKind = typeof BunnyWorkingStateKind.Type;

export const BunnyWorkingStateStatus = Schema.Literals(["active", "resolved", "superseded"]);
export type BunnyWorkingStateStatus = typeof BunnyWorkingStateStatus.Type;

export const BunnyWorkingStateEntry = Schema.Struct({
  id: BunnyWorkingStateId,
  kind: BunnyWorkingStateKind,
  /** `null` means global across all spaces and dispatched workers. */
  spaceId: Schema.NullOr(BunnySpaceId),
  content: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
  status: BunnyWorkingStateStatus,
  expiresAt: Schema.NullOr(IsoDateTime),
  supersededBy: Schema.NullOr(BunnyWorkingStateId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type BunnyWorkingStateEntry = typeof BunnyWorkingStateEntry.Type;

export const BunnyWorkspaceStrategy = Schema.Literals(["shared", "worktree"]);
export type BunnyWorkspaceStrategy = typeof BunnyWorkspaceStrategy.Type;

export const BunnyTaskStatus = Schema.Literals([
  "queued",
  "running",
  "blocked_gate",
  "completed_pending_review",
  "claim_ready",
  "claimed",
  "rework_requested",
  "cancelled",
  "failed",
]);
export type BunnyTaskStatus = typeof BunnyTaskStatus.Type;

export const BunnyTaskRecord = Schema.Struct({
  id: BunnyTaskId,
  spaceId: Schema.NullOr(BunnySpaceId),
  workerThreadId: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  goal: Schema.String,
  acceptanceCriteria: Schema.String,
  userVerbatim: Schema.String,
  injectedConstraints: Schema.String,
  workspaceStrategy: BunnyWorkspaceStrategy,
  worktreePath: Schema.NullOr(Schema.String),
  branchName: Schema.NullOr(Schema.String),
  modelSelection: Schema.NullOr(ModelSelection),
  status: BunnyTaskStatus,
  latestSummary: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type BunnyTaskRecord = typeof BunnyTaskRecord.Type;

export const BunnyInboxSeverity = Schema.Literals([
  "urgent_gate",
  "batched_question",
  "stall_alert",
]);
export type BunnyInboxSeverity = typeof BunnyInboxSeverity.Type;

export const BunnyInboxStatus = Schema.Literals(["pending", "surfaced", "resolved"]);
export type BunnyInboxStatus = typeof BunnyInboxStatus.Type;

export const BunnyInboxItem = Schema.Struct({
  id: BunnyInboxItemId,
  taskId: BunnyTaskId,
  workerThreadId: ThreadId,
  severity: BunnyInboxSeverity,
  runtimeRequestId: Schema.NullOr(RuntimeRequestId),
  summary: Schema.String,
  detail: Schema.String,
  status: BunnyInboxStatus,
  createdAt: IsoDateTime,
  resolvedAt: Schema.NullOr(IsoDateTime),
});
export type BunnyInboxItem = typeof BunnyInboxItem.Type;

export const BunnyDeliverableKind = Schema.Literals(["code_diff", "file", "report"]);
export type BunnyDeliverableKind = typeof BunnyDeliverableKind.Type;

export const BunnyDeliverable = Schema.Struct({
  id: BunnyDeliverableId,
  claimId: Schema.NullOr(BunnyClaimId),
  taskId: BunnyTaskId,
  spaceId: Schema.NullOr(BunnySpaceId),
  projectId: ProjectId,
  workerThreadId: ThreadId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  kind: BunnyDeliverableKind,
  path: Schema.NullOr(Schema.String),
  summary: Schema.String,
  createdAt: IsoDateTime,
});
export type BunnyDeliverable = typeof BunnyDeliverable.Type;

export const BunnyAcceptanceCheckItem = Schema.Struct({
  item: TrimmedNonEmptyString,
  passed: Schema.Boolean,
  note: Schema.optional(Schema.String),
});
export type BunnyAcceptanceCheckItem = typeof BunnyAcceptanceCheckItem.Type;

export const BunnyClaimStatus = Schema.Literals(["pending", "claimed", "rework_requested"]);
export type BunnyClaimStatus = typeof BunnyClaimStatus.Type;

export const BunnyClaim = Schema.Struct({
  id: BunnyClaimId,
  taskId: BunnyTaskId,
  spaceId: Schema.NullOr(BunnySpaceId),
  workerThreadId: ThreadId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  goal: Schema.String,
  verificationSummary: Schema.String,
  acceptanceChecklist: Schema.Array(BunnyAcceptanceCheckItem),
  deliverables: Schema.Array(BunnyDeliverable),
  status: BunnyClaimStatus,
  feedback: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  decidedAt: Schema.NullOr(IsoDateTime),
});
export type BunnyClaim = typeof BunnyClaim.Type;

export const BunnySnapshot = Schema.Struct({
  initialized: Schema.Boolean,
  mainThreadId: Schema.NullOr(ThreadId),
  defaultProjectId: Schema.NullOr(ProjectId),
  routing: BunnyModelRouting,
  renderedConstraints: Schema.String,
  renderedConstraintsTokenEstimate: NonNegativeInt,
  spaces: Schema.Array(BunnySpace),
  workingState: Schema.Array(BunnyWorkingStateEntry),
  tasks: Schema.Array(BunnyTaskRecord),
  inbox: Schema.Array(BunnyInboxItem),
  claims: Schema.Array(BunnyClaim),
  deliverables: Schema.Array(BunnyDeliverable),
});
export type BunnySnapshot = typeof BunnySnapshot.Type;

export const BunnySnapshotInput = Schema.Struct({});
export type BunnySnapshotInput = typeof BunnySnapshotInput.Type;

export const BunnyInitializeInput = Schema.Struct({
  projectId: ProjectId,
  chiefModel: Schema.optional(Schema.NullOr(ModelSelection)),
  workerModel: Schema.optional(Schema.NullOr(ModelSelection)),
  enforceAsymmetricRouting: Schema.optional(Schema.Boolean),
  maxConcurrentWorkers: Schema.optional(
    PositiveInt.check(Schema.isLessThanOrEqualTo(BUNNY_MAX_CONCURRENT_WORKERS)),
  ),
  /** Adopt an existing thread as the Bunny Chief main conversation when provided. */
  adoptThreadId: Schema.optional(ThreadId),
});
export type BunnyInitializeInput = typeof BunnyInitializeInput.Type;

export const BunnyUpdateRoutingInput = Schema.Struct({
  chiefModel: Schema.optional(Schema.NullOr(ModelSelection)),
  workerModel: Schema.optional(Schema.NullOr(ModelSelection)),
  enforceAsymmetricRouting: Schema.optional(Schema.Boolean),
  maxConcurrentWorkers: Schema.optional(
    PositiveInt.check(Schema.isLessThanOrEqualTo(BUNNY_MAX_CONCURRENT_WORKERS)),
  ),
});
export type BunnyUpdateRoutingInput = typeof BunnyUpdateRoutingInput.Type;

export const BunnyUpsertSpaceInput = Schema.Struct({
  id: Schema.optional(BunnySpaceId),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  goal: Schema.optional(Schema.NullOr(Schema.String)),
  projectIds: Schema.optional(Schema.Array(ProjectId)),
});
export type BunnyUpsertSpaceInput = typeof BunnyUpsertSpaceInput.Type;

export const BunnyArchiveSpaceInput = Schema.Struct({
  id: BunnySpaceId,
  archived: Schema.optional(Schema.Boolean),
});
export type BunnyArchiveSpaceInput = typeof BunnyArchiveSpaceInput.Type;

export const BunnyUpsertWorkingStateInput = Schema.Struct({
  id: Schema.optional(BunnyWorkingStateId),
  kind: BunnyWorkingStateKind,
  spaceId: Schema.optional(Schema.NullOr(BunnySpaceId)),
  content: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
  expiresAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  /** Marks an older active entry as superseded atomically when creating a replacement. */
  supersedesId: Schema.optional(BunnyWorkingStateId),
});
export type BunnyUpsertWorkingStateInput = typeof BunnyUpsertWorkingStateInput.Type;

export const BunnyResolveWorkingStateInput = Schema.Struct({
  id: BunnyWorkingStateId,
});
export type BunnyResolveWorkingStateInput = typeof BunnyResolveWorkingStateInput.Type;

export const BunnyDecideClaimAction = Schema.Literals(["claim", "rework"]);
export type BunnyDecideClaimAction = typeof BunnyDecideClaimAction.Type;

export const BunnyDecideClaimInput = Schema.Struct({
  claimId: BunnyClaimId,
  action: BunnyDecideClaimAction,
  feedback: Schema.optional(Schema.NullOr(Schema.String)),
});
export type BunnyDecideClaimInput = typeof BunnyDecideClaimInput.Type;

export const BunnyResolveInboxItemInput = Schema.Struct({
  id: BunnyInboxItemId,
});
export type BunnyResolveInboxItemInput = typeof BunnyResolveInboxItemInput.Type;

export const BunnyErrorCode = Schema.Literals([
  "not_initialized",
  "not_found",
  "invalid_request",
  "capability_denied",
  "conflict",
  "internal_error",
]);
export type BunnyErrorCode = typeof BunnyErrorCode.Type;

export class BunnyError extends Schema.TaggedError<BunnyError>()("BunnyError", {
  code: BunnyErrorCode,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** Conservative UTF-8 byte-based token estimate matching Codex's 4-byte heuristic. */
export function estimateBunnyTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(new TextEncoder().encode(text).byteLength / 4);
}
