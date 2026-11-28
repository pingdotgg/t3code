import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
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
