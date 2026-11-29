import type { OrchestrationV2PlanStep } from "@t3tools/contracts";

export const CODEY_TASK_LIST_TOOL = "update_plan";
export const CODEY_TASK_LIST_SOURCE = "builtin:codey-task-list";
export const CODEY_TASK_LIST_SOURCE_FIELD = "y3CodeyTaskListSource";
export const CODEY_TASK_LIST_ENV = "T3_CODEY_TASK_LIST";

const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const plain = (value: unknown, max: number): value is string =>
  typeof value === "string" &&
  value.length <= max &&
  value.trim().length > 0 &&
  !controls.test(value);

export function parseCodeyTaskList(details: unknown, native: boolean) {
  if (
    !isRecord(details) ||
    (!native && details[CODEY_TASK_LIST_SOURCE_FIELD] !== CODEY_TASK_LIST_SOURCE)
  ) {
    return undefined;
  }
  const snapshot = details["codeyTaskList"];
  if (!isRecord(snapshot) || snapshot["version"] !== 1) return undefined;
  const plan = snapshot["plan"];
  const explanation = snapshot["explanation"];
  if (
    !Array.isArray(plan) ||
    plan.length > 16 ||
    (explanation !== undefined && !plain(explanation, 300))
  ) {
    return undefined;
  }
  const steps: OrchestrationV2PlanStep[] = [];
  let running = false;
  for (const entry of plan) {
    if (!isRecord(entry)) return undefined;
    const step = entry["step"];
    const status = entry["status"];
    if (
      !plain(step, 160) ||
      (status !== "pending" && status !== "in_progress" && status !== "completed")
    ) {
      return undefined;
    }
    if (status === "in_progress") {
      if (running) return undefined;
      running = true;
    }
    steps.push({
      id: `step-${steps.length + 1}`,
      text: step.trim(),
      status: status === "in_progress" ? "running" : status,
    });
  }
  return { steps, ...(explanation === undefined ? {} : { explanation: explanation.trim() }) };
}
