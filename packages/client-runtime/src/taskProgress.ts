import type { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2PlanArtifact,
  OrchestrationV2PlanStep,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { ClientSettings } from "@t3tools/contracts/settings";
import * as Hash from "effect/Hash";
import { type M, msg } from "gt-i18n";
import { threadRunStatusIsActive, type ThreadStructure } from "./state/models.ts";
import { formatSubagentDisplayTitle } from "./state/subagentDisplay.ts";
import { promptTitle } from "./state/subagentRuntime.ts";

type TodoList = Extract<OrchestrationV2PlanArtifact, { kind: "todo_list" }>;

function taskAgents(plan: TodoList, agents: readonly OrchestrationV2Subagent[]) {
  const byId = new Map<string, OrchestrationV2Subagent | null>();
  const requested = new Set(plan.steps.flatMap((step) => (step.agentId ? [step.agentId] : [])));
  if (!requested.size) return byId;
  const add = (key: string | undefined | null, agent: OrchestrationV2Subagent) => {
    if (!key || !requested.has(key)) return;
    const previous = byId.get(key);
    // Several calls to the same child can share a session ID.
    const sameChild =
      agent.childThreadId !== null && previous?.childThreadId === agent.childThreadId;
    byId.set(key, previous === undefined || previous === agent || sameChild ? agent : null);
  };
  for (const agent of agents) {
    if (agent.threadId !== plan.threadId) continue;
    add(agent.id, agent);
    add(agent.childThreadId, agent);
    // A native ID or path can be reused in another turn.
    if (agent.origin !== "provider_native" || agent.runId !== (plan.reportedByRunId ?? plan.runId))
      continue;
    add(agent.nativeAgentId, agent);
    add(agent.nativeTaskRef?.nativeId, agent);
    if (agent.title?.startsWith("/root/")) add(agent.title, agent);
  }
  return byId;
}

function taskPercent(step: OrchestrationV2PlanStep) {
  return step.status === "completed"
    ? 100
    : (step.percent ?? (step.status === "pending" ? 0 : undefined));
}

function overallPercent(values: readonly (number | undefined)[]) {
  const total = values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  return total === 100 * values.length ? 100 : Math.min(99, Math.round(total / values.length));
}

export function findLatestTaskList(
  projection: Pick<ThreadStructure, "runs" | "plans" | "subagents"> | null,
) {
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
  const agents = taskAgents(latest, projection.subagents);
  const percent = overallPercent(steps.map(taskPercent));
  return {
    id: latest.id,
    threadId: latest.threadId,
    runId: latest.reportedByRunId ?? latest.runId,
    agents,
    steps,
    current,
    active: live && current !== undefined,
    done,
    percent,
  };
}

export type TaskProgress = NonNullable<ReturnType<typeof findLatestTaskList>>;

export const taskTitle = msg("Tasks");
export const taskPercentageHint = msg(
  "Enter a percentage from 0 to 100. Leave blank to follow the agent.",
);
type Overrides = ClientSettings["taskPercentageOverrides"];

/** Blank clears the local override. Invalid input must never clear a previously valid value. */
export function parseTaskPercentage(input: string) {
  const value = input.trim();
  if (!value) return null;
  return /^(?:100|[1-9]?\d)%?$/.test(value) ? Number.parseInt(value, 10) : undefined;
}

export function setTaskPercentage(overrides: Overrides = {}, key: string, value: number | null) {
  const remaining = Object.entries(overrides).filter(([id]) => id !== key);
  if (value !== null) remaining.push([key, value]);
  return Object.fromEntries(remaining.slice(-100));
}

export function taskProgressLabels(
  progress: TaskProgress,
  expanded: boolean,
  showPercent: boolean,
  m: M,
  environmentId: EnvironmentId,
  overrides: Overrides = {},
  showCompleted = false,
) {
  const { done, steps, current } = progress;
  const total = steps.length;
  const rows = steps.map((step) => {
    // Providers often recycle positional IDs. Neither a new task nor a new report may
    // inherit a manual edit. Keep task text out of preferences.
    const key = JSON.stringify([
      environmentId,
      progress.threadId,
      progress.runId,
      progress.id,
      step.id,
      Hash.string(step.text),
      step.status,
      step.percent,
      step.agentId,
    ]);
    const manual = step.status !== "completed" ? overrides[key] : undefined;
    const reported = taskPercent(step);
    const value = manual ?? reported;
    const agent = step.agentId ? progress.agents.get(step.agentId) : null;
    return {
      step,
      key,
      reported,
      value,
      manual,
      percentage: value === undefined ? "…%" : `${value}%`,
      agent: agent
        ? {
            source: agent,
            title: formatSubagentDisplayTitle(
              agent.title?.trim() ||
                agent.remoteChild?.title ||
                promptTitle(agent.prompt.trim()) ||
                m(msg("Subagent")),
            ),
          }
        : null,
    };
  });
  const percent = rows.some((row) => row.manual !== undefined)
    ? overallPercent(rows.map((row) => row.value))
    : progress.percent;
  const currentRow = rows.find((row) => row.step === current);
  return {
    rows,
    visibleRows:
      showCompleted || !done ? rows : rows.filter(({ step }) => step.status !== "completed"),
    completedLabel: `${m(msg("Completed"))} (${done})`,
    percent,
    currentPercent:
      showPercent && !expanded && currentRow?.value !== undefined ? currentRow.percentage : null,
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

export type TaskRow = ReturnType<typeof taskProgressLabels>["rows"][number];

export const taskStepStatus = {
  pending: msg({ context: "task step that has not started" })`Pending`,
  running: msg("Running"),
  completed: msg("Completed"),
} satisfies Record<OrchestrationV2PlanStep["status"], unknown>;
