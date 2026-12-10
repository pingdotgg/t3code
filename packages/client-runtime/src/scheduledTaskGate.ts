import {
  MAX_SCHEDULED_TASK_GATE_TIMEOUT_SECONDS,
  MIN_SCHEDULED_TASK_GATE_TIMEOUT_SECONDS,
  type ScheduledTask,
} from "@t3tools/contracts";

/**
 * Parses a scheduled task's gate timeout input.
 * Blank `gateScript` returns `null` without validating the hidden timeout field;
 * blank timeout returns `null` (server default); `undefined` indicates an invalid value.
 */
export function parseScheduledTaskGateTimeout(
  gateScript: string,
  gateTimeoutSeconds: string,
): number | null | undefined {
  if (gateScript.trim() === "") return null;
  const trimmed = gateTimeoutSeconds.trim();
  if (trimmed === "") return null;
  const seconds = Number(trimmed);
  return Number.isInteger(seconds) &&
    seconds >= MIN_SCHEDULED_TASK_GATE_TIMEOUT_SECONDS &&
    seconds <= MAX_SCHEDULED_TASK_GATE_TIMEOUT_SECONDS
    ? seconds
    : undefined;
}

type ScheduledTaskGateBadge =
  | { readonly kind: "failed"; readonly preview: string | null }
  | { readonly kind: "triggered" }
  | { readonly kind: "skipped"; readonly skippedCount: number }
  | { readonly kind: "active" };

/**
 * Derives gate badge state from `lastGateOutcome` so a historical skip count never hides
 * a more recent `"triggered"` or `"failed"` outcome.
 */
export function selectScheduledTaskGateBadge(
  task: Pick<
    ScheduledTask,
    "gateScript" | "lastGateOutcome" | "lastGateOutputPreview" | "gateSkippedCount"
  >,
): ScheduledTaskGateBadge | null {
  if (!task.gateScript) return null;
  if (task.lastGateOutcome === "failed") {
    const preview = task.lastGateOutputPreview?.trim() || null;
    return { kind: "failed", preview };
  }
  if (task.lastGateOutcome === "triggered") {
    return { kind: "triggered" };
  }
  if (task.lastGateOutcome === "skipped") {
    return { kind: "skipped", skippedCount: Math.max(1, task.gateSkippedCount ?? 0) };
  }
  const skipped = task.gateSkippedCount ?? 0;
  if (skipped > 0) {
    return { kind: "skipped", skippedCount: skipped };
  }
  return { kind: "active" };
}
