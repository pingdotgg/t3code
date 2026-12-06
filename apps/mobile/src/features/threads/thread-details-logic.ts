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
import { orchestrationV2WorktreePending } from "@t3tools/shared/orchestrationV2ThreadError";
import { collectProviderUsageLimits, instanceHubs } from "@t3tools/shared/usageLimits";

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

interface AccountIdentityReport {
  readonly driver: ServerProvider["driver"];
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly usageLimits?: ServerProvider["usageLimits"];
}

function baseAccountKey(report: AccountIdentityReport): string | null {
  const normalizedEmail = report.email?.trim().toLowerCase();
  if (normalizedEmail) return `${report.driver}:${normalizedEmail}`;
  return report.usageLimits?.credentialFingerprint
    ? `${report.driver}:credential:${report.usageLimits.credentialFingerprint}`
    : null;
}

function createAccountIdentityResolver(
  providers: ReadonlyArray<ServerProvider>,
  sources: UsageLimitSourceSnapshots,
) {
  const workspaces = new Map<string, Set<string>>();
  const recordWorkspace = (report: AccountIdentityReport) => {
    const key = baseAccountKey(report);
    if (!key || !report.workspaceId) return;
    workspaces.set(key, (workspaces.get(key) ?? new Set()).add(report.workspaceId));
  };
  for (const provider of providers) {
    if (!provider.enabled) continue;
    recordWorkspace({
      driver: provider.driver,
      email: provider.auth.email,
      workspaceId: provider.auth.workspaceId,
      usageLimits: provider.usageLimits,
    });
  }
  for (const source of sources) {
    for (const account of source.accounts) {
      recordWorkspace(account);
    }
  }
  return (report: AccountIdentityReport): string | null => {
    const key = baseAccountKey(report);
    if (!key) return null;
    if (report.workspaceId) return `${key}:${report.workspaceId}`;
    const known = workspaces.get(key);
    if (!known) return key;
    return known.size === 1 ? `${key}:${[...known][0]}` : null;
  };
}

function isUsableUsageAccount(account: UsageLimitsReport["accounts"][number]): boolean {
  return account.limits.unavailable === undefined && account.limits.windows.length > 0;
}

export function resolveThreadDetailsUsageAccounts(
  providerInstanceId: ProviderInstanceId | null,
  model: string | null,
  providers: ReadonlyArray<ServerProvider>,
  sources: UsageLimitSourceSnapshots,
  now: number,
): ReadonlyArray<UsageLimitsReport["accounts"][number]> {
  if (providerInstanceId === null) return [];
  const selected = providers.find((provider) => provider.instanceId === providerInstanceId);
  if (!selected) return [];
  const report = collectProviderUsageLimits(providerInstanceId, providers, sources, now, model);
  if (!report || report.accounts.length === 0) return [];
  // Hub-routed instances receive only the accounts their hub routes this model to.
  if (instanceHubs(selected, sources).length > 0) {
    return report.accounts;
  }
  const exact = report.accounts.find((account) => account.instanceId === providerInstanceId);
  if (exact && isUsableUsageAccount(exact)) {
    return [exact];
  }
  const resolveKey = createAccountIdentityResolver(providers, sources);
  const selectedKey = resolveKey({
    driver: selected.driver,
    email: selected.auth.email,
    workspaceId: selected.auth.workspaceId,
    usageLimits: selected.usageLimits,
  });
  if (selectedKey !== null) {
    const providersById = new Map(providers.map((provider) => [provider.instanceId, provider]));
    const sourceAccountsById = new Map(
      sources.flatMap((source) =>
        source.accounts.map((account): readonly [string, (typeof source.accounts)[number]] => [
          `${source.id}:${account.id}`,
          account,
        ]),
      ),
    );
    const sameLoginMatches = report.accounts.filter((account) => {
      if (account.instanceId !== undefined) {
        const provider = providersById.get(account.instanceId);
        return (
          provider !== undefined &&
          resolveKey({
            driver: provider.driver,
            email: provider.auth.email,
            workspaceId: provider.auth.workspaceId,
            usageLimits: provider.usageLimits,
          }) === selectedKey
        );
      }
      const sourceAccount = sourceAccountsById.get(account.id);
      return sourceAccount !== undefined && resolveKey(sourceAccount) === selectedKey;
    });
    const usableMatch = sameLoginMatches.find(isUsableUsageAccount);
    if (usableMatch) return [usableMatch];
    if (exact) return [exact];
    if (sameLoginMatches[0]) return [sameLoginMatches[0]];
  }
  return exact ? [exact] : [];
}

export function isAwaitingRequestedWorktree(input: {
  readonly worktreePath: string | null;
  readonly pendingCreationWorkspaceMode: "local" | "worktree" | null;
  readonly projection: ThreadStructure | null;
}): boolean {
  if (input.worktreePath !== null) return false;
  if (input.pendingCreationWorkspaceMode === "worktree") return true;
  if (input.pendingCreationWorkspaceMode === "local") return false;
  if (input.projection === null) return true;
  return orchestrationV2WorktreePending(input.worktreePath, input.projection.runs);
}

export function hostResourcePercent(fraction: number): number {
  return Math.round(Math.max(0, Math.min(1, fraction)) * 100);
}
