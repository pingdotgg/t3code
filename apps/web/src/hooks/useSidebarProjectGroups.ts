import { useAtomValue } from "@effect/atom-react";
import {
  getProjectOrderKey,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { isBotsProject, isBotThreadId } from "@t3tools/client-runtime/state/projects";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import {
  getThreadSortTimestamp,
  toSortableTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { SidebarProjectSortOrder } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react";

import { orderItemsByPreferredIds } from "../components/Sidebar.logic";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import { useEnvironmentIdentities, usePrimaryEnvironmentId } from "../state/environments";
import { useProjects, useServerConfigs } from "../state/entities";
import { environmentProjects } from "../state/projects";
import { environmentThreadShells } from "../state/threads";
import { legacyProjectCwdPreferenceKey, useUiStateStore } from "../uiStateStore";
import { useClientSettings } from "./useSettings";

interface ProjectSortRankEntry {
  readonly physicalProjectKey: string;
  readonly threadRank: number | null;
  readonly fallbackRank: number;
}

type ProjectSortRanks = ReadonlyArray<ProjectSortRankEntry>;

const EMPTY_PROJECT_SORT_RANKS_ATOM = Atom.make<ProjectSortRanks>([]);

function sameProjectSortRanks(previous: ProjectSortRanks, next: ProjectSortRanks): boolean {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  for (let index = 0; index < previous.length; index += 1) {
    const left = previous[index]!;
    const right = next[index]!;
    if (
      left.physicalProjectKey !== right.physicalProjectKey ||
      left.threadRank !== right.threadRank ||
      left.fallbackRank !== right.fallbackRank
    ) {
      return false;
    }
  }
  return true;
}

// Project lists only depend on relative timestamp order, so ranking prevents non-reordering thread updates from re-rendering consumers.
const projectSortRanksAtomFamily = Atom.family(
  (key: `${Exclude<SidebarProjectSortOrder, "manual">}:${"visible" | "all"}`) => {
    const [sortOrder, scope] = key.split(":") as [
      Exclude<SidebarProjectSortOrder, "manual">,
      "visible" | "all",
    ];
    return Atom.make((get): ProjectSortRanks => {
      const projects = get(environmentProjects.projectsAtom);
      const fallbackTimestampByKey = new Map<string, number>();
      const finiteTimestamps = new Set<number>();
      for (const project of projects) {
        const projectKey = `${project.environmentId}\0${project.id}`;
        const fallback =
          (sortOrder === "created_at"
            ? toSortableTimestamp(project.createdAt)
            : toSortableTimestamp(project.updatedAt ?? project.createdAt)) ??
          Number.NEGATIVE_INFINITY;
        fallbackTimestampByKey.set(projectKey, fallback);
        if (Number.isFinite(fallback)) finiteTimestamps.add(fallback);
      }

      const rawThreads = get(environmentThreadShells.quietThreadShellsAtom);
      const threads =
        scope === "visible"
          ? filterVisibleThreadListThreads(rawThreads, {
              delegatedUnderParent: get(environmentThreadShells.delegatedUnderParentAtom),
            })
          : rawThreads;

      const maxThreadTimestampByKey = new Map<string, number>();
      for (const thread of threads) {
        // TruCode: bot conversations stay out of the project list's activity order.
        if (thread.archivedAt !== null || isBotThreadId(thread.id)) continue;
        const projectKey = `${thread.environmentId}\0${thread.projectId}`;
        if (!fallbackTimestampByKey.has(projectKey)) continue;
        const timestamp = getThreadSortTimestamp(thread, sortOrder);
        const existing = maxThreadTimestampByKey.get(projectKey);
        if (existing === undefined || timestamp > existing) {
          maxThreadTimestampByKey.set(projectKey, timestamp);
        }
      }
      for (const timestamp of maxThreadTimestampByKey.values()) {
        if (Number.isFinite(timestamp)) finiteTimestamps.add(timestamp);
      }

      const sortedTimestamps = [...finiteTimestamps].toSorted((a, b) => a - b);
      const rankByTimestamp = new Map<number, number>();
      for (let index = 0; index < sortedTimestamps.length; index += 1) {
        rankByTimestamp.set(sortedTimestamps[index]!, index);
      }
      const toRank = (timestamp: number) =>
        Number.isFinite(timestamp) ? (rankByTimestamp.get(timestamp) ?? -1) : -1;

      const ranks: Array<ProjectSortRankEntry> = [];
      for (const [physicalProjectKey, fallback] of fallbackTimestampByKey) {
        const threadTimestamp = maxThreadTimestampByKey.get(physicalProjectKey);
        ranks.push({
          physicalProjectKey,
          threadRank: threadTimestamp === undefined ? null : toRank(threadTimestamp),
          fallbackRank: toRank(fallback),
        });
      }
      return ranks;
    }).pipe(Atom.withEquality(sameProjectSortRanks));
  },
);

export function useProjectSortRanks(
  sortOrder: SidebarProjectSortOrder,
  scope: "visible" | "all",
): ProjectSortRanks {
  return useAtomValue(
    sortOrder === "manual"
      ? EMPTY_PROJECT_SORT_RANKS_ATOM
      : projectSortRanksAtomFamily(`${sortOrder}:${scope}`),
  );
}

export function sortLogicalProjectsByRanks<
  TProject extends {
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly title: string;
    readonly projectKey: string;
    readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
  },
>(projects: readonly TProject[], ranks: ProjectSortRanks): TProject[] {
  if (ranks.length === 0) return [...projects];
  const rankByProjectKey = new Map(
    ranks.map((entry) => [entry.physicalProjectKey, entry] as const),
  );
  return projects
    .map((project) => {
      let bestThreadRank: number | null = null;
      for (const ref of project.memberProjectRefs) {
        const entry = rankByProjectKey.get(`${ref.environmentId}\0${ref.projectId}`);
        if (entry !== undefined && entry.threadRank !== null) {
          bestThreadRank =
            bestThreadRank === null ? entry.threadRank : Math.max(bestThreadRank, entry.threadRank);
        }
      }
      const rank =
        bestThreadRank !== null
          ? bestThreadRank
          : (rankByProjectKey.get(`${project.environmentId}\0${project.id}`)?.fallbackRank ?? -1);
      return { project, rank };
    })
    .toSorted(
      (left, right) =>
        right.rank - left.rank ||
        left.project.title.localeCompare(right.project.title) ||
        left.project.projectKey.localeCompare(right.project.projectKey),
    )
    .map(({ project }) => project);
}

export function useSidebarProjectGroups(excludedEnvironmentIds?: ReadonlySet<EnvironmentId>) {
  const serverConfigs = useServerConfigs();
  const projects = useProjects().filter(
    (project) =>
      !isBotsProject(project, serverConfigs.get(project.environmentId)?.botsWorkspaceRoot),
  );
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const sortOrder = useClientSettings((s) => s.sidebarProjectSortOrder);
  const ranks = useProjectSortRanks(sortOrder, "visible");
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const environments = useEnvironmentIdentities();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const resolve = useMessages();
  const orderedProjects = orderItemsByPreferredIds({
    items: projects,
    preferredIds: projectOrder,
    getId: getProjectOrderKey,
    getPreferenceIds: (project) => [
      getProjectOrderKey(project),
      legacyProjectCwdPreferenceKey(project.workspaceRoot),
    ],
  });
  const labels = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const unsortedGroups = buildSidebarProjectSnapshots(
    {
      projects: sortOrder === "manual" ? orderedProjects : projects,
      excludedEnvironmentIds,
      groupScratchProjects: true,
      settings: groupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) => labels.get(environmentId) ?? null,
    },
    resolve,
  );
  return sortLogicalProjectsByRanks(unsortedGroups, ranks);
}
