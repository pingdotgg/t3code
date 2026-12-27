// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import * as DateTime from "effect/DateTime";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { PullRequestCheckStatus } from "@t3tools/contracts/pullRequest";
import {
  PULL_REQUEST_AUTO_FIX_MAX_ATTEMPTS,
  type PullRequestAutoFixState,
} from "@t3tools/contracts/threadPullRequest";

export const initialAutoFix: PullRequestAutoFixState = {
  status: "watching",
  attempts: 0,
  lastHandledHeadSha: null,
  dispatchedAt: null,
};

export function canAutoFix(shell: OrchestrationV2ThreadShell | null) {
  return (
    shell !== null &&
    shell.archivedAt === null &&
    shell.settledAt === null &&
    shell.settledOverride !== "settled" &&
    shell.interactionMode !== "plan" &&
    shell.activeRunId === null &&
    !shell.activityRunStatus &&
    !shell.handoffBlocked &&
    !shell.pendingRuntimeRequest &&
    !shell.hasActionableProposedPlan &&
    !shell.runningSubagentCount &&
    !shell.pendingGuestMessageCount
  );
}

export function decidePullRequestAutoFix(input: {
  state: PullRequestAutoFixState;
  headSha: string | undefined;
  checks: ReadonlyArray<{ status: PullRequestCheckStatus }>;
  busy: boolean;
  completedAt: number | null;
  now: number;
  checkoutMatches: boolean;
}): PullRequestAutoFixState {
  const { state, checks, headSha } = input;
  if (!headSha || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(headSha)) return state;
  const settled =
    checks.length > 0 &&
    checks.every((c) => c.status !== "pending" && c.status !== "action-required");
  const failed = checks.some((c) => c.status === "failure" || c.status === "cancelled");
  if (settled && !failed && checks.some((c) => c.status === "success"))
    return state.attempts ? initialAutoFix : state;
  if (input.busy || state.status === "no-push" || state.status === "attempt-limit") return state;
  if (headSha === state.lastHandledHeadSha) {
    // Hosts can still return the previous head on the first poll after a push.
    return state.status === "fixing" &&
      input.completedAt !== null &&
      state.dispatchedAt &&
      input.completedAt >= Date.parse(state.dispatchedAt) &&
      input.now - input.completedAt > 60000
      ? { ...state, status: "no-push" }
      : state;
  }
  if (!settled || !failed)
    return state.status === "fixing" ? { ...state, status: "watching" } : state;
  if (state.attempts >= PULL_REQUEST_AUTO_FIX_MAX_ATTEMPTS)
    return { ...state, status: "attempt-limit" };
  if (!input.checkoutMatches) return state;
  return {
    status: "fixing",
    attempts: state.attempts + 1,
    lastHandledHeadSha: headSha,
    dispatchedAt: DateTime.formatIso(DateTime.makeUnsafe(input.now)),
  };
}

export function cleanMatchingCheckout(status: string, branch: string, sha: string) {
  const lines = status.trimEnd().split("\n");
  return (
    lines.includes("# branch.oid " + sha) &&
    lines.includes("# branch.head " + branch) &&
    lines.every((line) => line.startsWith("# "))
  );
}
