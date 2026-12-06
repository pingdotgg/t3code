import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import {
  EDITORS,
  type DiscoveredLocalServer,
  type EditorId,
  type ProviderInstanceId,
  type ScheduledTask,
  type ServerProvider,
  type ThreadId,
  type UsageLimitSourceSnapshots,
  type UsageLimitsReport,
} from "@t3tools/contracts";
import { orchestrationV2WorktreePending } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  accountKeyResolver,
  collectProviderUsageLimits,
  instanceHubs,
  providerAccountReport,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";

const EDITOR_LABELS = new Map<EditorId, string>(EDITORS.map((editor) => [editor.id, editor.label]));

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
  const isUsable = (account: UsageLimitsReport["accounts"][number]) =>
    limitsNotice(account.limits) === null;
  const exact = report.accounts.find((account) => account.instanceId === providerInstanceId);
  if (exact && isUsable(exact)) {
    return [exact];
  }
  const resolveKey = accountKeyResolver([
    ...providers.filter((provider) => provider.enabled).map(providerAccountReport),
    ...sources.flatMap((source) => source.accounts),
  ]);
  const selectedKey = resolveKey(providerAccountReport(selected));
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
          provider !== undefined && resolveKey(providerAccountReport(provider)) === selectedKey
        );
      }
      const sourceAccount = sourceAccountsById.get(account.id);
      return sourceAccount !== undefined && resolveKey(sourceAccount) === selectedKey;
    });
    const usableMatch = sameLoginMatches.find(isUsable);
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
