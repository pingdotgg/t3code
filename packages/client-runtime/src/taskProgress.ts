import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2PlanArtifact,
  OrchestrationV2PlanStep,
} from "@t3tools/contracts/orchestrationV2";
import { type M, msg } from "gt-i18n";
import { threadRunStatusIsActive, type ThreadStructure } from "./state/models.ts";

type TodoList = Extract<OrchestrationV2PlanArtifact, { kind: "todo_list" }>;

export function findLatestTaskList(projection: Pick<ThreadStructure, "runs" | "plans"> | null) {
  if (!projection?.plans.length) return null;

  // Snapshots order replacements within a run, but not runs. A newer empty or superseded
  // list must clear the old one even when paging brings the older plan back.
  const runs = new Map<RunId | null, ThreadStructure["runs"][number]>(
    projection.runs.map((run) => [run.id, run]),
  );
  let latest: TodoList | undefined;
  let ordinal = -1;
  for (const plan of projection.plans) {
    if (plan.kind !== "todo_list") continue;
    const next =
      runs.get(plan.reportedByRunId ?? plan.runId)?.ordinal ?? runs.get(plan.runId)?.ordinal ?? -1;
    if (next >= ordinal) {
      latest = plan;
      ordinal = next;
    }
  }
  if (!latest || latest.status === "superseded" || !latest.steps.length) return null;

  // A later turn can update an earlier run's list. Older servers omit the reporting run.
  const reporter = runs.get(latest.reportedByRunId ?? latest.runId);
  const live =
    latest.status !== "completed" &&
    (latest.reportedByRunId === undefined
      ? projection.runs.some((run) => threadRunStatusIsActive(run.status))
      : reporter !== undefined && threadRunStatusIsActive(reporter.status));
  const steps = live
    ? latest.steps
    : latest.steps.map((step) =>
        step.status === "running" ? { ...step, status: "pending" as const } : step,
      );
  const current =
    steps.find((step) => step.status === "running") ??
    steps.find((step) => step.status === "pending");
  const done = steps.filter((step) => step.status === "completed").length;
  const percent = current ? Math.min(99, Math.round((100 * done) / steps.length)) : 100;
  return { id: latest.id, steps, current, active: live && current !== undefined, done, percent };
}

export type TaskProgress = NonNullable<ReturnType<typeof findLatestTaskList>>;

export const taskTitle = msg("Tasks");

export function taskProgressLabels(
  progress: TaskProgress,
  expanded: boolean,
  showPercent: boolean,
  m: M,
) {
  const { done, steps, percent, current } = progress;
  const total = steps.length;
  return {
    title: m(taskTitle),
    summary: current?.text ?? m(msg("All done")),
    count: `${done}/${total}`,
    percentage: `${percent}%` as const,
    toggle: showPercent ? m(msg("Hide task percentage")) : m(msg("Show task percentage")),
    expand: expanded
      ? m(msg`Collapse tasks, ${{ done }} of ${{ total }} completed`)
      : m(msg`Expand tasks, ${{ done }} of ${{ total }} completed`),
  };
}

export const taskStepStatus = {
  pending: msg({ context: "task step that has not started" })`Pending`,
  running: msg("Running"),
  completed: msg("Completed"),
} satisfies Record<OrchestrationV2PlanStep["status"], unknown>;
