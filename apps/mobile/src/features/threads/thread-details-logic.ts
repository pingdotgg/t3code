import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import {
  EDITORS,
  type DiscoveredLocalServer,
  type EditorId,
  type OrchestrationV2PlanArtifact,
  type ProviderInstanceId,
  type RunId,
  type ScheduledTask,
  type ServerProvider,
  type ThreadId,
  type UsageLimitSourceSnapshots,
  type UsageLimitsReport,
} from "@t3tools/contracts";
import { collectProviderUsageLimits } from "@t3tools/shared/usageLimits";

export type TaskListPlan = Extract<OrchestrationV2PlanArtifact, { readonly kind: "todo_list" }>;

const EDITOR_LABELS = new Map<EditorId, string>(EDITORS.map((editor) => [editor.id, editor.label]));

/** Snapshots do not load plans in run order, so the run ordinal decides which list is newest. */
export function findLatestTaskList(projection: ThreadStructure | null): TaskListPlan | null {
  if (projection === null) return null;
  const runOrdinals = new Map<RunId | null, number>(
    projection.runs.map((run) => [run.id, run.ordinal]),
  );
  let latest: TaskListPlan | null = null;
  for (const plan of projection.plans) {
    if (plan.kind !== "todo_list" || plan.status === "superseded") continue;
    if (
      latest === null ||
      (runOrdinals.get(plan.runId) ?? -1) >= (runOrdinals.get(latest.runId) ?? -1)
    ) {
      latest = plan;
    }
  }
  return latest === null || latest.steps.length === 0 ? null : latest;
}

export function formatContextWindowTokens(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return "0";
  }
  if (value < 1_000) {
    return `${Math.round(value)}`;
  }
  if (value < 10_000) {
    return `${Math.round(value / 100) / 10}k`;
  }
  if (value < 999_500) {
    return `${Math.round(value / 1_000)}k`;
  }
  return `${Math.round(value / 100_000) / 10}m`;
}

export function formatBytesCompact(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "0 B";
  if (Math.round(value) < 1_024) return `${Math.round(value)} B`;
  const units = ["KB", "MB", "GB", "TB"] as const;
  let next = value / 1_024;
  let unitIndex = 0;
  while (next >= 1_024 && unitIndex < units.length - 1) {
    next /= 1_024;
    unitIndex += 1;
  }
  const digits = next < 10 ? 2 : next < 100 ? 1 : 0;
  return `${next.toFixed(digits)} ${units[unitIndex]}`;
}

export interface ThreadDetailsEditorOption {
  readonly id: EditorId;
  readonly label: string;
}

export function resolveThreadDetailsEditorOptions(
  availableEditors: ReadonlyArray<EditorId>,
): ReadonlyArray<ThreadDetailsEditorOption> {
  const seen = new Set<EditorId>();
  const options: ThreadDetailsEditorOption[] = [];
  for (const editorId of availableEditors) {
    if (seen.has(editorId)) continue;
    seen.add(editorId);
    options.push({
      id: editorId,
      label: EDITOR_LABELS.get(editorId) ?? editorId,
    });
  }
  return options;
}

export function filterThreadDiscoveredServers(
  servers: ReadonlyArray<DiscoveredLocalServer>,
  threadId: ThreadId,
): ReadonlyArray<DiscoveredLocalServer> {
  return servers.filter(
    (server) => server.terminal?.threadId === threadId || server.agent?.threadId === threadId,
  );
}

export function filterThreadScheduledTasks(
  tasks: ReadonlyArray<ScheduledTask>,
  threadId: ThreadId,
): ReadonlyArray<ScheduledTask> {
  return tasks.filter((task) => task.threadId === threadId);
}

export function resolveThreadDetailsUsageAccount(
  providerInstanceId: ProviderInstanceId | null,
  model: string | null,
  providers: ReadonlyArray<ServerProvider>,
  sources: UsageLimitSourceSnapshots,
  now: number,
): UsageLimitsReport["accounts"][number] | null {
  if (providerInstanceId === null) return null;
  const report = collectProviderUsageLimits(providerInstanceId, providers, sources, now, model);
  if (!report || report.accounts.length === 0) return null;
  return (
    report.accounts.find((account) => account.instanceId === providerInstanceId) ??
    report.accounts[0] ??
    null
  );
}

export function hostResourcePercent(fraction: number): number {
  return Math.round(Math.max(0, Math.min(1, fraction)) * 100);
}
