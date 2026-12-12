import {
  OrchestrationV2PlanStep,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ThreadProjection,
  type RunId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/** apps/web TaskListPlan, as far as the details card reads it. */
export const TaskList = Schema.Struct({ steps: Schema.Array(OrchestrationV2PlanStep) });
export type TaskList = typeof TaskList.Type;

/**
 * apps/web findLatestTaskList. Snapshots do not load plans in run order, so the run ordinal decides
 * which list is newest.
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
  return latest === null || latest.steps.length === 0 ? null : { steps: latest.steps };
}
