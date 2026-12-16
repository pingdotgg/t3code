import {
  type AgentProfileId,
  type AgentProfileToolGroup,
  type AgentSandboxProfile,
  EnvironmentId,
  type McpAuditRecord,
  type McpPolicyConfig,
  type McpPolicyEffect,
  type McpPolicyRule,
  type RuntimeMode,
  type StretchInitiator,
} from "@t3tools/contracts";
import { HTML_RENDER_TOOL_NAME } from "@t3tools/shared/htmlRender";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

export function toolGroupForMcpTool(toolName: string): AgentProfileToolGroup {
  if (toolName.startsWith("memory_")) return "memory";
  if (
    toolName.startsWith("preview_") ||
    toolName.startsWith("mn_preview_") ||
    toolName.startsWith("t3_preview_") ||
    toolName === "html_preview" ||
    toolName === HTML_RENDER_TOOL_NAME
  ) {
    return "preview";
  }
  if (toolName.startsWith("device_")) return "device";
  if (
    toolName.startsWith("worktree_") ||
    toolName.startsWith("mn_worktree_") ||
    toolName.startsWith("t3_worktree_") ||
    toolName.startsWith("mn_vcs_") ||
    toolName.startsWith("t3_vcs_")
  ) {
    return "worktree";
  }
  if (
    toolName.startsWith("mn_project_") ||
    toolName.startsWith("t3_project_") ||
    toolName.startsWith("project_") ||
    toolName.startsWith("mn_workspace_") ||
    toolName.startsWith("t3_workspace_")
  ) {
    return "project";
  }
  if (toolName.includes("attachment")) return "attachment";
  if (
    toolName.startsWith("mn_thread_") ||
    toolName.startsWith("t3_thread_") ||
    toolName.startsWith("thread_")
  )
    return "thread";
  if (
    toolName.startsWith("mn_workflow") ||
    toolName.startsWith("t3_workflow") ||
    toolName.startsWith("workflow_")
  )
    return "workflow";
  if (toolName.startsWith("training_")) return "training";
  if (
    toolName === "send_to_user" ||
    toolName.startsWith("mn_message") ||
    toolName.startsWith("t3_message")
  )
    return "message";
  if (
    toolName.startsWith("pr_") ||
    toolName.startsWith("pull_request") ||
    toolName.includes("pull_request") ||
    toolName.startsWith("ci_")
  ) {
    return "pullRequests";
  }
  if (
    toolName.startsWith("mn_issue_") ||
    toolName.startsWith("t3_issue_") ||
    toolName.startsWith("issue_") ||
    toolName.includes("_issue") ||
    toolName.includes("issues")
  ) {
    return "issues";
  }
  return "orchestrator";
}

export function isSandboxedPolicyContext(input: {
  readonly sandboxProfile?: AgentSandboxProfile | null | undefined;
  readonly runtimeMode?: RuntimeMode | null | undefined;
}): boolean {
  if (
    input.sandboxProfile === "workspace-isolated" ||
    input.sandboxProfile === "workspace-network"
  ) {
    return true;
  }
  return (
    input.runtimeMode !== undefined &&
    input.runtimeMode !== null &&
    input.runtimeMode !== "full-access"
  );
}

export interface McpPolicyContext {
  readonly toolName: string;
  readonly toolGroup: AgentProfileToolGroup | string;
  readonly externalServer: boolean;
  readonly agentProfileId: AgentProfileId | null;
  readonly initiator: StretchInitiator;
  readonly runtimeMode: RuntimeMode;
  readonly sandboxed: boolean;
  readonly environmentId: EnvironmentId;
}

export interface McpPolicyEvaluation {
  readonly decision: McpPolicyEffect;
  readonly effectiveAction: McpPolicyEffect;
  readonly wouldHaveBeen: McpPolicyEffect;
  readonly dryRun: boolean;
  readonly matchedRuleId: string | null;
  readonly reason: string;
}

export interface McpPolicyWhatIfEntry {
  readonly auditId: string;
  readonly attemptId: string;
  readonly toolName: string;
  readonly previousDecision: McpPolicyEffect;
  readonly newDecision: McpPolicyEffect;
  readonly matchedRuleId: string | null;
  readonly wouldChange: boolean;
  readonly reason: string;
}

export interface McpPolicyWhatIfDefaults {
  readonly environmentId?: EnvironmentId;
  readonly runtimeMode?: RuntimeMode;
  readonly sandboxed?: boolean;
}

const UNATTENDED_INITIATORS: ReadonlySet<StretchInitiator> = new Set([
  "scheduled",
  "workflow",
  "delegated",
  "peer",
  "outside_client",
]);

/** Bot mutation tools that always require server-verified human consent unless explicitly allowed. */
export const MANDATORY_CONSENT_MUTATIONS: ReadonlySet<string> = new Set([
  "bot_create",
  "bot_update",
]);

const HIGH_IMPACT_MUTATIONS: ReadonlySet<string> = new Set([
  "pull_request_merge",
  "delete_scheduled_task",
  "mn_thread_move_workspace",
  "mn_thread_checkpoint_rollback",
  "mn_vcs_worktree",
  "mn_project_create_from_thread",
  "bot_create",
  "bot_update",
]);

const VALID_EFFECTS: ReadonlySet<string> = new Set(["allow", "ask", "deny"]);
const VALID_GLOB_PATTERN = /^[a-zA-Z0-9_.:/*-]+$/;
const MAX_PATTERN_LENGTH = 256;
const MAX_WILDCARDS = 16;

function compileGlobPattern(pattern: unknown): RegExp {
  if (typeof pattern !== "string") {
    throw new Error("Tool pattern must be a string.");
  }
  const trimmed = pattern.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PATTERN_LENGTH) {
    throw new Error("Tool pattern length is out of bounds.");
  }
  if (!VALID_GLOB_PATTERN.test(trimmed)) {
    throw new Error("Tool pattern contains invalid characters.");
  }
  let wildcardCount = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === "*") wildcardCount += 1;
  }
  if (wildcardCount > MAX_WILDCARDS) {
    throw new Error("Tool pattern has too many wildcards.");
  }
  const escaped = trimmed.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

function validateAndCompileRule(rule: McpPolicyRule): {
  readonly rule: McpPolicyRule;
  readonly regex: RegExp;
} {
  if (rule === null || typeof rule !== "object") {
    throw new Error("Policy rule must be an object.");
  }
  if (typeof rule.id !== "string" || rule.id.trim().length === 0) {
    throw new Error("Policy rule id is required.");
  }
  if (!VALID_EFFECTS.has(rule.effect)) {
    throw new Error("Policy rule effect is invalid.");
  }
  return {
    rule,
    regex: compileGlobPattern(rule.toolPattern),
  };
}

function ruleMatchesContext(
  rule: McpPolicyRule,
  regex: RegExp,
  context: McpPolicyContext,
): boolean {
  if (!regex.test(context.toolName)) return false;
  if (
    rule.agentProfileIds !== undefined &&
    (context.agentProfileId === null || !rule.agentProfileIds.includes(context.agentProfileId))
  ) {
    return false;
  }
  if (rule.initiators !== undefined && !rule.initiators.includes(context.initiator)) {
    return false;
  }
  if (rule.sandboxed !== undefined && rule.sandboxed !== context.sandboxed) {
    return false;
  }
  if (rule.externalServer !== undefined && rule.externalServer !== context.externalServer) {
    return false;
  }
  if (rule.environmentIds !== undefined && !rule.environmentIds.includes(context.environmentId)) {
    return false;
  }
  return true;
}

function finalizeDecision(
  mode: McpPolicyConfig["mode"],
  decision: McpPolicyEffect,
  matchedRuleId: string | null,
  reason: string,
): McpPolicyEvaluation {
  const dryRun = mode === "dry-run";
  return {
    decision,
    effectiveAction: dryRun ? "allow" : decision,
    wouldHaveBeen: decision,
    dryRun,
    matchedRuleId,
    reason,
  };
}

function evaluatePolicy(config: McpPolicyConfig, context: McpPolicyContext): McpPolicyEvaluation {
  const dryRun = config?.mode === "dry-run";
  try {
    if (
      config === null ||
      typeof config !== "object" ||
      (config.mode !== "enforce" && config.mode !== "dry-run") ||
      !Array.isArray(config.rules)
    ) {
      throw new Error("Invalid policy config.");
    }

    // Validate every rule upfront so a malformed rule always fails closed even if unmatched.
    const compiledRules = config.rules.map(validateAndCompileRule);

    const matchedDenies: Array<McpPolicyRule> = [];
    const matchedAsks: Array<McpPolicyRule> = [];
    const matchedAllows: Array<McpPolicyRule> = [];

    for (const { rule, regex } of compiledRules) {
      if (!ruleMatchesContext(rule, regex, context)) continue;
      if (rule.effect === "deny") matchedDenies.push(rule);
      else if (rule.effect === "ask") matchedAsks.push(rule);
      else matchedAllows.push(rule);
    }

    // 1. Deny always wins (configured deny, then built-in self-spawn deny).
    const firstDeny = matchedDenies[0];
    if (firstDeny !== undefined) {
      return finalizeDecision(
        config.mode,
        "deny",
        firstDeny.id,
        firstDeny.reason ?? `Denied by rule ${firstDeny.id}`,
      );
    }

    if (context.toolName === "schedule_task" && context.initiator === "scheduled") {
      return finalizeDecision(
        config.mode,
        "deny",
        "builtin:deny-scheduled-self-spawn",
        "Scheduled tasks cannot call schedule_task (prevents self-spawning loops).",
      );
    }

    // 2. Configured Ask beats Configured Allow.
    const firstAsk = matchedAsks[0];
    if (firstAsk !== undefined) {
      return finalizeDecision(
        config.mode,
        "ask",
        firstAsk.id,
        firstAsk.reason ?? `Approval required by rule ${firstAsk.id}`,
      );
    }

    // 3. Configured Allow overrides built-in Ask baselines (never Deny).
    const firstAllow = matchedAllows[0];
    if (firstAllow !== undefined) {
      return finalizeDecision(
        config.mode,
        "allow",
        firstAllow.id,
        firstAllow.reason ?? `Allowed by rule ${firstAllow.id}`,
      );
    }

    // 4. Built-in Ask safety baselines.
    if (MANDATORY_CONSENT_MUTATIONS.has(context.toolName)) {
      return finalizeDecision(
        config.mode,
        "ask",
        "builtin:ask-bot-mutation",
        "Bot creation and modification via MCP require server-verified human approval.",
      );
    }

    if (context.externalServer && UNATTENDED_INITIATORS.has(context.initiator)) {
      return finalizeDecision(
        config.mode,
        "ask",
        "builtin:ask-external-unattended",
        "External MCP server tools default to ask for unattended initiators.",
      );
    }

    if (
      HIGH_IMPACT_MUTATIONS.has(context.toolName) &&
      UNATTENDED_INITIATORS.has(context.initiator)
    ) {
      return finalizeDecision(
        config.mode,
        "ask",
        "builtin:ask-high-impact-unattended",
        "High-impact mutations default to ask for unattended initiators.",
      );
    }

    return finalizeDecision(config.mode, "allow", null, "default_allow");
  } catch {
    return {
      decision: "deny",
      effectiveAction: "deny",
      wouldHaveBeen: "deny",
      dryRun,
      matchedRuleId: null,
      reason: "malformed_policy_fail_closed",
    };
  }
}

function whatIfReplay(
  config: McpPolicyConfig,
  auditRecords: ReadonlyArray<McpAuditRecord>,
  defaults?: McpPolicyWhatIfDefaults,
): ReadonlyArray<McpPolicyWhatIfEntry> {
  const defaultEnvId = defaults?.environmentId ?? EnvironmentId.make("local");
  const defaultRuntimeMode = defaults?.runtimeMode ?? "approval-required";
  const defaultSandboxed = defaults?.sandboxed ?? false;

  return auditRecords.map((record) => {
    const evaluated = evaluatePolicy(config, {
      toolName: record.toolName,
      toolGroup: "unknown",
      externalServer: record.externalServer,
      agentProfileId: record.agentProfileId,
      initiator: record.initiator,
      runtimeMode: defaultRuntimeMode,
      sandboxed: defaultSandboxed,
      environmentId: defaultEnvId,
    });

    return {
      auditId: record.auditId,
      attemptId: record.attemptId,
      toolName: record.toolName,
      previousDecision: record.decision,
      newDecision: evaluated.decision,
      matchedRuleId: evaluated.matchedRuleId,
      wouldChange: evaluated.decision !== record.decision,
      reason: evaluated.reason,
    };
  });
}

export class McpPolicyService extends Context.Service<
  McpPolicyService,
  {
    readonly evaluatePolicy: (
      config: McpPolicyConfig,
      context: McpPolicyContext,
    ) => McpPolicyEvaluation;
    readonly whatIfReplay: (
      config: McpPolicyConfig,
      auditRecords: ReadonlyArray<McpAuditRecord>,
      defaults?: McpPolicyWhatIfDefaults,
    ) => ReadonlyArray<McpPolicyWhatIfEntry>;
  }
>()("t3/mcpGovernance/McpPolicyService") {}

export const layer = Layer.succeed(
  McpPolicyService,
  McpPolicyService.of({
    evaluatePolicy,
    whatIfReplay,
  }),
);
