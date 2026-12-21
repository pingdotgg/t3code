import { useAtomValue } from "@effect/atom-react";
import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import {
  getProjectOrderKey,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import {
  getThreadSortTimestamp,
  toSortableTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentId, ProjectId, ScopedProjectRef } from "@t3tools/contracts";
import type { SidebarProjectSortOrder } from "@t3tools/contracts/settings";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react";

import {
  orderItemsByPreferredIds,
  scopeSidebarDelegatedUnderParent,
} from "../components/Sidebar.logic";
import { collectBotProjectKeys, isBotStandaloneProject, isBotThread } from "../lib/bot";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import { useProjects } from "../state/entities";
import { useEnvironmentIdentities, usePrimaryEnvironmentId } from "../state/environments";
import { environmentPresentations } from "../state/presentation";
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

interface BotProjectMembership {
  readonly botProjectKeys: ReadonlySet<string>;
  readonly nonBotProjectKeys: ReadonlySet<string>;
}

function sameStringSet(previous: ReadonlySet<string>, next: ReadonlySet<string>): boolean {
  if (previous === next) return true;
  if (previous.size !== next.size) return false;
  for (const key of previous) {
    if (!next.has(key)) return false;
  }
  return true;
}

function sameBotProjectMembership(
  previous: BotProjectMembership,
  next: BotProjectMembership,
): boolean {
  return (
    previous === next ||
    (sameStringSet(previous.botProjectKeys, next.botProjectKeys) &&
      sameStringSet(previous.nonBotProjectKeys, next.nonBotProjectKeys))
  );
}

// Track only which projects contain Bot or ordinary threads so non-membership thread updates do
// not re-render project-group consumers while still honoring mocked `useProjects()` in tests.
const botProjectMembershipAtom = Atom.make((get): BotProjectMembership => {
  const threads = get(environmentThreadShells.quietThreadShellsAtom);
  const serverConfigs = get(environmentPresentations.serverConfigsAtom);
  const botProjectKeys = collectBotProjectKeys(threads, serverConfigs);
  const nonBotProjectKeys = new Set<string>();
  for (const thread of threads) {
    if (thread.archivedAt === null && !isBotThread(thread, serverConfigs)) {
      nonBotProjectKeys.add(
        scopedProjectKey({ environmentId: thread.environmentId, projectId: thread.projectId }),
      );
    }
  }
  return { botProjectKeys, nonBotProjectKeys };
}).pipe(Atom.withEquality(sameBotProjectMembership));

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
  (key: `${Exclude<SidebarProjectSortOrder, "manual">}:${"visible" | "all"}:${string}`) => {
    const firstColon = key.indexOf(":");
    const secondColon = key.indexOf(":", firstColon + 1);
    const sortOrder = key.slice(0, firstColon) as Exclude<SidebarProjectSortOrder, "manual">;
    const scope = key.slice(firstColon + 1, secondColon) as "visible" | "all";
    const environmentPart = key.slice(secondColon + 1);
    const scopedEnvironmentId = environmentPart === "" ? null : (environmentPart as EnvironmentId);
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
              delegatedUnderParent: scopeSidebarDelegatedUnderParent(
                scopedEnvironmentId,
                rawThreads,
                get(environmentThreadShells.delegatedUnderParentAtom),
              ),
            })
          : rawThreads;

      const maxThreadTimestampByKey = new Map<string, number>();
      for (const thread of threads) {
        if (thread.archivedAt !== null) continue;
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
  environmentId: EnvironmentId | null = null,
): ProjectSortRanks {
  return useAtomValue(
    sortOrder === "manual"
      ? EMPTY_PROJECT_SORT_RANKS_ATOM
      : projectSortRanksAtomFamily(`${sortOrder}:${scope}:${environmentId ?? ""}`),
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

export function useSidebarProjectGroupViews(
  environmentId: EnvironmentId | null = null,
  excludedEnvironmentIds?: ReadonlySet<EnvironmentId>,
) {
  const projects = useProjects();
  const { botProjectKeys, nonBotProjectKeys } = useAtomValue(botProjectMembershipAtom);
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const sortOrder = useClientSettings((s) => s.sidebarProjectSortOrder);
  const ranks = useProjectSortRanks(sortOrder, "visible", environmentId);
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const environments = useEnvironmentIdentities();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const resolve = useMessages();
  // Bot's fallback workspace can sit inside a real repository. Drop it before grouping, or the
  // two projects merge under one repository name instead of the repository keeping its own.
  const sidebarProjects = projects.filter(
    (project) => !isBotStandaloneProject(project, botProjectKeys, nonBotProjectKeys),
  );
  const orderedProjects = orderItemsByPreferredIds({
    items: sidebarProjects,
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
  const buildGroups = (visibleProjects: typeof ordered, excluded?: ReadonlySet<EnvironmentId>) =>
    buildSidebarProjectSnapshots(
      {
        projects: visibleProjects,
        excludedEnvironmentIds: excluded,
        groupScratchProjects: true,
        settings: groupingSettings,
        primaryEnvironmentId,
        resolveEnvironmentLabel: (environmentId) => labels.get(environmentId) ?? null,
      },
      resolve,
    );
  const ordered = sortOrder === "manual" ? orderedProjects : sidebarProjects;
  const allGroups = buildGroups(ordered);
  const allGroupsByKey = new Map(allGroups.map((group) => [group.projectKey, group] as const));
  const hasExcluded = (excludedEnvironmentIds?.size ?? 0) > 0;
  const visibleGroups =
    environmentId === null && !hasExcluded
      ? allGroups
      : buildGroups(
          environmentId === null
            ? ordered
            : ordered.filter((project) => project.environmentId === environmentId),
          excludedEnvironmentIds,
        ).map((group) => ({
          ...group,
          pinned: allGroupsByKey.get(group.projectKey)?.pinned ?? group.pinned,
        }));
  const projectGroups = sortLogicalProjectsByRanks(visibleGroups, ranks);
  return { allGroupsByKey, projectGroups };
}

export function useSidebarProjectGroups(excludedEnvironmentIds?: ReadonlySet<EnvironmentId>) {
  return useSidebarProjectGroupViews(null, excludedEnvironmentIds).projectGroups;
}
