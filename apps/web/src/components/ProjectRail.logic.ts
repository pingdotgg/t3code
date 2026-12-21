import type {
  EnvironmentId,
  ProjectId,
  ScopedProjectRef,
  SidebarThreadSortOrder,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { machineScopedProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import {
  effectiveSnoozed,
  type ThreadSnoozeShell,
} from "@t3tools/client-runtime/state/thread-settled";
import { sortThreads, type ThreadSortInput } from "@t3tools/client-runtime/state/thread-sort";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import {
  activeMachineProject,
  type SidebarProjectSnapshot,
  type SidebarProjectGroupMember,
} from "../sidebarProjectGrouping";

export interface ProjectRailGroupShape {
  readonly projectKey: string;
  /** Sidebar scope remains logical; each rail entry targets one machine. */
  readonly environmentId: EnvironmentId;
  readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
}

export interface ProjectRailEntry<TGroup extends ProjectRailGroupShape = ProjectRailGroupShape> {
  readonly group: TGroup;
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  /** Whether this entry's machine is disconnected. */
  readonly offline: boolean;
  /** True on the first entry of each machine cluster. */
  readonly dividerBefore: boolean;
}

/**
 * Rail order: icons cluster by machine so one machine's projects sit together.
 * The primary environment leads, other machines follow alphabetically; groups
 * keep their sidebar order within a cluster.
 */
export function buildProjectRailEntries(input: {
  readonly groups: readonly SidebarProjectSnapshot[];
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly onlineEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  readonly sessionProjectRefs: readonly ScopedProjectRef[];
  readonly projectOrderByEnvironment?: ReadonlyMap<EnvironmentId, readonly string[]>;
}): ProjectRailEntry<SidebarProjectSnapshot>[] {
  const sessionProjectKeys = new Set(
    input.sessionProjectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`),
  );
  const groups = input.groups.flatMap((group) => {
    const membersByEnvironment = new Map<EnvironmentId, SidebarProjectGroupMember[]>();
    for (const member of group.memberProjects) {
      const members = membersByEnvironment.get(member.environmentId) ?? [];
      members.push(member);
      membersByEnvironment.set(member.environmentId, members);
    }
    return [...membersByEnvironment].flatMap(([environmentId, members]) => {
      const representative = activeMachineProject(group, members);
      if (!representative) return [];
      if (
        group.isScratch &&
        !members.some(
          (member) =>
            member.archivedAt == null && sessionProjectKeys.has(`${environmentId}:${member.id}`),
        )
      )
        return [];
      const local = environmentId === input.primaryEnvironmentId;
      return [
        {
          ...group,
          ...representative,
          groupedProjectCount: members.length,
          environmentPresence: local ? ("local-only" as const) : ("remote-only" as const),
          memberProjects: members,
          memberProjectRefs: group.memberProjectRefs.filter(
            (ref) => ref.environmentId === environmentId,
          ),
          remoteEnvironmentLabels:
            local || !representative.environmentLabel ? [] : [representative.environmentLabel],
          pinned: members.some((member) => member.pinnedAt != null),
          archived: false,
        },
      ];
    });
  });
  const clusterOrder = new Map<EnvironmentId, number>();
  const clusterKeys = [...new Set(groups.map((group) => group.environmentId))].sort((a, b) => {
    if (a === input.primaryEnvironmentId) return -1;
    if (b === input.primaryEnvironmentId) return 1;
    const labelCompare = (input.environmentLabelById.get(a) ?? "").localeCompare(
      input.environmentLabelById.get(b) ?? "",
    );
    return labelCompare !== 0 ? labelCompare : String(a).localeCompare(String(b));
  });
  clusterKeys.forEach((environmentId, index) => clusterOrder.set(environmentId, index));

  const rankByEnvironment = new Map<EnvironmentId, ReadonlyMap<string, number>>();
  if (input.projectOrderByEnvironment) {
    for (const [environmentId, keys] of input.projectOrderByEnvironment) {
      rankByEnvironment.set(
        environmentId,
        new Map(keys.map((projectKey, index) => [projectKey, index] as const)),
      );
    }
  }

  const ordered = groups
    .map((group, index) => ({ group, index }))
    .sort((a, b) => {
      const clusterDiff =
        (clusterOrder.get(a.group.environmentId) ?? 0) -
        (clusterOrder.get(b.group.environmentId) ?? 0);
      if (clusterDiff !== 0) return clusterDiff;
      const ranks = rankByEnvironment.get(a.group.environmentId);
      if (ranks) {
        const rankA = ranks.get(a.group.projectKey) ?? Number.POSITIVE_INFINITY;
        const rankB = ranks.get(b.group.projectKey) ?? Number.POSITIVE_INFINITY;
        if (rankA !== rankB) return rankA - rankB;
      }
      return a.index - b.index;
    });

  return ordered.map(({ group }, orderedIndex) => ({
    group,
    key: machineScopedProjectKey(group.projectKey, group.environmentId),
    environmentId: group.environmentId,
    environmentLabel: input.environmentLabelById.get(group.environmentId) ?? null,
    offline: !input.onlineEnvironmentIds.has(group.environmentId),
    dividerBefore:
      orderedIndex > 0 && ordered[orderedIndex - 1]!.group.environmentId !== group.environmentId,
  }));
}

export function reorderProjectRailKeys(
  orderedKeys: readonly string[],
  sourceKey: string,
  targetKey: string,
  edge: "before" | "after" = "before",
): string[] | null {
  if (sourceKey === targetKey) return null;
  const sourceIndex = orderedKeys.indexOf(sourceKey);
  const targetIndex = orderedKeys.indexOf(targetKey);
  if (sourceIndex === -1 || targetIndex === -1) return null;
  const next = orderedKeys.filter((key) => key !== sourceKey);
  const adjustedTarget = next.indexOf(targetKey);
  if (adjustedTarget === -1) return null;
  const insertAt = edge === "after" ? adjustedTarget + 1 : adjustedTarget;
  next.splice(insertAt, 0, sourceKey);
  return next.every((key, index) => key === orderedKeys[index]) ? null : next;
}

export function moveProjectRailKeyToTop(
  orderedKeys: readonly string[],
  projectKey: string,
): string[] | null {
  const index = orderedKeys.indexOf(projectKey);
  if (index <= 0) return null;
  return [projectKey, ...orderedKeys.slice(0, index), ...orderedKeys.slice(index + 1)];
}

export type ProjectRailActivity = "attention" | "working" | "done" | null;

export interface ProjectRailActivityCounts {
  readonly attention: number;
  readonly working: number;
  readonly done: number;
}

export interface ProjectRailActivitySummary {
  readonly level: Exclude<ProjectRailActivity, null>;
  readonly counts: ProjectRailActivityCounts;
}

export interface ProjectRailThreadInput extends ThreadSnoozeShell {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly archivedAt: string | null;
  readonly deletedAt: string | null;
  readonly settledOverride?: "settled" | "active" | null | undefined;
  readonly runtime: { readonly status: string } | null;
  readonly blockedOnThreadWait?: boolean | undefined;
  readonly latestRun: {
    readonly completedAt: string | null;
    readonly status?: EnvironmentThreadShell["latestRun"] extends infer T
      ? T extends { readonly status: infer S }
        ? S
        : never
      : never;
  } | null;
  readonly lastVisitedAt?: string | null | undefined;
  readonly source?: Pick<
    EnvironmentThreadShell["source"],
    "latestRunQuiet" | "pendingRuntimeRequest"
  >;
}

function classifyRailThread(
  thread: Pick<
    ProjectRailThreadInput,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "runtime"
    | "blockedOnThreadWait"
    | "latestRun"
    | "lastVisitedAt"
    | "source"
  >,
): Exclude<ProjectRailActivity, null> | null {
  if (
    thread.hasPendingApprovals ||
    thread.pendingSubagentRequest === "approval" ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest === "user_input"
  ) {
    return "attention";
  }
  const status = thread.runtime?.status;
  if (
    (status === "running" && thread.blockedOnThreadWait !== true) ||
    status === "waiting" ||
    status === "preparing" ||
    status === "starting" ||
    status === "queued"
  ) {
    return "working";
  }
  if (
    hasUnseenCompletion({
      latestRun: thread.latestRun as EnvironmentThreadShell["latestRun"],
      lastVisitedAt: thread.lastVisitedAt,
      source: thread.source,
    })
  ) {
    return "done";
  }
  return null;
}

function activityLevelFromCounts(
  counts: ProjectRailActivityCounts,
): Exclude<ProjectRailActivity, null> | null {
  if (counts.attention > 0) return "attention";
  if (counts.working > 0) return "working";
  if (counts.done > 0) return "done";
  return null;
}

/**
 * Counts active attention, working, and unseen-completion threads per rail
 * entry alongside the highest-priority level (attention > working > done).
 * Skips archived, deleted, settled, and still-snoozed threads so rail dots
 * always correspond to visible active rows in the sidebar.
 */
export function buildProjectRailActivitySummary(input: {
  readonly groups: readonly ProjectRailGroupShape[];
  readonly threads: ReadonlyArray<ProjectRailThreadInput>;
  readonly now?: string;
}): ReadonlyMap<string, ProjectRailActivitySummary> {
  const projectKeyByPhysicalKey = new Map<string, string>();
  for (const group of input.groups) {
    for (const projectRef of group.memberProjectRefs) {
      projectKeyByPhysicalKey.set(
        `${projectRef.environmentId}:${projectRef.projectId}`,
        group.projectKey,
      );
    }
  }

  const now = input.now ?? new Date().toISOString();
  const countsByProjectKey = new Map<
    string,
    { attention: number; working: number; done: number }
  >();
  for (const thread of input.threads) {
    if (
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      thread.settledOverride === "settled" ||
      effectiveSnoozed(thread, { now })
    ) {
      continue;
    }
    const projectKey = projectKeyByPhysicalKey.get(`${thread.environmentId}:${thread.projectId}`);
    if (projectKey === undefined) continue;
    const activity = classifyRailThread(thread);
    if (activity === null) continue;
    let counts = countsByProjectKey.get(projectKey);
    if (!counts) {
      counts = { attention: 0, working: 0, done: 0 };
      countsByProjectKey.set(projectKey, counts);
    }
    counts[activity] += 1;
  }

  const summaryByProjectKey = new Map<string, ProjectRailActivitySummary>();
  for (const [projectKey, counts] of countsByProjectKey) {
    const level = activityLevelFromCounts(counts);
    if (level !== null) summaryByProjectKey.set(projectKey, { level, counts });
  }
  return summaryByProjectKey;
}

/**
 * Rolls up activity across hidden or collapsed projects on one machine using
 * the full three-level priority (attention > working > done).
 */
export function rollupProjectRailActivity(
  summaries: Iterable<ProjectRailActivitySummary | undefined>,
): ProjectRailActivitySummary | null {
  let attention = 0;
  let working = 0;
  let done = 0;
  for (const summary of summaries) {
    if (!summary) continue;
    attention += summary.counts.attention;
    working += summary.counts.working;
    done += summary.counts.done;
  }
  const counts = { attention, working, done };
  const level = activityLevelFromCounts(counts);
  return level === null ? null : { level, counts };
}

/**
 * One dot per rail icon, highest priority first: amber while any thread waits
 * on the user (approval or input), sky while any is working, green for a
 * completed run nobody has opened since.
 */
export function buildProjectRailActivity(input: {
  readonly groups: readonly ProjectRailGroupShape[];
  readonly threads: ReadonlyArray<ProjectRailThreadInput>;
}): ReadonlyMap<string, ProjectRailActivity> {
  const summaries = buildProjectRailActivitySummary(input);
  const activityByProjectKey = new Map<string, ProjectRailActivity>();
  for (const [projectKey, summary] of summaries) {
    activityByProjectKey.set(projectKey, summary.level);
  }
  return activityByProjectKey;
}

export type ProjectRailSelection = "single" | "multi";

export function buildProjectRailSelection(input: {
  readonly selectedProjectKeys: readonly string[];
  readonly entries: ReadonlyArray<{
    readonly key: string;
    readonly group: { readonly projectKey: string };
  }>;
}): ReadonlyMap<string, ProjectRailSelection> {
  const selected = new Set(input.selectedProjectKeys);
  const kind: ProjectRailSelection = input.selectedProjectKeys.length > 1 ? "multi" : "single";
  const map = new Map<string, ProjectRailSelection>();
  for (const entry of input.entries) {
    if (selected.has(entry.group.projectKey) || selected.has(entry.key)) {
      map.set(entry.key, kind);
    }
  }
  return map;
}

export type ProjectRailDirection = "previous" | "next";

/**
 * Keyboard cycling through the rail's projects, wrapping at both ends. With no
 * anchor (sidebar showing all projects), next starts at the first icon and
 * previous at the last.
 */
export function resolveAdjacentProjectKey(input: {
  readonly projectKeys: readonly string[];
  readonly currentProjectKey: string | null;
  readonly direction: ProjectRailDirection;
}): string | null {
  const count = input.projectKeys.length;
  if (count === 0) return null;
  const currentIndex = input.currentProjectKey
    ? input.projectKeys.indexOf(input.currentProjectKey)
    : -1;
  if (currentIndex === -1) {
    return input.direction === "next"
      ? (input.projectKeys[0] ?? null)
      : (input.projectKeys[count - 1] ?? null);
  }
  const offset = input.direction === "next" ? 1 : -1;
  return input.projectKeys[(currentIndex + offset + count) % count] ?? null;
}

export interface ProjectRailNavigableThread extends ThreadSortInput, ThreadSnoozeShell {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly archivedAt: string | null;
  readonly deletedAt: string | null;
  readonly settledOverride?: "settled" | "active" | null | undefined;
}

/**
 * Picks the latest openable top-level thread for a project clicked or cycled in
 * the rail. Expects `visibleThreads` to already exclude subagents, side chats,
 * delegated child threads, workflow steps, and departed handoff copies; also
 * skips settled and snoozed threads to match Command Palette project open.
 */
export function selectRailTargetThread<T extends ProjectRailNavigableThread>(input: {
  readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
  readonly visibleThreads: ReadonlyArray<T>;
  readonly sortOrder: SidebarThreadSortOrder;
  readonly now?: string;
}): T | null {
  const memberProjectKeys = new Set(
    input.memberProjectRefs.map(
      (projectRef) => `${projectRef.environmentId}:${projectRef.projectId}`,
    ),
  );
  const now = input.now ?? new Date().toISOString();
  const candidates = input.visibleThreads.filter(
    (thread) =>
      thread.archivedAt === null &&
      thread.deletedAt === null &&
      thread.settledOverride !== "settled" &&
      !effectiveSnoozed(thread, { now }) &&
      memberProjectKeys.has(`${thread.environmentId}:${thread.projectId}`),
  );
  return sortThreads(candidates, input.sortOrder)[0] ?? null;
}
