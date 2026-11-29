import type {
  OrchestrationV2PlanStep,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadProjection,
  RunId,
} from "@t3tools/contracts";

type StepRun = Pick<
  OrchestrationV2ThreadProjection["runs"][number],
  "id" | "ordinal" | "startedAt"
>;
type TurnItem = OrchestrationV2ProjectedTurnItem["item"];
type TodoList = Extract<TurnItem, { type: "todo_list" }>;
type StepItem =
  | (Pick<TodoList, "type" | "id" | "runId" | "steps"> & Partial<Pick<TodoList, "nativeItemRef">>)
  | { readonly type: Exclude<TurnItem["type"], "todo_list"> };

export function deriveActiveSteps(
  entries: readonly { readonly item: StepItem }[],
  workingRunId: RunId | null,
  runs: readonly StepRun[],
) {
  const item = entries.findLast(
    ({ item }) =>
      item.type === "todo_list" &&
      (item.steps.length > 0 || item.nativeItemRef?.driver === "codey"),
  )?.item;
  if (item?.type !== "todo_list") return null;
  if (item.nativeItemRef?.driver === "codey") {
    const eligibleRunId = workingRunId ?? latestStartedRunId(runs);
    if (eligibleRunId !== null && item.runId !== eligibleRunId) return null;
  }
  return summarizeSteps(item.id, item.steps, workingRunId !== null && item.runId === workingRunId);
}

function latestStartedRunId(runs: readonly StepRun[]): RunId | null {
  let latest: StepRun | undefined;
  for (const run of runs) {
    if (run.startedAt !== null && (latest === undefined || run.ordinal > latest.ordinal)) {
      latest = run;
    }
  }
  return latest?.id ?? null;
}

// The latest complete TodoList artifact survives a bounded history window, even when its turn item
// is on an older page. Use the run ordinal, since plan IDs do not express chronology.
export function deriveThreadActiveSteps(
  projection: Pick<OrchestrationV2ThreadProjection, "plans" | "visibleTurnItems"> & {
    readonly thread: Pick<OrchestrationV2ThreadProjection["thread"], "id">;
    readonly runs: readonly StepRun[];
  },
  workingRunId: RunId | null,
) {
  if (projection.plans.length === 0) return null;
  const ordinals = new Map<RunId, number>();
  let latestStartedOrdinal = -1;
  for (const { id, ordinal, startedAt } of projection.runs) {
    ordinals.set(id, ordinal);
    if (startedAt !== null) latestStartedOrdinal = Math.max(latestStartedOrdinal, ordinal);
  }
  let latest:
    | Extract<OrchestrationV2ThreadProjection["plans"][number], { kind: "todo_list" }>
    | undefined;
  let latestOrdinal = workingRunId === null ? latestStartedOrdinal : -1;
  for (const plan of projection.plans) {
    if (
      plan.kind !== "todo_list" ||
      plan.threadId !== projection.thread.id ||
      plan.status === "superseded" ||
      plan.runId === null ||
      (workingRunId !== null && plan.runId !== workingRunId)
    )
      continue;
    const ordinal = ordinals.get(plan.runId);
    if (ordinal === undefined || ordinal < latestOrdinal) continue;
    latest = plan;
    latestOrdinal = ordinal;
  }
  if (!latest) return null;
  const planId = latest.id;
  const item = latest.detailInTurnItem
    ? projection.visibleTurnItems.findLast(
        ({ item }) =>
          item.type === "todo_list" &&
          item.planId === planId &&
          item.threadId === projection.thread.id,
      )?.item
    : undefined;
  if (latest.detailInTurnItem && item?.type !== "todo_list") return null;
  return summarizeSteps(
    planId,
    item?.type === "todo_list" ? item.steps : latest.steps,
    workingRunId !== null,
  );
}

function summarizeSteps<Id extends string>(
  id: Id,
  steps: readonly OrchestrationV2PlanStep[],
  isWorking: boolean,
) {
  const total = steps.length;
  if (total === 0) return null;
  const completedCount = steps.filter((step) => step.status === "completed").length;
  if (!isWorking && completedCount === total) return null;
  const activeStep =
    steps.find((step) => step.status === "running") ??
    steps.find((step) => step.status === "pending") ??
    steps.at(-1);
  const currentNumber =
    activeStep && activeStep.status !== "completed" ? Math.min(total, completedCount + 1) : total;
  return { id, steps, total, completedCount, activeStep, currentNumber, isWorking };
}
