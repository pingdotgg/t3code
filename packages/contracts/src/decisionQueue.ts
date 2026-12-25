import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { IsoDateTime, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const BoundaryPolicyRuleId = TrimmedNonEmptyString.pipe(
  Schema.brand("BoundaryPolicyRuleId"),
);
export type BoundaryPolicyRuleId = typeof BoundaryPolicyRuleId.Type;

export const DecisionItemId = TrimmedNonEmptyString.pipe(Schema.brand("DecisionItemId"));
export type DecisionItemId = typeof DecisionItemId.Type;

export const Sha256Hex = TrimmedNonEmptyString.check(Schema.isPattern(/^[0-9a-f]{64}$/));
export type Sha256Hex = typeof Sha256Hex.Type;

export const BoundaryPolicyScope = Schema.Literals(["personal", "company"]);
export type BoundaryPolicyScope = typeof BoundaryPolicyScope.Type;

export const BoundaryTargetKind = Schema.Literals([
  "agent-reply",
  "website",
  "channel",
  "connector",
  "file-transfer",
  "release",
]);
export type BoundaryTargetKind = typeof BoundaryTargetKind.Type;

export const BoundaryPolicyMode = Schema.Literals([
  "off",
  "read-only",
  "ask-before-changes",
  "owner-review",
  "full-access",
]);
export type BoundaryPolicyMode = typeof BoundaryPolicyMode.Type;

export const BoundaryPolicyRule = Schema.Struct({
  id: BoundaryPolicyRuleId,
  scope: BoundaryPolicyScope,
  companyId: Schema.NullOr(TrimmedNonEmptyString),
  targetKind: BoundaryTargetKind,
  targetId: TrimmedNonEmptyString,
  mode: BoundaryPolicyMode,
  allowFileSharing: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  updatedAt: IsoDateTime,
});
export type BoundaryPolicyRule = typeof BoundaryPolicyRule.Type;

export const BoundaryPolicySetInput = Schema.Struct({
  id: Schema.optionalKey(BoundaryPolicyRuleId),
  scope: BoundaryPolicyScope,
  companyId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  targetKind: BoundaryTargetKind,
  targetId: TrimmedNonEmptyString,
  mode: BoundaryPolicyMode,
  allowFileSharing: Schema.optionalKey(Schema.Boolean),
});
export type BoundaryPolicySetInput = typeof BoundaryPolicySetInput.Type;

export const BoundaryPolicyRevokeInput = Schema.Struct({
  id: Schema.optionalKey(BoundaryPolicyRuleId),
  scope: Schema.optionalKey(BoundaryPolicyScope),
  companyId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  targetKind: Schema.optionalKey(BoundaryTargetKind),
  targetId: Schema.optionalKey(TrimmedNonEmptyString),
  reason: Schema.optionalKey(TrimmedNonEmptyString),
});
export type BoundaryPolicyRevokeInput = typeof BoundaryPolicyRevokeInput.Type;

export const DecisionKind = Schema.Literals([
  "agent-reply-review",
  "website-action",
  "channel-send",
  "connector-mutation",
  "file-transfer",
  "release-approval",
]);
export type DecisionKind = typeof DecisionKind.Type;

export const DecisionStatus = Schema.Literals([
  "pending",
  "approved",
  "declined",
  "quarantined",
  "expired",
  "executed",
]);
export type DecisionStatus = typeof DecisionStatus.Type;

export const DecisionViewerRole = Schema.Literals(["owner", "agent"]);
export type DecisionViewerRole = typeof DecisionViewerRole.Type;

export const DecisionResolution = Schema.Literals(["approved", "declined"]);
export type DecisionResolution = typeof DecisionResolution.Type;

export const DecisionItem = Schema.Struct({
  id: DecisionItemId,
  kind: DecisionKind,
  status: DecisionStatus,
  companyId: Schema.NullOr(TrimmedNonEmptyString),
  actorAgent: TrimmedNonEmptyString,
  sourceThreadId: Schema.NullOr(ThreadId),
  targetKind: BoundaryTargetKind,
  targetId: TrimmedNonEmptyString,
  targetLabel: TrimmedNonEmptyString,
  summary: TrimmedNonEmptyString,
  proposedAction: TrimmedNonEmptyString,
  payloadPreview: Schema.String,
  payloadHash: Sha256Hex,
  privateContent: Schema.optionalKey(Schema.String),
  decisionNote: Schema.NullOr(Schema.String),
  decidedBy: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
  decidedAt: Schema.NullOr(IsoDateTime),
  executedAt: Schema.NullOr(IsoDateTime),
});
export type DecisionItem = typeof DecisionItem.Type;

export const DecisionEnqueueInput = Schema.Struct({
  kind: DecisionKind,
  companyId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  actorAgent: TrimmedNonEmptyString,
  sourceThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  targetKind: BoundaryTargetKind,
  targetId: TrimmedNonEmptyString,
  targetLabel: TrimmedNonEmptyString,
  summary: TrimmedNonEmptyString,
  proposedAction: TrimmedNonEmptyString,
  payloadPreview: Schema.String,
  payload: Schema.optionalKey(Schema.Unknown),
  payloadHash: Schema.optionalKey(Sha256Hex),
  privateContent: Schema.optionalKey(Schema.String),
  idempotencyKey: Schema.optionalKey(TrimmedNonEmptyString),
});
export type DecisionEnqueueInput = typeof DecisionEnqueueInput.Type;

export const DecisionQueueListInput = Schema.Struct({
  companyId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  actorAgent: Schema.optionalKey(TrimmedNonEmptyString),
  kind: Schema.optionalKey(DecisionKind),
  status: Schema.optionalKey(DecisionStatus),
  statuses: Schema.optionalKey(Schema.Array(DecisionStatus)),
  sourceThreadId: Schema.optionalKey(ThreadId),
  viewerRole: DecisionViewerRole.pipe(Schema.withDecodingDefault(Effect.succeed("agent" as const))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
});
export type DecisionQueueListInput = typeof DecisionQueueListInput.Type;

export const DecisionResolveInput = Schema.Struct({
  decisionId: DecisionItemId,
  resolution: DecisionResolution,
  decidedBy: TrimmedNonEmptyString,
  decisionNote: Schema.optionalKey(Schema.NullOr(Schema.String)),
  expectedPayloadHash: Schema.optionalKey(Sha256Hex),
});
export type DecisionResolveInput = typeof DecisionResolveInput.Type;

export const DecisionClaimExecutionInput = Schema.Struct({
  decisionId: DecisionItemId,
  expectedPayloadHash: Sha256Hex,
});
export type DecisionClaimExecutionInput = typeof DecisionClaimExecutionInput.Type;

export const PolicyOperationKind = Schema.Literals(["read", "write"]);
export type PolicyOperationKind = typeof PolicyOperationKind.Type;

export const PolicyEvaluateInput = Schema.Struct({
  scope: Schema.optionalKey(BoundaryPolicyScope),
  companyId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  targetKind: BoundaryTargetKind,
  targetId: TrimmedNonEmptyString,
  operation: PolicyOperationKind.pipe(Schema.withDecodingDefault(Effect.succeed("write" as const))),
  involvesFileSharing: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
export type PolicyEvaluateInput = typeof PolicyEvaluateInput.Type;

export const PolicyEvaluateDecision = Schema.Literals(["allow", "deny", "require-decision"]);
export type PolicyEvaluateDecision = typeof PolicyEvaluateDecision.Type;

export const PolicyEvaluateResult = Schema.Struct({
  decision: PolicyEvaluateDecision,
  matchedRuleId: Schema.NullOr(BoundaryPolicyRuleId),
  effectiveMode: BoundaryPolicyMode,
  reason: Schema.String,
  requiresOwnerReview: Schema.Boolean,
});
export type PolicyEvaluateResult = typeof PolicyEvaluateResult.Type;

export const DecisionQueueFailure = Schema.Literals([
  "validation",
  "not_found",
  "conflict",
  "blocked",
  "storage",
]);
export type DecisionQueueFailure = typeof DecisionQueueFailure.Type;

export class DecisionQueueError extends Schema.TaggedError<DecisionQueueError>()(
  "DecisionQueueError",
  {
    reason: DecisionQueueFailure,
    message: Schema.String,
  },
) {}

export const DecisionQueueRpcListInput = Schema.Struct({
  /** Only this one, whatever the other filters say. */
  decisionId: Schema.optionalKey(DecisionItemId),
  companyId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  actorAgent: Schema.optionalKey(TrimmedNonEmptyString),
  kind: Schema.optionalKey(DecisionKind),
  status: Schema.optionalKey(DecisionStatus),
  statuses: Schema.optionalKey(Schema.Array(DecisionStatus)),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
});
export type DecisionQueueRpcListInput = typeof DecisionQueueRpcListInput.Type;

export const DecisionQueueListResult = Schema.Struct({
  decisions: Schema.Array(DecisionItem),
});
export type DecisionQueueListResult = typeof DecisionQueueListResult.Type;

export const DecisionQueueRpcResolveInput = Schema.Struct({
  decisionId: DecisionItemId,
  resolution: DecisionResolution,
  decisionNote: Schema.optionalKey(Schema.NullOr(Schema.String)),
  expectedPayloadHash: Schema.optionalKey(Sha256Hex),
});
export type DecisionQueueRpcResolveInput = typeof DecisionQueueRpcResolveInput.Type;

export const BoundaryPolicyListResult = Schema.Struct({
  policies: Schema.Array(BoundaryPolicyRule),
});
export type BoundaryPolicyListResult = typeof BoundaryPolicyListResult.Type;

export const BoundaryPolicyRevokeResult = Schema.Struct({
  rule: BoundaryPolicyRule,
  quarantinedCount: Schema.Int,
});
export type BoundaryPolicyRevokeResult = typeof BoundaryPolicyRevokeResult.Type;
