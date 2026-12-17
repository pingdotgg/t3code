import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadListTab } from "@t3tools/client-runtime/state/thread-list";
import { resolveSettledThreadTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import {
  isBotThreadId,
  ProjectId,
  type EnvironmentId,
  type OrchestrationV2ArchiveOlderAnchorStatus,
  type OrchestrationV2ArchiveOlderThreadsResult,
  type OrchestrationV2ArchiveOlderThreadsSkipped,
  type OrchestrationV2ArchiveOlderThreadsTarget,
  type ScopedProjectRef,
  type ThreadId,
} from "@t3tools/contracts";

export type ArchiveOlderSection = "settled" | "active";

export type ArchiveOlderScopeSummary =
  | { readonly kind: "all-projects" }
  | { readonly kind: "projects"; readonly names: ReadonlyArray<string> }
  | { readonly kind: "no-project"; readonly excludeAgentCreated: boolean };

export type ArchiveOlderExcludedEnvironmentReason = "unsupported" | "read-only" | "offline";

export interface ArchiveOlderExcludedEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly reason: ArchiveOlderExcludedEnvironmentReason;
}

export interface ArchiveOlderEnvironmentTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly ownsAnchor: boolean;
  readonly target: OrchestrationV2ArchiveOlderThreadsTarget;
}

export interface ArchiveOlderThreadsPlanRequest {
  readonly section: ArchiveOlderSection;
  readonly anchor: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly title: string;
    readonly cutoffIso: string | null;
  };
  readonly scope: ArchiveOlderScopeSummary;
  readonly environments: ReadonlyArray<ArchiveOlderEnvironmentTarget>;
  readonly excludedEnvironments: ReadonlyArray<ArchiveOlderExcludedEnvironment>;
  readonly totalScopeEnvironments: number;
}

export interface ArchiveOlderScopeGroupInput {
  readonly displayName: string;
  readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
}

export interface ArchiveOlderBoringFolderInput {
  readonly displayName: string;
  readonly threads: ReadonlyArray<
    Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId">
  >;
}

export type ArchiveOlderAnchorThread = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "id"
  | "projectId"
  | "title"
  | "settledAt"
  | "latestUserMessageAt"
  | "latestRun"
  | "updatedAt"
>;

export interface BuildArchiveOlderPlanInput {
  readonly section: ArchiveOlderSection;
  readonly anchor: ArchiveOlderAnchorThread;
  readonly threadTab: ThreadListTab;
  readonly excludeAgentCreated: boolean;
  readonly scopedProjectGroups: ReadonlyArray<ArchiveOlderScopeGroupInput>;
  readonly boringFolder: ArchiveOlderBoringFolderInput | null;
  readonly activeThreads: ReadonlyArray<
    Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId">
  >;
  readonly noProjectTabKeys: ReadonlySet<string>;
  readonly connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, Pick<EnvironmentServerConfig, "environment">>;
  readonly environmentLabelOf: (environmentId: EnvironmentId) => string;
  readonly canOperateEnvironment: (environmentId: EnvironmentId) => boolean;
}

export interface CanShowArchiveOlderInput extends Omit<
  BuildArchiveOlderPlanInput,
  "section" | "canOperateEnvironment"
> {
  readonly fromSearch: boolean;
  readonly section: string | undefined;
  readonly settledThreads: ReadonlyArray<Pick<EnvironmentThreadShell, "environmentId" | "id">>;
  readonly unloadedSettledCount: number;
  readonly olderSettledFailed: boolean;
}

export interface AggregatedArchiveOlderPreview {
  readonly olderEligibleCount: number;
  readonly skipped: OrchestrationV2ArchiveOlderThreadsSkipped;
  readonly anchorStatus: OrchestrationV2ArchiveOlderAnchorStatus;
}

export interface AggregatedArchiveOlderExecution {
  readonly archivedCount: number;
  readonly skipped: OrchestrationV2ArchiveOlderThreadsSkipped;
  readonly anchorArchived: boolean;
  readonly archivedEnvironmentIds: ReadonlyArray<EnvironmentId>;
}

function groupNoProjectKeysByEnvironment(
  noProjectTabKeys: ReadonlySet<string>,
): Map<EnvironmentId, ProjectId[]> {
  const map = new Map<EnvironmentId, ProjectId[]>();
  for (const key of noProjectTabKeys) {
    const separator = key.indexOf(":");
    if (separator <= 0) continue;
    const environmentId = key.slice(0, separator) as EnvironmentId;
    const projectId = ProjectId.make(key.slice(separator + 1));
    const list = map.get(environmentId);
    if (list) list.push(projectId);
    else map.set(environmentId, [projectId]);
  }
  return map;
}

function uniqueEnvironmentIds(ids: ReadonlyArray<EnvironmentId>): EnvironmentId[] {
  const seen = new Set<EnvironmentId>();
  const result: EnvironmentId[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

function partitionEnvironments(input: {
  readonly scopeEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly anchorEnvironmentId: EnvironmentId;
  readonly connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, Pick<EnvironmentServerConfig, "environment">>;
  readonly environmentLabelOf: (environmentId: EnvironmentId) => string;
  readonly canOperateEnvironment: (environmentId: EnvironmentId) => boolean;
  readonly buildTarget: (environmentId: EnvironmentId) => OrchestrationV2ArchiveOlderThreadsTarget;
}): {
  readonly environments: ReadonlyArray<ArchiveOlderEnvironmentTarget>;
  readonly excludedEnvironments: ReadonlyArray<ArchiveOlderExcludedEnvironment>;
} {
  const connected = new Set(input.connectedEnvironmentIds);
  const environments: ArchiveOlderEnvironmentTarget[] = [];
  const excludedEnvironments: ArchiveOlderExcludedEnvironment[] = [];

  for (const environmentId of input.scopeEnvironmentIds) {
    const label = input.environmentLabelOf(environmentId);
    const config = input.serverConfigs.get(environmentId);
    if (!connected.has(environmentId) || config === undefined) {
      excludedEnvironments.push({ environmentId, label, reason: "offline" });
      continue;
    }
    if (config.environment.capabilities.threadBulkArchiveOlder !== true) {
      excludedEnvironments.push({ environmentId, label, reason: "unsupported" });
      continue;
    }
    if (!input.canOperateEnvironment(environmentId)) {
      excludedEnvironments.push({ environmentId, label, reason: "read-only" });
      continue;
    }
    environments.push({
      environmentId,
      label,
      ownsAnchor: environmentId === input.anchorEnvironmentId,
      target: input.buildTarget(environmentId),
    });
  }

  return { environments, excludedEnvironments };
}

export function buildArchiveOlderThreadsPlanRequest(
  input: BuildArchiveOlderPlanInput,
): ArchiveOlderThreadsPlanRequest | null {
  if (isBotThreadId(input.anchor.id)) return null;

  if (input.section === "settled") {
    const cutoffIso = resolveSettledThreadTimestamp(input.anchor);
    if (cutoffIso === null) return null;

    const scratchByEnv = groupNoProjectKeysByEnvironment(input.noProjectTabKeys);
    let scope: ArchiveOlderScopeSummary;
    let scopeEnvironmentIds: EnvironmentId[];
    let projectIdsByEnv: Map<EnvironmentId, ProjectId[]> | null = null;
    let excludedProjectIdsByEnv: Map<EnvironmentId, ProjectId[]> | null = null;
    const excludeAgentCreated = input.threadTab === "no-project" && input.excludeAgentCreated;

    if (input.threadTab === "no-project") {
      scope = { kind: "no-project", excludeAgentCreated };
      projectIdsByEnv = new Map(scratchByEnv);
      if (!projectIdsByEnv.has(input.anchor.environmentId)) {
        projectIdsByEnv.set(input.anchor.environmentId, [input.anchor.projectId]);
      } else if (
        !projectIdsByEnv.get(input.anchor.environmentId)!.includes(input.anchor.projectId)
      ) {
        projectIdsByEnv.get(input.anchor.environmentId)!.push(input.anchor.projectId);
      }
      scopeEnvironmentIds = uniqueEnvironmentIds([
        input.anchor.environmentId,
        ...projectIdsByEnv.keys(),
      ]);
    } else if (input.scopedProjectGroups.length > 0) {
      scope = {
        kind: "projects",
        names: input.scopedProjectGroups.map((group) => group.displayName),
      };
      projectIdsByEnv = new Map<EnvironmentId, ProjectId[]>();
      for (const group of input.scopedProjectGroups) {
        for (const ref of group.memberProjectRefs) {
          const list = projectIdsByEnv.get(ref.environmentId);
          if (list) {
            if (!list.includes(ref.projectId)) list.push(ref.projectId);
          } else {
            projectIdsByEnv.set(ref.environmentId, [ref.projectId]);
          }
        }
      }
      scopeEnvironmentIds = uniqueEnvironmentIds([
        input.anchor.environmentId,
        ...projectIdsByEnv.keys(),
      ]);
    } else {
      scope = { kind: "all-projects" };
      excludedProjectIdsByEnv = scratchByEnv;
      scopeEnvironmentIds = uniqueEnvironmentIds([
        input.anchor.environmentId,
        ...input.connectedEnvironmentIds,
        ...input.serverConfigs.keys(),
      ]);
    }

    const { environments, excludedEnvironments } = partitionEnvironments({
      scopeEnvironmentIds,
      anchorEnvironmentId: input.anchor.environmentId,
      connectedEnvironmentIds: input.connectedEnvironmentIds,
      serverConfigs: input.serverConfigs,
      environmentLabelOf: input.environmentLabelOf,
      canOperateEnvironment: input.canOperateEnvironment,
      buildTarget: (environmentId) => {
        const projectIds = projectIdsByEnv?.get(environmentId);
        const excludedProjectIds = excludedProjectIdsByEnv?.get(environmentId);
        return {
          type: "settled_before",
          before: { settledAt: cutoffIso, threadId: input.anchor.id },
          ...(environmentId === input.anchor.environmentId
            ? { anchorThreadId: input.anchor.id }
            : {}),
          ...(projectIds !== undefined ? { projectIds } : {}),
          ...(excludedProjectIds !== undefined && excludedProjectIds.length > 0
            ? { excludedProjectIds }
            : {}),
          ...(excludeAgentCreated ? { excludeAgentCreated: true } : {}),
        };
      },
    });

    return {
      section: "settled",
      anchor: {
        environmentId: input.anchor.environmentId,
        threadId: input.anchor.id,
        projectId: input.anchor.projectId,
        title: input.anchor.title,
        cutoffIso,
      },
      scope,
      environments,
      excludedEnvironments,
      totalScopeEnvironments: scopeEnvironmentIds.length,
    };
  }

  const sourceThreads =
    input.boringFolder !== null ? input.boringFolder.threads : input.activeThreads;
  const anchorIndex = sourceThreads.findIndex(
    (thread) =>
      thread.environmentId === input.anchor.environmentId && thread.id === input.anchor.id,
  );
  if (anchorIndex === -1) return null;
  const olderRows = sourceThreads.slice(anchorIndex + 1);
  if (olderRows.length === 0) return null;

  const threadIdsByEnv = new Map<EnvironmentId, ThreadId[]>();
  for (const row of olderRows) {
    const list = threadIdsByEnv.get(row.environmentId);
    if (list) list.push(row.id);
    else threadIdsByEnv.set(row.environmentId, [row.id]);
  }

  const scopeEnvironmentIds = uniqueEnvironmentIds([
    input.anchor.environmentId,
    ...threadIdsByEnv.keys(),
  ]);
  const scope: ArchiveOlderScopeSummary =
    input.boringFolder !== null
      ? { kind: "projects", names: [input.boringFolder.displayName] }
      : input.threadTab === "no-project"
        ? { kind: "no-project", excludeAgentCreated: input.excludeAgentCreated }
        : input.scopedProjectGroups.length > 0
          ? {
              kind: "projects",
              names: input.scopedProjectGroups.map((group) => group.displayName),
            }
          : { kind: "all-projects" };

  const { environments, excludedEnvironments } = partitionEnvironments({
    scopeEnvironmentIds,
    anchorEnvironmentId: input.anchor.environmentId,
    connectedEnvironmentIds: input.connectedEnvironmentIds,
    serverConfigs: input.serverConfigs,
    environmentLabelOf: input.environmentLabelOf,
    canOperateEnvironment: input.canOperateEnvironment,
    buildTarget: (environmentId) => ({
      type: "active_threads",
      threadIds: threadIdsByEnv.get(environmentId) ?? [],
      ...(environmentId === input.anchor.environmentId ? { anchorThreadId: input.anchor.id } : {}),
    }),
  });

  return {
    section: "active",
    anchor: {
      environmentId: input.anchor.environmentId,
      threadId: input.anchor.id,
      projectId: input.anchor.projectId,
      title: input.anchor.title,
      cutoffIso: null,
    },
    scope,
    environments,
    excludedEnvironments,
    totalScopeEnvironments: scopeEnvironmentIds.length,
  };
}

/**
 * Shows "Archive older than this…" only on chronological Settled or Active rows when older rows
 * exist in scope and at least one connected server in scope advertises `threadBulkArchiveOlder`.
 * Read-only clients still see it disabled via `lockForReadOnly`, matching single Archive.
 */
export function canShowArchiveOlderMenuItem(input: CanShowArchiveOlderInput): boolean {
  if (input.fromSearch) return false;
  if (input.section !== "settled" && input.section !== "active") return false;
  if (isBotThreadId(input.anchor.id)) return false;

  if (input.section === "settled") {
    const anchorIndex = input.settledThreads.findIndex(
      (thread) =>
        thread.environmentId === input.anchor.environmentId && thread.id === input.anchor.id,
    );
    const hasLoadedOlder = anchorIndex !== -1 && anchorIndex < input.settledThreads.length - 1;
    if (!hasLoadedOlder && input.unloadedSettledCount <= 0 && !input.olderSettledFailed) {
      return false;
    }
  }

  const plan = buildArchiveOlderThreadsPlanRequest({
    ...input,
    section: input.section,
    canOperateEnvironment: () => true,
  });
  return plan !== null && plan.environments.length > 0;
}

export function aggregateArchiveOlderPreview(
  entries: ReadonlyArray<{
    readonly ownsAnchor: boolean;
    readonly result: OrchestrationV2ArchiveOlderThreadsResult;
  }>,
): AggregatedArchiveOlderPreview {
  let olderEligibleCount = 0;
  let running = 0;
  let delegatedTasks = 0;
  let pinned = 0;
  let unavailable = 0;
  let anchorStatus: OrchestrationV2ArchiveOlderAnchorStatus = "unavailable";

  for (const { ownsAnchor, result } of entries) {
    olderEligibleCount += result.eligibleCount;
    running += result.skipped.running;
    delegatedTasks += result.skipped.delegatedTasks;
    pinned += result.skipped.pinned;
    unavailable += result.skipped.unavailable;
    if (ownsAnchor && result.anchorStatus !== undefined) {
      anchorStatus = result.anchorStatus;
    }
  }

  return {
    olderEligibleCount,
    skipped: { running, delegatedTasks, pinned, unavailable },
    anchorStatus,
  };
}

export function aggregateArchiveOlderExecution(
  entries: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly result: OrchestrationV2ArchiveOlderThreadsResult;
  }>,
  skippedFromUntouched: ReadonlyArray<OrchestrationV2ArchiveOlderThreadsSkipped> = [],
): AggregatedArchiveOlderExecution {
  let archivedCount = 0;
  let running = 0;
  let delegatedTasks = 0;
  let pinned = 0;
  let unavailable = 0;
  let anchorArchived = false;
  const archivedEnvironmentIds: EnvironmentId[] = [];

  for (const { environmentId, result } of entries) {
    archivedCount += result.archivedCount;
    running += result.skipped.running;
    delegatedTasks += result.skipped.delegatedTasks;
    pinned += result.skipped.pinned;
    unavailable += result.skipped.unavailable;
    if (result.anchorArchived) anchorArchived = true;
    if (result.archivedCount > 0) archivedEnvironmentIds.push(environmentId);
  }
  for (const skipped of skippedFromUntouched) {
    running += skipped.running;
    delegatedTasks += skipped.delegatedTasks;
    pinned += skipped.pinned;
    unavailable += skipped.unavailable;
  }

  return {
    archivedCount,
    skipped: { running, delegatedTasks, pinned, unavailable },
    anchorArchived,
    archivedEnvironmentIds,
  };
}

export function computeArchiveOlderTotal(
  preview: AggregatedArchiveOlderPreview,
  includeAnchor: boolean,
): number {
  return (
    preview.olderEligibleCount + (includeAnchor && preview.anchorStatus === "eligible" ? 1 : 0)
  );
}

export function totalArchiveOlderSkipped(
  skipped: OrchestrationV2ArchiveOlderThreadsSkipped,
): number {
  return skipped.running + skipped.delegatedTasks + skipped.pinned + skipped.unavailable;
}
