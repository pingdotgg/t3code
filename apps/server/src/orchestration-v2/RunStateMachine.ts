import type { OrchestrationV2Run } from "@t3tools/contracts";

export type OrchestrationV2RunStatus = OrchestrationV2Run["status"];
type RunCompletedAt = NonNullable<OrchestrationV2Run["completedAt"]>;

export type OrchestrationV2RunLifecycleState =
  | { readonly status: "queued"; readonly queuePosition: number }
  | {
      readonly status: "preparing" | "starting" | "running" | "waiting";
      readonly queuePosition: null;
      readonly completedAt: null;
    }
  | {
      readonly status: "completed" | "failed" | "interrupted" | "cancelled" | "rolled_back";
      readonly queuePosition: null;
      readonly completedAt: RunCompletedAt;
    };

const TERMINAL_RUN_STATUSES: ReadonlySet<OrchestrationV2RunStatus> = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

const ALLOWED_RUN_TRANSITIONS: Readonly<
  Record<OrchestrationV2RunStatus, ReadonlySet<OrchestrationV2RunStatus>>
> = {
  queued: new Set(["preparing", "starting", "running", "failed", "cancelled"]),
  preparing: new Set([
    "starting",
    "running",
    "waiting",
    "completed",
    "failed",
    "interrupted",
    "cancelled",
  ]),
  starting: new Set(["running", "waiting", "completed", "failed", "interrupted", "cancelled"]),
  running: new Set(["waiting", "completed", "failed", "interrupted", "cancelled", "rolled_back"]),
  waiting: new Set([
    "running",
    "starting",
    "completed",
    "failed",
    "interrupted",
    "cancelled",
    "rolled_back",
  ]),
  completed: new Set(["rolled_back"]),
  failed: new Set(["rolled_back"]),
  interrupted: new Set(["rolled_back"]),
  cancelled: new Set(["rolled_back"]),
  rolled_back: new Set(),
};

export function isTerminalRunStatus(status: OrchestrationV2RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.has(status);
}

export function canTransitionRunStatus(
  from: OrchestrationV2RunStatus,
  to: OrchestrationV2RunStatus,
): boolean {
  return ALLOWED_RUN_TRANSITIONS[from].has(to);
}

export function checkRunInvariants(
  run: Pick<OrchestrationV2Run, "status" | "queuePosition" | "completedAt">,
): string | undefined {
  if (run.status === "queued" && run.queuePosition === null) return "queued-requires-position";
  if (run.status !== "queued" && run.queuePosition !== null) return "non-queued-clears-position";
  if (isTerminalRunStatus(run.status) && run.completedAt === null) {
    return "terminal-requires-completedAt";
  }
  if (!isTerminalRunStatus(run.status) && run.completedAt !== null) {
    return "active-forbids-completedAt";
  }
  return undefined;
}

export type RunTransitionPatch =
  | { readonly status: "preparing" | "starting" | "running" | "waiting" }
  | {
      readonly status: "completed" | "failed" | "interrupted" | "cancelled" | "rolled_back";
      readonly completedAt: RunCompletedAt;
    };

/** Produces a canonical run record for a valid status transition, clearing `queuePosition` on exit from `queued`. */
export function transitionRun(
  run: OrchestrationV2Run,
  patch: RunTransitionPatch,
): OrchestrationV2Run {
  if (run.status !== patch.status && !canTransitionRunStatus(run.status, patch.status)) {
    throw new Error(
      `Illegal OrchestrationV2Run status transition: ${run.status} -> ${patch.status}`,
    );
  }
  if (
    patch.status === "completed" ||
    patch.status === "failed" ||
    patch.status === "interrupted" ||
    patch.status === "cancelled" ||
    patch.status === "rolled_back"
  ) {
    return {
      ...run,
      status: patch.status,
      queuePosition: null,
      completedAt: patch.completedAt,
    };
  }
  return {
    ...run,
    status: patch.status,
    queuePosition: null,
    completedAt: null,
  };
}
