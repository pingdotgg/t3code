import type { McpApprovalStatus } from "@t3tools/contracts";

export type McpApprovalFailureReason =
  | "expired"
  | "already_decided"
  | "not_approved"
  | "hash_mismatch"
  | "scope_revoked"
  | "already_executed"
  | "invalid_stored_params";

export type McpApprovalFsmState =
  | { readonly status: "pending"; readonly expiresAtMs: number; readonly actionHash: string }
  | { readonly status: "approved"; readonly expiresAtMs: number; readonly actionHash: string }
  | { readonly status: "denied" }
  | { readonly status: "expired" }
  | { readonly status: "refused_at_execution" }
  | { readonly status: "executed"; readonly executedAtMs: number };

export function isTerminalMcpApprovalStatus(status: McpApprovalStatus): boolean {
  return (
    status === "denied" ||
    status === "expired" ||
    status === "refused_at_execution" ||
    status === "executed"
  );
}

export function canTransitionMcpApprovalStatus(
  from: McpApprovalStatus,
  to: McpApprovalStatus,
): boolean {
  if (isTerminalMcpApprovalStatus(from)) return false;
  if (from === "pending") return to === "approved" || to === "denied" || to === "expired";
  if (from === "approved") {
    return to === "executed" || to === "refused_at_execution" || to === "expired";
  }
  return false;
}

export type McpApprovalDecisionResult =
  | { readonly ok: true; readonly nextStatus: "approved" | "denied" }
  | { readonly ok: false; readonly expire: boolean; readonly reason: McpApprovalFailureReason };

export function evaluateMcpApprovalDecision(input: {
  readonly status: McpApprovalStatus;
  readonly decision: "approve" | "deny";
  readonly nowMs: number;
  readonly expiresAtMs: number;
}): McpApprovalDecisionResult {
  if (input.status !== "pending") {
    return {
      ok: false,
      expire: false,
      reason: input.status === "expired" ? "expired" : "already_decided",
    };
  }
  if (input.nowMs > input.expiresAtMs) {
    return { ok: false, expire: true, reason: "expired" };
  }
  return {
    ok: true,
    nextStatus: input.decision === "approve" ? "approved" : "denied",
  };
}

export type McpExecutionClaimResult =
  | { readonly ok: true; readonly nextStatus: "executed" }
  | {
      readonly ok: false;
      readonly nextStatus: "expired" | "refused_at_execution" | null;
      readonly reason: McpApprovalFailureReason;
    };

export function evaluateMcpExecutionClaim(input: {
  readonly status: McpApprovalStatus;
  readonly executedAt: string | null;
  readonly nowMs: number;
  readonly expiresAtMs: number;
  readonly storedHashMatches: boolean;
  readonly expectedHashMatches: boolean;
  readonly scopeValid: boolean;
}): McpExecutionClaimResult {
  if (input.status === "executed" || input.executedAt !== null) {
    return { ok: false, nextStatus: null, reason: "already_executed" };
  }
  if (input.status !== "approved") {
    return {
      ok: false,
      nextStatus: null,
      reason: input.status === "expired" ? "expired" : "not_approved",
    };
  }
  if (input.nowMs > input.expiresAtMs) {
    return { ok: false, nextStatus: "expired", reason: "expired" };
  }
  if (!input.storedHashMatches || !input.expectedHashMatches) {
    return { ok: false, nextStatus: "refused_at_execution", reason: "hash_mismatch" };
  }
  if (!input.scopeValid) {
    return { ok: false, nextStatus: "refused_at_execution", reason: "scope_revoked" };
  }
  return { ok: true, nextStatus: "executed" };
}
