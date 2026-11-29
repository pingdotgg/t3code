import type { TrainingJobErrorCategory, TrainingJobStatus } from "@t3tools/contracts";

export type TrainingJobLifecycleState =
  | { readonly phase: "queued" }
  | { readonly phase: "draining_inference" }
  | { readonly phase: "preparing_dataset"; readonly startedAt: string }
  | { readonly phase: "training"; readonly startedAt: string; readonly pid: number | null }
  | { readonly phase: "fusing"; readonly startedAt: string }
  | { readonly phase: "completed"; readonly completedAt: string }
  | {
      readonly phase: "failed";
      readonly completedAt: string;
      readonly errorCategory: TrainingJobErrorCategory;
    }
  | { readonly phase: "cancelled"; readonly completedAt: string };

const TERMINAL_TRAINING_JOB_STATUSES: ReadonlySet<TrainingJobStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

const ALLOWED_TRAINING_JOB_TRANSITIONS: Readonly<
  Record<TrainingJobStatus, ReadonlySet<TrainingJobStatus>>
> = {
  queued: new Set(["draining_inference", "preparing_dataset", "failed", "cancelled"]),
  draining_inference: new Set(["preparing_dataset", "failed", "cancelled"]),
  preparing_dataset: new Set(["training", "failed", "cancelled"]),
  training: new Set(["fusing", "completed", "failed", "cancelled"]),
  fusing: new Set(["completed", "failed", "cancelled"]),
  completed: new Set(),
  failed: new Set(),
  cancelled: new Set(),
};

export function isTerminalTrainingJobStatus(status: TrainingJobStatus): boolean {
  return TERMINAL_TRAINING_JOB_STATUSES.has(status);
}

export function canTransitionTrainingJobStatus(
  from: TrainingJobStatus,
  to: TrainingJobStatus,
): boolean {
  return ALLOWED_TRAINING_JOB_TRANSITIONS[from].has(to);
}

/** Terminal training jobs are absorbing: neither status nor telemetry patches may mutate them. */
export function canUpdateTrainingJob(
  currentStatus: TrainingJobStatus,
  nextStatus: TrainingJobStatus | undefined,
): boolean {
  if (isTerminalTrainingJobStatus(currentStatus)) return false;
  if (nextStatus === undefined || nextStatus === currentStatus) return true;
  return canTransitionTrainingJobStatus(currentStatus, nextStatus);
}
