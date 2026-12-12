import {
  formatVerificationTarget,
  taskWorkFingerprint,
  sameTaskStatus,
  type Task,
  type TaskVerificationState,
  type TaskVerificationSummary,
  type TaskVerificationTarget,
} from "@t3tools/tasks-contracts/v1";
import { msg } from "gt-react";

export type VerificationBannerTone = "verified" | "attention" | "failed" | "neutral";

export interface VerificationBadgePresentation {
  /** English from `msg()`; resolved through `useMessages()`. */
  readonly label: string;
  readonly tone: VerificationBannerTone;
}

const BADGE_BY_STATE: Readonly<
  Record<TaskVerificationState, VerificationBadgePresentation | null>
> = {
  "verified-human": { label: msg("Verified · Human"), tone: "verified" },
  "verified-independent": { label: msg("Verified · Independent review"), tone: "verified" },
  "verified-deterministic": { label: msg("Verified · Deterministic checks"), tone: "verified" },
  "needs-independent-review": { label: msg("Needs independent review"), tone: "attention" },
  "self-check-only": { label: msg("Self-check only"), tone: "attention" },
  "needs-human": { label: msg("Needs human decision"), tone: "attention" },
  failed: { label: msg("Verification failed"), tone: "failed" },
  stale: { label: msg("Verification stale"), tone: "attention" },
  "missing-evidence": { label: msg("Missing evidence"), tone: "attention" },
  "not-applicable": null,
};

export function verificationBadgePresentation(
  state: TaskVerificationState,
): VerificationBadgePresentation | null {
  return BADGE_BY_STATE[state];
}

/**
 * Target to bind a human review decision to: reuses the latest checked revision/artifact when
 * present and fresh (or explicitly checked), otherwise ties the decision to the exact current
 * task content revision.
 */
export function humanVerificationTarget(
  task: Pick<Task, "title" | "description" | "output">,
  summary: TaskVerificationSummary,
): TaskVerificationTarget {
  if (summary.latest !== null && !summary.stale) {
    return summary.latest.target;
  }
  return {
    kind: "task-output",
    ref: taskWorkFingerprint(task),
  };
}

export function verificationEvidenceLine(summary: TaskVerificationSummary): string | null {
  const { latest } = summary;
  if (latest === null) return null;
  if (latest.effectiveMode === "human-decision" && latest.target.kind === "task-output")
    return null;
  const parts: string[] = [formatVerificationTarget(latest.target)];
  if (latest.checkCounts.total > 0) {
    parts.push(
      latest.checkCounts.failed > 0
        ? `${latest.checkCounts.passed}/${latest.checkCounts.total} checks passed (${latest.checkCounts.failed} failed)`
        : `${latest.checkCounts.passed}/${latest.checkCounts.total} checks passed`,
    );
  }
  if (latest.risk === "risky") {
    parts.push("risky");
  }
  if (summary.hasSupportingDeterministicPass && latest.effectiveMode === "independent-review") {
    parts.push("deterministic checks passed");
  }
  return parts.join(" · ");
}

/** Whether inline human review controls (Approve & mark Done / Request changes) should show. */
export function showHumanReviewControls(input: {
  readonly status: string;
  readonly archivedAt: string | null;
  readonly running: boolean;
  readonly canMutate: boolean;
  readonly summary: TaskVerificationSummary;
}): boolean {
  if (!input.canMutate || input.running || input.archivedAt !== null) return false;
  if (sameTaskStatus(input.status, "Done") || sameTaskStatus(input.status, "Cancelled")) {
    return false;
  }
  return (
    input.summary.isReviewStatus ||
    input.summary.state === "needs-human" ||
    (input.summary.state === "failed" && input.summary.latest?.effectiveMode !== "human-decision")
  );
}
