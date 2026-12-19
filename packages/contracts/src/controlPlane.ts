import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

export const DerivedRunOutcome = Schema.Literals([
  "completed",
  "usage_limit",
  "provider_error",
  "transport_error",
  "restart_interrupted",
  "never_started_cancelled",
  "user_interrupted",
  "user_cancelled",
  "in_progress",
]);
export type DerivedRunOutcome = typeof DerivedRunOutcome.Type;

export const TreeTokenBreakdown = Schema.Struct({
  uncachedInputTokens: NonNegativeInt,
  cachedInputTokens: NonNegativeInt,
  cacheCreationTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  reasoningTokens: NonNegativeInt,
  totalTokens: NonNegativeInt,
  estimatedCostUsd: Schema.Number,
  reportedCostUsd: Schema.Number,
  completeTurns: Schema.optional(NonNegativeInt),
  partialTurns: Schema.optional(NonNegativeInt),
  unmeteredTurns: Schema.optional(NonNegativeInt),
  subscriptionZeroCostTurns: NonNegativeInt,
});
export type TreeTokenBreakdown = typeof TreeTokenBreakdown.Type;

export const TreeChildUsage = Schema.Struct({
  threadId: ThreadId,
  parentThreadId: Schema.NullOr(ThreadId),
  relationshipToParent: Schema.NullOr(Schema.String),
  providerInstanceId: Schema.String,
  tokens: TreeTokenBreakdown,
  outcomes: Schema.Record(Schema.String, NonNegativeInt),
});
export type TreeChildUsage = typeof TreeChildUsage.Type;

export const TreeUsageSummary = Schema.Struct({
  rootThreadId: ThreadId,
  threadCount: NonNegativeInt,
  subagentCount: NonNegativeInt,
  totals: TreeTokenBreakdown,
  subagentTotals: TreeTokenBreakdown,
  outcomes: Schema.Record(Schema.String, NonNegativeInt),
  children: Schema.Array(TreeChildUsage),
});
export type TreeUsageSummary = typeof TreeUsageSummary.Type;

export const ProviderQuotaPoolConfig = Schema.Struct({
  enabled: Schema.Boolean,
  instanceIds: Schema.Array(ProviderInstanceId),
  /** Honors agentes.chat ADR 0032: never auto-retry a turn after side-effecting tools ran. */
  autoFailoverBeforeSideEffects: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  cooldownFallbackMs: Schema.Int.check(
    Schema.isBetween({ minimum: 60_000, maximum: 86_400_000 }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(15 * 60_000))),
});
export type ProviderQuotaPoolConfig = typeof ProviderQuotaPoolConfig.Type;

export const ProviderQuotaPools = Schema.Record(ProviderDriverKind, ProviderQuotaPoolConfig);
export type ProviderQuotaPools = typeof ProviderQuotaPools.Type;

export const StretchInitiator = Schema.Literals([
  "user",
  "delegated",
  "scheduled",
  "workflow",
  "outside_client",
  "peer",
]);
export type StretchInitiator = typeof StretchInitiator.Type;

export const AgentSafetyConfig = Schema.Struct({
  maxDepth: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(3)),
  ),
  maxLiveDelegatesPerStretch: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(8)),
  ),
  maxTotalDelegatesPerStretch: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: 200 }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(32))),
  maxRunsPerStretch: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(50)),
  ),
  maxUnattendedRunsPerStretch: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: 100 }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(10))),
  stretchUncachedTokenBudget: Schema.optional(PositiveInt),
  scheduledTaskFailureLimit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(10)),
  ),
  scheduledTaskAgentMinIntervalMs: Schema.Int.check(
    Schema.isBetween({ minimum: 60_000, maximum: 86_400_000 }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(15 * 60_000))),
  scheduledTaskMaxEnabled: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(20)),
  ),
  stuckDetectorShadowMode: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type AgentSafetyConfig = typeof AgentSafetyConfig.Type;

export const DEFAULT_AGENT_SAFETY_CONFIG: AgentSafetyConfig = Schema.decodeSync(AgentSafetyConfig)(
  {},
);

export const PeerDelegationEnvelope = Schema.Struct({
  stretchId: TrimmedNonEmptyString,
  remainingDepth: NonNegativeInt,
  remainingTotalDelegates: NonNegativeInt,
  initiator: StretchInitiator,
});
export type PeerDelegationEnvelope = typeof PeerDelegationEnvelope.Type;

export const StretchBudgetSnapshot = Schema.Struct({
  stretchId: TrimmedNonEmptyString,
  rootThreadId: ThreadId,
  initiator: StretchInitiator,
  liveDelegates: NonNegativeInt,
  totalDelegates: NonNegativeInt,
  uncachedTokensUsed: NonNegativeInt,
  estimatedCostMicroUsd: NonNegativeInt,
  pausedAt: Schema.NullOr(IsoDateTime),
  pauseReason: Schema.NullOr(Schema.String),
  pauseToken: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type StretchBudgetSnapshot = typeof StretchBudgetSnapshot.Type;

export const AgentProfileId = TrimmedNonEmptyString.pipe(Schema.brand("AgentProfileId"));
export type AgentProfileId = typeof AgentProfileId.Type;

export const AgentHandle = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{1,23}$/));
export type AgentHandle = typeof AgentHandle.Type;

export const AgentSandboxProfile = Schema.Literals([
  "workspace-isolated",
  "workspace-network",
  "host-full",
]);
export type AgentSandboxProfile = typeof AgentSandboxProfile.Type;

export const AgentProfileToolGroup = Schema.Literals([
  "orchestrator",
  "thread",
  "project",
  "worktree",
  "pullRequests",
  "issues",
  "preview",
  "device",
  "message",
  "attachment",
  "workflow",
  "training",
  "memory",
]);
export type AgentProfileToolGroup = typeof AgentProfileToolGroup.Type;

export const AgentProfileProviderTarget = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("instance"),
    providerInstanceId: ProviderInstanceId,
  }),
  Schema.Struct({
    type: Schema.Literal("pool"),
    provider: ProviderDriverKind,
  }),
]);
export type AgentProfileProviderTarget = typeof AgentProfileProviderTarget.Type;

export const AgentProfile = Schema.Struct({
  id: AgentProfileId,
  name: TrimmedNonEmptyString,
  handle: AgentHandle,
  previousHandles: Schema.optional(Schema.Array(AgentHandle)),
  color: Schema.optional(TrimmedNonEmptyString),
  instructions: Schema.String.check(Schema.isMaxLength(16_000)),
  providerTarget: AgentProfileProviderTarget,
  model: Schema.optional(TrimmedNonEmptyString),
  maxRuntimeMode: Schema.optional(RuntimeMode),
  sandboxProfile: Schema.optional(AgentSandboxProfile),
  defaultIsolation: Schema.optional(Schema.Literals(["none", "worktree"])),
  mcpToolGroups: Schema.optional(Schema.Array(AgentProfileToolGroup)),
  monthlyBudgetUsd: Schema.optional(Schema.Number),
  builtIn: Schema.optional(Schema.Boolean),
});
export type AgentProfile = typeof AgentProfile.Type;

export const AgentPersonaPack = Schema.Struct({
  format: Schema.Literal("mncode.persona-pack"),
  version: Schema.Literal(1),
  exportedAt: IsoDateTime,
  profiles: Schema.Array(AgentProfile),
});
export type AgentPersonaPack = typeof AgentPersonaPack.Type;

export const McpPolicyEffect = Schema.Literals(["allow", "ask", "deny"]);
export type McpPolicyEffect = typeof McpPolicyEffect.Type;

export const McpPolicyRule = Schema.Struct({
  id: TrimmedNonEmptyString,
  effect: McpPolicyEffect,
  /** Glob pattern matching tool names, e.g. `pull_request_merge` or `schedule_*`. */
  toolPattern: TrimmedNonEmptyString,
  agentProfileIds: Schema.optional(Schema.Array(AgentProfileId)),
  initiators: Schema.optional(Schema.Array(StretchInitiator)),
  sandboxed: Schema.optional(Schema.Boolean),
  externalServer: Schema.optional(Schema.Boolean),
  environmentIds: Schema.optional(Schema.Array(EnvironmentId)),
  reason: Schema.optional(TrimmedNonEmptyString),
});
export type McpPolicyRule = typeof McpPolicyRule.Type;

export const McpPolicyConfig = Schema.Struct({
  mode: Schema.Literals(["enforce", "dry-run"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("dry-run" as const)),
  ),
  rules: Schema.Array(McpPolicyRule).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type McpPolicyConfig = typeof McpPolicyConfig.Type;

export const DEFAULT_MCP_POLICY_CONFIG: McpPolicyConfig = Schema.decodeSync(McpPolicyConfig)({});

export const McpApprovalStatus = Schema.Literals([
  "pending",
  "approved",
  "denied",
  "executed",
  "expired",
  "refused_at_execution",
]);
export type McpApprovalStatus = typeof McpApprovalStatus.Type;

export const McpAuditOutcome = Schema.Literals([
  "allowed",
  "dry_run_allowed",
  "denied",
  "ask_pending",
  "executed",
  "failed",
  "refused_at_execution",
]);
export type McpAuditOutcome = typeof McpAuditOutcome.Type;

export const McpAuditRecord = Schema.Struct({
  auditId: TrimmedNonEmptyString,
  attemptId: TrimmedNonEmptyString,
  occurredAt: IsoDateTime,
  threadId: Schema.NullOr(ThreadId),
  agentProfileId: Schema.NullOr(AgentProfileId),
  initiator: StretchInitiator,
  toolName: TrimmedNonEmptyString,
  externalServer: Schema.Boolean,
  decision: McpPolicyEffect,
  matchedRuleId: Schema.NullOr(Schema.String),
  outcome: McpAuditOutcome,
  redactedArgsPreview: Schema.String,
  reason: Schema.NullOr(Schema.String),
});
export type McpAuditRecord = typeof McpAuditRecord.Type;

export const McpApprovalRecord = Schema.Struct({
  approvalId: TrimmedNonEmptyString,
  threadId: Schema.NullOr(ThreadId),
  agentProfileId: Schema.NullOr(AgentProfileId),
  initiator: StretchInitiator,
  toolName: TrimmedNonEmptyString,
  scopeKey: TrimmedNonEmptyString,
  actionHash: TrimmedNonEmptyString,
  redactedArgsPreview: Schema.String,
  why: TrimmedNonEmptyString,
  /** Anti-anchoring counterbalance required on approval cards (Anthropic 86% RCT). */
  counterArgument: TrimmedNonEmptyString,
  matchedRuleId: Schema.NullOr(Schema.String),
  status: McpApprovalStatus,
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
  decidedAt: Schema.NullOr(IsoDateTime),
  executedAt: Schema.NullOr(IsoDateTime),
  decisionNote: Schema.NullOr(Schema.String),
});
export type McpApprovalRecord = typeof McpApprovalRecord.Type;

export const ProviderGovernanceCapabilities = Schema.Struct({
  nativeSandbox: Schema.Literals(["supported", "partial", "unsupported"]),
  networkIsolation: Schema.Literals(["supported", "partial", "unsupported"]),
  nativeSubagentBounds: Schema.Literals(["supported", "partial", "unsupported"]),
  notes: Schema.String,
});
export type ProviderGovernanceCapabilities = typeof ProviderGovernanceCapabilities.Type;

export const AttentionItemKind = Schema.Literals([
  "pending_user_input",
  "pending_mcp_approval",
  "stretch_paused",
  "failed_subagent",
  "quota_parked_with_side_effects",
  "reviewer_findings",
  "schedule_auto_disabled",
  "supervisor_alert",
]);
export type AttentionItemKind = typeof AttentionItemKind.Type;

export const AttentionItem = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: AttentionItemKind,
  threadId: Schema.NullOr(ThreadId),
  rootThreadId: Schema.NullOr(ThreadId),
  title: TrimmedNonEmptyString,
  detail: Schema.String,
  severity: Schema.Literals(["info", "warn", "danger"]),
  createdAt: IsoDateTime,
  actionPayloadJson: Schema.NullOr(Schema.String),
});
export type AttentionItem = typeof AttentionItem.Type;

export const AgentMemoryTrust = Schema.Literals(["owner", "verified_test", "untrusted"]);
export type AgentMemoryTrust = typeof AgentMemoryTrust.Type;

export const AgentMemoryKind = Schema.Literals(["decision", "fact", "preference", "lesson"]);
export type AgentMemoryKind = typeof AgentMemoryKind.Type;

export const AgentMemoryEntry = Schema.Struct({
  entryId: TrimmedNonEmptyString,
  agentProfileId: Schema.NullOr(AgentProfileId),
  projectId: Schema.NullOr(ProjectId),
  kind: AgentMemoryKind,
  trust: AgentMemoryTrust,
  title: TrimmedNonEmptyString,
  body: Schema.String,
  sourceThreadId: Schema.NullOr(ThreadId),
  sourceRunId: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  retractedAt: Schema.NullOr(IsoDateTime),
  supersededBy: Schema.NullOr(Schema.String),
});
export type AgentMemoryEntry = typeof AgentMemoryEntry.Type;

export const PreviewControlHolder = Schema.Literals(["agent", "human"]);
export type PreviewControlHolder = typeof PreviewControlHolder.Type;

export const PreviewControlState = Schema.Struct({
  holder: PreviewControlHolder,
  takenAt: Schema.NullOr(IsoDateTime),
  releasedAt: Schema.NullOr(IsoDateTime),
  humanNote: Schema.NullOr(Schema.String),
  requiresFreshSnapshot: Schema.Boolean,
});
export type PreviewControlState = typeof PreviewControlState.Type;

export class ControlPlaneOperationError extends Schema.TaggedError<ControlPlaneOperationError>()(
  "ControlPlaneOperationError",
  {
    code: Schema.Literals(["invalid_request", "not_found", "policy_denied", "internal_error"]),
    message: Schema.String,
  },
) {}

export const ControlPlaneTreeUsageInput = Schema.Struct({
  rootThreadId: ThreadId,
});
export type ControlPlaneTreeUsageInput = typeof ControlPlaneTreeUsageInput.Type;

export const ControlPlaneAttentionListInput = Schema.Struct({
  limit: Schema.optionalKey(PositiveInt),
});
export type ControlPlaneAttentionListInput = typeof ControlPlaneAttentionListInput.Type;

export const ControlPlaneAttentionListResult = Schema.Struct({
  items: Schema.Array(AttentionItem),
});
export type ControlPlaneAttentionListResult = typeof ControlPlaneAttentionListResult.Type;

export const ThreadSupervisorClassification = Schema.Literals([
  "ACTIVE",
  "FALSE_STOP",
  "HUMAN_GATE",
  "STUCK_OR_ORPHANED",
  "THRASHING",
  "COLLISION",
  "IDLE_ADVISORY",
]);
export type ThreadSupervisorClassification = typeof ThreadSupervisorClassification.Type;

export const ThreadSupervisorAction = Schema.Literals([
  "NOOP",
  "NUDGE",
  "ESCALATE",
  "THRASH_ALERT",
  "COLLISION_ALERT",
]);
export type ThreadSupervisorAction = typeof ThreadSupervisorAction.Type;

export const ThreadSupervisorDecision = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  classification: ThreadSupervisorClassification,
  action: ThreadSupervisorAction,
  reason: Schema.String,
  /** Other live threads working in the same directory. */
  collidesWith: Schema.Array(ThreadId),
  /** The block is new or changed since the last applied sweep, so the user should hear about it. */
  notify: Schema.Boolean,
});
export type ThreadSupervisorDecision = typeof ThreadSupervisorDecision.Type;

export const ControlPlaneSupervisorSweepInput = Schema.Struct({
  dryRun: Schema.optionalKey(Schema.Boolean),
});
export type ControlPlaneSupervisorSweepInput = typeof ControlPlaneSupervisorSweepInput.Type;

export const ControlPlaneSupervisorSweepResult = Schema.Struct({
  mode: Schema.Literals(["off", "shadow", "active"]),
  dryRun: Schema.Boolean,
  sweptAt: IsoDateTime,
  decisions: Schema.Array(ThreadSupervisorDecision),
  nudged: NonNegativeInt,
  flagged: NonNegativeInt,
});
export type ControlPlaneSupervisorSweepResult = typeof ControlPlaneSupervisorSweepResult.Type;

export const ControlPlaneAgentProfilesResult = Schema.Struct({
  profiles: Schema.Array(AgentProfile),
  providerGovernance: Schema.Record(Schema.String, ProviderGovernanceCapabilities),
});
export type ControlPlaneAgentProfilesResult = typeof ControlPlaneAgentProfilesResult.Type;

export const ControlPlaneStretchContinueInput = Schema.Struct({
  stretchId: TrimmedNonEmptyString,
  pauseToken: TrimmedNonEmptyString,
  newStretchId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ControlPlaneStretchContinueInput = typeof ControlPlaneStretchContinueInput.Type;

export const ControlPlaneStretchContinueResult = Schema.Struct({
  continued: Schema.Boolean,
  newStretchId: Schema.NullOr(Schema.String),
});
export type ControlPlaneStretchContinueResult = typeof ControlPlaneStretchContinueResult.Type;

export const ControlPlaneMcpApprovalsListInput = Schema.Struct({
  limit: Schema.optionalKey(PositiveInt),
});
export type ControlPlaneMcpApprovalsListInput = typeof ControlPlaneMcpApprovalsListInput.Type;

export const ControlPlaneMcpApprovalsListResult = Schema.Struct({
  approvals: Schema.Array(McpApprovalRecord),
});
export type ControlPlaneMcpApprovalsListResult = typeof ControlPlaneMcpApprovalsListResult.Type;

export const ControlPlaneMcpApprovalDecideInput = Schema.Struct({
  approvalId: TrimmedNonEmptyString,
  decision: Schema.Literals(["approve", "deny"]),
  note: Schema.optionalKey(Schema.String),
});
export type ControlPlaneMcpApprovalDecideInput = typeof ControlPlaneMcpApprovalDecideInput.Type;

export const ControlPlaneMcpAuditListInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
  toolName: Schema.optionalKey(TrimmedNonEmptyString),
  limit: Schema.optionalKey(PositiveInt),
});
export type ControlPlaneMcpAuditListInput = typeof ControlPlaneMcpAuditListInput.Type;

export const ControlPlaneMcpAuditListResult = Schema.Struct({
  records: Schema.Array(McpAuditRecord),
});
export type ControlPlaneMcpAuditListResult = typeof ControlPlaneMcpAuditListResult.Type;

export const ControlPlaneMemorySearchInput = Schema.Struct({
  query: Schema.String,
  projectId: Schema.optionalKey(ProjectId),
  agentProfileId: Schema.optionalKey(AgentProfileId),
  includeRetracted: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(PositiveInt),
});
export type ControlPlaneMemorySearchInput = typeof ControlPlaneMemorySearchInput.Type;

export const ControlPlaneMemorySearchResult = Schema.Struct({
  entries: Schema.Array(AgentMemoryEntry),
});
export type ControlPlaneMemorySearchResult = typeof ControlPlaneMemorySearchResult.Type;

export const ControlPlaneMemoryNoteInput = Schema.Struct({
  title: TrimmedNonEmptyString,
  body: TrimmedNonEmptyString,
  kind: Schema.optionalKey(AgentMemoryKind),
  trust: Schema.optionalKey(AgentMemoryTrust),
  projectId: Schema.optionalKey(ProjectId),
  agentProfileId: Schema.optionalKey(AgentProfileId),
  sourceThreadId: Schema.optionalKey(ThreadId),
  sourceRunId: Schema.optionalKey(TrimmedNonEmptyString),
  shared: Schema.optionalKey(Schema.Boolean),
});
export type ControlPlaneMemoryNoteInput = typeof ControlPlaneMemoryNoteInput.Type;

/** MCP callers cannot self-attest trust or spoof another profile/thread; server binds provenance. */
export const ControlPlaneMcpMemoryNoteInput = Schema.Struct({
  title: TrimmedNonEmptyString,
  body: TrimmedNonEmptyString,
  kind: Schema.optionalKey(AgentMemoryKind),
  projectId: Schema.optionalKey(ProjectId),
  shared: Schema.optionalKey(Schema.Boolean),
});
export type ControlPlaneMcpMemoryNoteInput = typeof ControlPlaneMcpMemoryNoteInput.Type;

export const ControlPlaneMemoryEntryIdInput = Schema.Struct({
  entryId: TrimmedNonEmptyString,
});
export type ControlPlaneMemoryEntryIdInput = typeof ControlPlaneMemoryEntryIdInput.Type;

export const ControlPlanePreviewControlTakeInput = Schema.Struct({
  threadId: ThreadId,
  note: Schema.optionalKey(Schema.String),
});
export type ControlPlanePreviewControlTakeInput = typeof ControlPlanePreviewControlTakeInput.Type;

export const ControlPlanePreviewControlReleaseInput = Schema.Struct({
  threadId: ThreadId,
  note: Schema.optionalKey(Schema.String),
});
export type ControlPlanePreviewControlReleaseInput =
  typeof ControlPlanePreviewControlReleaseInput.Type;

export const ControlPlanePreviewControlGetInput = Schema.Struct({
  threadId: ThreadId,
});
export type ControlPlanePreviewControlGetInput = typeof ControlPlanePreviewControlGetInput.Type;

export const ContinuityMode = Schema.Literals(["shadow", "pilot"]);
export type ContinuityMode = typeof ContinuityMode.Type;

export const ContinuityDestination = Schema.Literals([
  "can_resume",
  "needs_you",
  "waiting",
  "running",
  "closed",
]);
export type ContinuityDestination = typeof ContinuityDestination.Type;

export const ContinuityAllowedAction = Schema.Literals(["verify_only", "edit_and_verify"]);
export type ContinuityAllowedAction = typeof ContinuityAllowedAction.Type;

export const ContinuityContractStatus = Schema.Literals([
  "active",
  "paused",
  "revoked",
  "completed",
]);
export type ContinuityContractStatus = typeof ContinuityContractStatus.Type;

export const ContinuityPrimaryCause = Schema.Literals([
  "legitimate_wait",
  "technical_failure",
  "premature_return",
  "human_decision",
  "repetition_or_collision",
  "intentional_stop_or_complete",
  "indeterminate",
]);
export type ContinuityPrimaryCause = typeof ContinuityPrimaryCause.Type;

export const ContinuityReasonCode = Schema.Literals([
  "incomplete_state",
  "offline_environment",
  "manual_stop",
  "contract_revoked",
  "contract_paused",
  "snoozed",
  "archived_or_settled",
  "completed_verified",
  "pending_approval",
  "pending_user_input",
  "pending_secret",
  "pending_mcp_approval",
  "pending_plan_review",
  "free_text_question_or_external",
  "base_changed",
  "scope_changed",
  "budget_or_time_exhausted",
  "write_not_authorized",
  "already_running",
  "newer_run_started",
  "native_owner_active",
  "queued_turn_present",
  "shared_or_unisolated_checkout",
  "repeat_loop_detected",
  "attempt_limit_reached",
  "missing_contract",
  "provider_unsupported_for_pilot",
  "cost_cap_required",
  "environment_slot_busy",
  "pilot_paused",
  "eligible_for_resume",
]);
export type ContinuityReasonCode = typeof ContinuityReasonCode.Type;

export const ContinuityOwnerKind = Schema.Literals([
  "none",
  "provider_goal",
  "usage_limit_recovery",
  "restart_recovery",
  "pull_request_watch",
  "workflow",
  "subagent_delegation",
  "background_task",
  "remote_wait",
  "continuity_pilot",
  "human",
]);
export type ContinuityOwnerKind = typeof ContinuityOwnerKind.Type;

export const ContinuityFeedbackVerdict = Schema.Literals([
  "should_have_continued",
  "should_have_stopped",
  "accurate",
]);
export type ContinuityFeedbackVerdict = typeof ContinuityFeedbackVerdict.Type;

export const ContinuityDecisionOutcome = Schema.Literals([
  "shadow_eligible",
  "shadow_vetoed",
  "shadow_waiting",
  "shadow_needs_you",
  "shadow_closed",
  "pilot_admitted",
  "pilot_completed",
  "pilot_failed",
  "pilot_refused_at_admission",
  "pilot_stopped_by_user",
  "pilot_budget_exceeded",
  "pilot_uncertain",
  "manual_admitted",
]);
export type ContinuityDecisionOutcome = typeof ContinuityDecisionOutcome.Type;

const PositiveCostUsd = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0));

export const ThreadContinuityConfig = Schema.Struct({
  mode: ContinuityMode.pipe(Schema.withDecodingDefault(Effect.succeed("shadow" as const))),
  paused: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  maxConcurrentPerEnvironment: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(1)),
  ),
  maxAutoResumesPerObjective: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(1)),
  ),
  maxExtraMinutesPerAttempt: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(10)),
  ),
  maxCostUsdPerObjective: Schema.NullOr(PositiveCostUsd).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  allowIsolatedWorktreeEdits: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
});
export type ThreadContinuityConfig = typeof ThreadContinuityConfig.Type;

export const ThreadContinuityConfigPatch = Schema.Struct({
  mode: Schema.optionalKey(ContinuityMode),
  paused: Schema.optionalKey(Schema.Boolean),
  maxConcurrentPerEnvironment: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 })),
  ),
  maxAutoResumesPerObjective: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
  ),
  maxExtraMinutesPerAttempt: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60 })),
  ),
  maxCostUsdPerObjective: Schema.optionalKey(Schema.NullOr(PositiveCostUsd)),
  allowIsolatedWorktreeEdits: Schema.optionalKey(Schema.Boolean),
});
export type ThreadContinuityConfigPatch = typeof ThreadContinuityConfigPatch.Type;

export const DEFAULT_THREAD_CONTINUITY_CONFIG: ThreadContinuityConfig = Schema.decodeSync(
  ThreadContinuityConfig,
)({});

export const ContinuityContract = Schema.Struct({
  contractId: TrimmedNonEmptyString,
  threadId: ThreadId,
  revision: PositiveInt,
  objective: TrimmedNonEmptyString,
  exitCriteria: TrimmedNonEmptyString,
  nextStep: TrimmedNonEmptyString,
  allowedAction: ContinuityAllowedAction,
  allowedPaths: Schema.Array(TrimmedNonEmptyString),
  requireIsolatedWorktree: Schema.Boolean,
  baseHeadSha: Schema.NullOr(Schema.String),
  baseStatusDigest: Schema.NullOr(Schema.String),
  maxAutoResumes: PositiveInt,
  maxExtraMinutes: PositiveInt,
  maxCostUsd: Schema.NullOr(PositiveCostUsd),
  attemptsUsed: NonNegativeInt,
  revocationGeneration: NonNegativeInt,
  status: ContinuityContractStatus,
  expiresAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ContinuityContract = typeof ContinuityContract.Type;

export const ContinuityWorkspaceInfo = Schema.Struct({
  effectiveCwd: Schema.NullOr(Schema.String),
  canonicalRoot: Schema.NullOr(Schema.String),
  isIsolatedWorktree: Schema.Boolean,
  headSha: Schema.NullOr(Schema.String),
  statusDigest: Schema.NullOr(Schema.String),
  dirtyFileCount: NonNegativeInt,
  sharedWithThreadIds: Schema.Array(ThreadId),
  leaseHeldByThreadId: Schema.NullOr(ThreadId),
});
export type ContinuityWorkspaceInfo = typeof ContinuityWorkspaceInfo.Type;

export const ContinuityThreadItem = Schema.Struct({
  threadId: ThreadId,
  rootThreadId: ThreadId,
  projectId: Schema.NullOr(ProjectId),
  projectName: Schema.NullOr(Schema.String),
  title: Schema.String,
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  providerInstanceId: Schema.NullOr(ProviderInstanceId),
  providerDriver: Schema.NullOr(Schema.String),
  latestRunId: Schema.NullOr(RunId),
  latestRunStatus: Schema.NullOr(Schema.String),
  lastActivityAt: IsoDateTime,
  destination: ContinuityDestination,
  primaryCause: ContinuityPrimaryCause,
  primaryReason: ContinuityReasonCode,
  secondaryReasons: Schema.Array(ContinuityReasonCode),
  ownerKind: ContinuityOwnerKind,
  explanation: Schema.String,
  nextStepLabel: Schema.NullOr(Schema.String),
  canAutoAdmitInPilot: Schema.Boolean,
  pilotBlockReason: Schema.NullOr(ContinuityReasonCode),
  providerPilotSupported: Schema.Boolean,
  contract: Schema.NullOr(ContinuityContract),
  workspace: Schema.NullOr(ContinuityWorkspaceInfo),
  lastDecisionId: Schema.NullOr(Schema.String),
  lastDecisionOutcome: Schema.NullOr(ContinuityDecisionOutcome),
  lastFeedbackVerdict: Schema.NullOr(ContinuityFeedbackVerdict),
  childCount: NonNegativeInt,
  pullRequestCount: NonNegativeInt,
});
export type ContinuityThreadItem = typeof ContinuityThreadItem.Type;

export const ContinuityCauseMetric = Schema.Struct({
  cause: ContinuityPrimaryCause,
  episodes: NonNegativeInt,
  mechanicalInterventions: NonNegativeInt,
  stalledMinutes: Schema.Number,
  predictedResumes: NonNegativeInt,
  admittedResumes: NonNegativeInt,
});
export type ContinuityCauseMetric = typeof ContinuityCauseMetric.Type;

export const ContinuityDecisionRecord = Schema.Struct({
  decisionId: TrimmedNonEmptyString,
  episodeId: TrimmedNonEmptyString,
  threadId: ThreadId,
  threadTitle: Schema.NullOr(Schema.String),
  contractId: Schema.NullOr(Schema.String),
  contractRevision: Schema.NullOr(PositiveInt),
  observedRunId: Schema.NullOr(RunId),
  causalKey: TrimmedNonEmptyString,
  policyVersion: TrimmedNonEmptyString,
  mode: ContinuityMode,
  destination: ContinuityDestination,
  primaryCause: ContinuityPrimaryCause,
  primaryReason: ContinuityReasonCode,
  secondaryReasons: Schema.Array(ContinuityReasonCode),
  ownerKind: ContinuityOwnerKind,
  outcome: ContinuityDecisionOutcome,
  admittedRunId: Schema.NullOr(RunId),
  attemptNumber: Schema.NullOr(PositiveInt),
  explanation: Schema.String,
  feedbackVerdict: Schema.NullOr(ContinuityFeedbackVerdict),
  feedbackNote: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ContinuityDecisionRecord = typeof ContinuityDecisionRecord.Type;

export const ContinuityUnboundAlert = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: AttentionItemKind,
  title: Schema.String,
  detail: Schema.String,
  severity: Schema.Literals(["info", "warn", "danger"]),
  createdAt: IsoDateTime,
});
export type ContinuityUnboundAlert = typeof ContinuityUnboundAlert.Type;

export const ContinuitySnapshotResult = Schema.Struct({
  policyVersion: TrimmedNonEmptyString,
  config: ThreadContinuityConfig,
  reconciledAt: IsoDateTime,
  partialCoverage: Schema.Boolean,
  partialCoverageReason: Schema.NullOr(Schema.String),
  activePilotCount: NonNegativeInt,
  items: Schema.Array(ContinuityThreadItem),
  unboundAlerts: Schema.Array(ContinuityUnboundAlert),
  causeMetrics: Schema.Array(ContinuityCauseMetric),
  openEpisodes: NonNegativeInt,
  indeterminateEpisodes: NonNegativeInt,
});
export type ContinuitySnapshotResult = typeof ContinuitySnapshotResult.Type;

export const ControlPlaneContinuitySnapshotInput = Schema.Struct({
  includeClosed: Schema.optionalKey(Schema.Boolean),
  threadId: Schema.optionalKey(ThreadId),
});
export type ControlPlaneContinuitySnapshotInput = typeof ControlPlaneContinuitySnapshotInput.Type;

export const ControlPlaneContinuityEvaluateInput = Schema.Struct({
  dryRun: Schema.optionalKey(Schema.Boolean),
  threadId: Schema.optionalKey(ThreadId),
});
export type ControlPlaneContinuityEvaluateInput = typeof ControlPlaneContinuityEvaluateInput.Type;

export const ControlPlaneContinuityEvaluateResult = Schema.Struct({
  evaluatedCount: NonNegativeInt,
  eligibleCount: NonNegativeInt,
  admittedCount: NonNegativeInt,
  recordedDecisions: NonNegativeInt,
  mode: ContinuityMode,
  dryRun: Schema.Boolean,
  reconciledAt: IsoDateTime,
});
export type ControlPlaneContinuityEvaluateResult = typeof ControlPlaneContinuityEvaluateResult.Type;

export const ControlPlaneContinuityContractUpsertInput = Schema.Struct({
  threadId: ThreadId,
  objective: TrimmedNonEmptyString,
  exitCriteria: TrimmedNonEmptyString,
  nextStep: TrimmedNonEmptyString,
  allowedAction: ContinuityAllowedAction,
  allowedPaths: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  requireIsolatedWorktree: Schema.optionalKey(Schema.Boolean),
  maxAutoResumes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
  ),
  maxExtraMinutes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60 })),
  ),
  maxCostUsd: Schema.optionalKey(Schema.NullOr(PositiveCostUsd)),
  expiresAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
});
export type ControlPlaneContinuityContractUpsertInput =
  typeof ControlPlaneContinuityContractUpsertInput.Type;

export const ControlPlaneContinuityContractRevokeInput = Schema.Struct({
  threadId: ThreadId,
  status: Schema.optionalKey(Schema.Literals(["active", "paused", "revoked", "completed"])),
});
export type ControlPlaneContinuityContractRevokeInput =
  typeof ControlPlaneContinuityContractRevokeInput.Type;

export const ControlPlaneContinuityAdmitOnceInput = Schema.Struct({
  threadId: ThreadId,
  expectedRunId: Schema.NullOr(RunId),
  dryRun: Schema.optionalKey(Schema.Boolean),
});
export type ControlPlaneContinuityAdmitOnceInput = typeof ControlPlaneContinuityAdmitOnceInput.Type;

export const ControlPlaneContinuityAdmitOnceResult = Schema.Struct({
  accepted: Schema.Boolean,
  outcome: ContinuityDecisionOutcome,
  reason: ContinuityReasonCode,
  explanation: Schema.String,
  decisionId: Schema.NullOr(Schema.String),
  admittedRunId: Schema.NullOr(RunId),
  reusedReceipt: Schema.Boolean,
});
export type ControlPlaneContinuityAdmitOnceResult =
  typeof ControlPlaneContinuityAdmitOnceResult.Type;

export const ControlPlaneContinuityAuditListInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
  limit: Schema.optionalKey(PositiveInt),
});
export type ControlPlaneContinuityAuditListInput = typeof ControlPlaneContinuityAuditListInput.Type;

export const ControlPlaneContinuityAuditListResult = Schema.Struct({
  decisions: Schema.Array(ContinuityDecisionRecord),
  causeMetrics: Schema.Array(ContinuityCauseMetric),
  openEpisodes: NonNegativeInt,
  indeterminateEpisodes: NonNegativeInt,
});
export type ControlPlaneContinuityAuditListResult =
  typeof ControlPlaneContinuityAuditListResult.Type;

export const ControlPlaneContinuityFeedbackInput = Schema.Struct({
  decisionId: TrimmedNonEmptyString,
  verdict: ContinuityFeedbackVerdict,
  note: Schema.optionalKey(Schema.String),
});
export type ControlPlaneContinuityFeedbackInput = typeof ControlPlaneContinuityFeedbackInput.Type;

export const ControlPlaneContinuityMcpStatusInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
});
export type ControlPlaneContinuityMcpStatusInput = typeof ControlPlaneContinuityMcpStatusInput.Type;

export const ControlPlaneContinuityMcpStatusResult = Schema.Struct({
  mode: ContinuityMode,
  paused: Schema.Boolean,
  activePilotCount: NonNegativeInt,
  partialCoverage: Schema.Boolean,
  reconciledAt: IsoDateTime,
  counts: Schema.Struct({
    canResume: NonNegativeInt,
    needsYou: NonNegativeInt,
    waiting: NonNegativeInt,
    running: NonNegativeInt,
    closed: NonNegativeInt,
  }),
  items: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      destination: ContinuityDestination,
      primaryCause: ContinuityPrimaryCause,
      primaryReason: ContinuityReasonCode,
      ownerKind: ContinuityOwnerKind,
      hasActiveContract: Schema.Boolean,
      canAutoAdmitInPilot: Schema.Boolean,
      pilotBlockReason: Schema.NullOr(ContinuityReasonCode),
    }),
  ),
});
export type ControlPlaneContinuityMcpStatusResult =
  typeof ControlPlaneContinuityMcpStatusResult.Type;
