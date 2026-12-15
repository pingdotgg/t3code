import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type ProjectId,
  type ScopedProjectRef,
  type UsageDay,
  type WorkspaceUsageStats,
  type WorkspaceUsageStatsInput,
} from "@t3tools/contracts";
import { makeWindow } from "@t3tools/shared/usageFormat";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState } from "react";

import {
  mergeWorkspaceUsageStats,
  type MergedWorkspaceUsageStats,
} from "../components/chat/DraftHeroOverviewCard.logic";
import { useNowMinute } from "../hooks/useNowMinute";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession, sessionHasScope } from "./session";

export type WorkspaceUsageRange = "all" | "30d" | "7d";

const MAX_CACHED_MERGED_QUERIES = 32;

interface EnvironmentWorkspaceUsageStatus {
  readonly environmentId: EnvironmentId;
  readonly isPending: boolean;
  readonly hasError: boolean;
  readonly stats: WorkspaceUsageStats | null;
}

interface WorkspaceUsageQuerySpec {
  readonly timeZone: string;
  readonly sinceDay?: UsageDay;
  readonly untilDay?: UsageDay;
  readonly projectIdsByEnv: ReadonlyArray<
    readonly [EnvironmentId, ReadonlyArray<ProjectId>]
  > | null;
}

const EMPTY_STATUSES_ATOM = Atom.make<readonly EnvironmentWorkspaceUsageStatus[]>([]);

// Keeps the latest merged overview stats per connected-environment set + query so reopening a new
// thread renders immediately without skeleton or opacity flashes while SWR refreshes in background.
const cachedMergedUsageByKey = new Map<string, MergedWorkspaceUsageStats>();

function readCachedMergedUsage(cacheKey: string): MergedWorkspaceUsageStats | null {
  const existing = cachedMergedUsageByKey.get(cacheKey);
  if (existing === undefined) return null;
  cachedMergedUsageByKey.delete(cacheKey);
  cachedMergedUsageByKey.set(cacheKey, existing);
  return existing;
}

function writeCachedMergedUsage(cacheKey: string, merged: MergedWorkspaceUsageStats): void {
  cachedMergedUsageByKey.delete(cacheKey);
  cachedMergedUsageByKey.set(cacheKey, merged);
  if (cachedMergedUsageByKey.size > MAX_CACHED_MERGED_QUERIES) {
    const oldestKey = cachedMergedUsageByKey.keys().next().value;
    if (oldestKey !== undefined) {
      cachedMergedUsageByKey.delete(oldestKey);
    }
  }
}

export function clearWorkspaceUsageCache(): void {
  cachedMergedUsageByKey.clear();
}

const workspaceUsageByQueryAtom = Atom.family((queryKey: string) =>
  Atom.make((get): readonly EnvironmentWorkspaceUsageStatus[] => {
    const spec = JSON.parse(queryKey) as WorkspaceUsageQuerySpec;
    const projectMap = spec.projectIdsByEnv === null ? null : new Map(spec.projectIdsByEnv);
    const presentations = get(environmentPresentations.presentationsAtom);

    const statuses: EnvironmentWorkspaceUsageStatus[] = [];
    for (const [environmentId, presentation] of presentations) {
      if (presentation.connection.phase !== "connected") continue;
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      if (!sessionHasScope(sessionResult, AuthOrchestrationReadScope)) continue;

      const projectIds = projectMap?.get(environmentId);
      if (projectMap !== null && (projectIds === undefined || projectIds.length === 0)) continue;

      const input: WorkspaceUsageStatsInput = {
        timeZone: spec.timeZone,
        ...(spec.sinceDay === undefined ? {} : { sinceDay: spec.sinceDay }),
        ...(spec.untilDay === undefined ? {} : { untilDay: spec.untilDay }),
        ...(projectIds === undefined ? {} : { projectIds }),
      };
      const result = get(serverEnvironment.workspaceUsageStats({ environmentId, input }));
      statuses.push({
        environmentId,
        isPending: result.waiting,
        hasError: result._tag === "Failure",
        stats: AsyncResult.getOrElse(result, () => null),
      });
    }
    return statuses;
  }).pipe(Atom.withLabel(`web-workspace-usage:${queryKey}`)),
);

function buildProjectIdsByEnv(
  selectedProjectRefs: readonly ScopedProjectRef[] | null,
): ReadonlyArray<readonly [EnvironmentId, ReadonlyArray<ProjectId>]> | null {
  if (selectedProjectRefs === null) return null;
  const grouped = new Map<EnvironmentId, Set<ProjectId>>();
  for (const ref of selectedProjectRefs) {
    let set = grouped.get(ref.environmentId);
    if (set === undefined) {
      set = new Set();
      grouped.set(ref.environmentId, set);
    }
    set.add(ref.projectId);
  }
  return [...grouped.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([environmentId, projectIds]) => [
      environmentId,
      [...projectIds].toSorted((left, right) => left.localeCompare(right)),
    ]);
}

function buildQuerySpec(
  range: WorkspaceUsageRange,
  selectedProjectRefs: readonly ScopedProjectRef[] | null,
  nowMs: number,
): { readonly todayDay: UsageDay; readonly queryKey: string } {
  const window = makeWindow(range === "7d" ? 7 : 30, new Date(nowMs), "day");
  const spec: WorkspaceUsageQuerySpec = {
    timeZone: window.timeZone,
    ...(range === "all" ? {} : { sinceDay: window.sinceDay, untilDay: window.untilDay }),
    projectIdsByEnv: buildProjectIdsByEnv(selectedProjectRefs),
  };
  return {
    todayDay: window.untilDay,
    queryKey: JSON.stringify(spec),
  };
}

export interface WorkspaceUsageView {
  readonly todayDay: UsageDay;
  readonly merged: MergedWorkspaceUsageStats;
  readonly isPending: boolean;
  readonly isRefreshing: boolean;
  readonly hasError: boolean;
}

export function resolveWorkspaceUsageViewState(input: {
  readonly queryKey: string;
  readonly statuses: readonly EnvironmentWorkspaceUsageStatus[];
  readonly currentMerged: MergedWorkspaceUsageStats;
  readonly answeredCount: number;
  readonly stillReporting: number;
  readonly hasError: boolean;
  readonly cachedForCurrentKey: MergedWorkspaceUsageStats | null;
  readonly lastAnswered: {
    readonly queryKey: string;
    readonly merged: MergedWorkspaceUsageStats;
  } | null;
}): Omit<WorkspaceUsageView, "todayDay"> {
  const hasDataForCurrentKey = input.answeredCount > 0 || input.cachedForCurrentKey !== null;
  const isPending =
    !hasDataForCurrentKey && input.stillReporting > 0 && input.lastAnswered === null;
  // Dim only when showing a different filter's previous answer while the newly selected filter loads.
  const isRefreshing =
    !hasDataForCurrentKey && input.stillReporting > 0 && input.lastAnswered !== null;
  const merged =
    input.answeredCount > 0
      ? input.currentMerged
      : input.cachedForCurrentKey !== null
        ? input.cachedForCurrentKey
        : input.lastAnswered !== null && input.stillReporting > 0
          ? input.lastAnswered.merged
          : input.currentMerged;

  return {
    merged,
    isPending,
    isRefreshing,
    hasError: input.hasError && !hasDataForCurrentKey,
  };
}

export function useWorkspaceUsageStats({
  range,
  selectedProjectRefs,
  enabled = true,
}: {
  readonly range: WorkspaceUsageRange;
  readonly selectedProjectRefs: readonly ScopedProjectRef[] | null;
  readonly enabled?: boolean;
}): WorkspaceUsageView {
  // Re-evaluate local calendar day boundaries across midnight while staying stable within a minute.
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00Z`);
  const { todayDay, queryKey } = buildQuerySpec(range, selectedProjectRefs, nowMs);
  const statuses = useAtomValue(
    enabled ? workspaceUsageByQueryAtom(queryKey) : EMPTY_STATUSES_ATOM,
  );

  const answered = statuses.flatMap((entry) => (entry.stats === null ? [] : [entry.stats]));
  const mergedCurrent = mergeWorkspaceUsageStats(answered);

  const [derived, setDerived] = useState<{
    readonly statuses: typeof statuses;
    readonly merged: MergedWorkspaceUsageStats;
  }>(() => ({ statuses, merged: mergedCurrent }));
  let currentMerged = derived.merged;
  if (derived.statuses !== statuses) {
    currentMerged = mergedCurrent;
    setDerived({ statuses, merged: mergedCurrent });
  }

  const answeredCount = answered.length;
  const stillReporting = statuses.filter((entry) => entry.stats === null && !entry.hasError).length;
  const hasError =
    answeredCount === 0 && stillReporting === 0 && statuses.some((entry) => entry.hasError);

  const envScopeKey = statuses
    .map((entry) => entry.environmentId)
    .toSorted((left, right) => left.localeCompare(right))
    .join(",");
  const cacheKey = envScopeKey.length > 0 ? `${envScopeKey}\0${queryKey}` : null;
  const cachedForCurrentKey = cacheKey === null ? null : readCachedMergedUsage(cacheKey);
  if (
    cacheKey !== null &&
    answeredCount > 0 &&
    (stillReporting === 0 || cachedForCurrentKey === null)
  ) {
    writeCachedMergedUsage(cacheKey, currentMerged);
  }

  const [lastAnswered, setLastAnswered] = useState<{
    readonly queryKey: string;
    readonly merged: MergedWorkspaceUsageStats;
  } | null>(() =>
    cachedForCurrentKey === null ? null : { queryKey, merged: cachedForCurrentKey },
  );
  const resolvedCurrent = answeredCount > 0 ? currentMerged : cachedForCurrentKey;
  if (
    resolvedCurrent !== null &&
    (lastAnswered?.merged !== resolvedCurrent || lastAnswered.queryKey !== queryKey)
  ) {
    setLastAnswered({ queryKey, merged: resolvedCurrent });
  }

  const view = resolveWorkspaceUsageViewState({
    queryKey,
    statuses,
    currentMerged,
    answeredCount,
    stillReporting,
    hasError,
    cachedForCurrentKey,
    lastAnswered,
  });

  return {
    todayDay,
    ...view,
  };
}
