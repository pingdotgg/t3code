import {
  OrchestrationV2PlanStep,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2RunStatus,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { type RunId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

/** apps/web TaskListPlan, as far as the details card reads it. */
export const TaskList = Schema.Struct({ steps: Schema.Array(OrchestrationV2PlanStep) });
export type TaskList = typeof TaskList.Type;

const LIVE_RUN_STATUSES = new Set<OrchestrationV2RunStatus>([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

/**
 * apps/web findLatestTaskList. Snapshots do not load plans in run order, so the run ordinal decides
 * which list is newest. The server never closes a todo list when its run ends, so a step of an
 * ended run that was still running shows as not started. Lists from older servers do not name the
 * run that reported them, so they count as live while any run is.
 */
export function findLatestTaskList(projection: OrchestrationV2ThreadProjection): TaskList | null {
  const runOrdinals = new Map<RunId | null, number>(
    projection.runs.map((run) => [run.id, run.ordinal]),
  );
  let latest: Extract<OrchestrationV2PlanArtifact, { readonly kind: "todo_list" }> | null = null;
  for (const plan of projection.plans) {
    if (plan.kind !== "todo_list" || plan.status === "superseded") continue;
    if (
      latest === null ||
      (runOrdinals.get(plan.runId) ?? -1) >= (runOrdinals.get(latest.runId) ?? -1)
    ) {
      latest = plan;
    }
  }
  if (latest === null || latest.steps.length === 0) return null;
  const isLive = (run: { readonly status: OrchestrationV2RunStatus }) =>
    LIVE_RUN_STATUSES.has(run.status);
  const reporterId = latest.reportedByRunId ?? latest.runId;
  const reporter = projection.runs.find((run) => run.id === reporterId);
  if (reporter === undefined || isLive(reporter)) return { steps: latest.steps };
  if (latest.reportedByRunId === undefined && projection.runs.some(isLive)) {
    return { steps: latest.steps };
  }
  return {
    steps: latest.steps.map((step) =>
      step.status === "running" ? { ...step, status: "pending" } : step,
    ),
  };
}
