import { useAtomValue } from "@effect/atom-react";
import { AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { GroupMetricsReport } from "@t3tools/contracts/usage";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react";

import { useClientSettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  profileIncludesAllProjects,
  projectsInProfile,
  useSidebarProfiles,
  type SidebarProfile,
} from "../../sidebarProfiles";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import type { Project } from "../../types";
import { buildGroupsViewModel, type GroupsDashboardViewModel } from "./groupMetricsViewModel";
import { useGroupQuotaStore } from "./groupQuotaStore";
import { useProjectModelPolicyStore } from "./projectPolicyStore";

const DEFAULT_TIME_ZONE = new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

interface EnvironmentGroupMetricsEntry {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly canReadDiagnostics: boolean;
  readonly isPending: boolean;
  readonly failed: boolean;
  readonly report: GroupMetricsReport | null;
  readonly updatedAt: number;
}

const groupMetricsByFilterAtom = Atom.family((filterKey: string) =>
  Atom.make((get): ReadonlyArray<EnvironmentGroupMetricsEntry> => {
    const parsed = JSON.parse(filterKey) as { windowDays: number; timeZone: string };
    const presentations = get(environmentPresentations.presentationsAtom);
    const entries: EnvironmentGroupMetricsEntry[] = [];

    for (const [environmentId, presentation] of presentations.entries()) {
      const canRead = readEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
      if (!canRead) {
        entries.push({
          environmentId,
          label: presentation.entry.target.label,
          canReadDiagnostics: false,
          isPending: false,
          failed: false,
          report: null,
          updatedAt: 0,
        });
        continue;
      }
      const result = get(
        serverEnvironment.groupMetrics({
          environmentId,
          input: { windowDays: parsed.windowDays, timeZone: parsed.timeZone },
        }),
      );
      const report = AsyncResult.getOrElse(result, () => null);
      const updatedAt =
        result._tag === "Success"
          ? result.timestamp
          : result._tag === "Failure" && result.previousSuccess._tag === "Some"
            ? result.previousSuccess.value.timestamp
            : 0;
      entries.push({
        environmentId,
        label: presentation.entry.target.label,
        canReadDiagnostics: true,
        isPending: result.waiting,
        failed: result._tag === "Failure",
        report,
        updatedAt,
      });
    }

    return entries;
  }).pipe(Atom.withLabel(`web-groups:metrics:${filterKey}`)),
);

export interface UseGroupMetricsDataResult {
  readonly viewModel: GroupsDashboardViewModel;
  readonly projects: ReadonlyArray<Project>;
  readonly quotaStore: ReturnType<typeof useGroupQuotaStore>;
  readonly policyStore: ReturnType<typeof useProjectModelPolicyStore>;
  readonly environments: ReadonlyArray<EnvironmentGroupMetricsEntry>;
  readonly isPending: boolean;
  readonly hasError: boolean;
  readonly errorMessage: string | null;
  readonly lastUpdatedAt: number;
  readonly activeSidebarProfile: SidebarProfile | null;
  readonly activeSidebarProfileName: string | null;
  readonly usdToIdrRate: number;
  readonly refresh: () => void;
}

export function useGroupMetricsData(windowDays: 1 | 7 | 30 = 7): UseGroupMetricsDataResult {
  const messages = useMessages();
  const timeZone = DEFAULT_TIME_ZONE;
  const filterKey = JSON.stringify({ windowDays, timeZone });
  const environments = useAtomValue(groupMetricsByFilterAtom(filterKey));
  const allProjects = useProjects();
  const shells = useQuietThreadShells(true);
  const sidebarProfiles = useSidebarProfiles();
  const quotaStore = useGroupQuotaStore();
  const policyStore = useProjectModelPolicyStore();
  const usdToIdrRate = useClientSettings((s) => s.usageUsdToIdrRate);
  const subscriptionPriceOverrides = useClientSettings((s) => s.usageSubscriptionPricesUsd);
  const nowMinute = useNowMinute();
  const parsedNowMs = Date.parse(`${nowMinute}:00Z`);

  const activeSidebarProfile = sidebarProfiles.active;
  const includesAllProjects = profileIncludesAllProjects(activeSidebarProfile);
  const allowedProjectKeys =
    activeSidebarProfile && !includesAllProjects
      ? new Set(activeSidebarProfile.projects.map((p) => `${p.environmentId}:${p.projectId}`))
      : null;

  const reports = environments.flatMap((env) =>
    env.report ? [{ environmentId: env.environmentId, report: env.report }] : [],
  );

  const lastUpdatedAt = environments.reduce((max, env) => Math.max(max, env.updatedAt), 0);
  const viewModel = buildGroupsViewModel({
    reports,
    shells,
    allowedProjectKeys,
    profile: quotaStore.activeProfile,
    usdToIdrRate,
    subscriptionPriceOverrides,
    nowMs: Number.isFinite(parsedNowMs) ? parsedNowMs : lastUpdatedAt,
  });

  const projectKeysWithThreads = new Set<string>();
  const recordGroupThreads = (
    threads: ReadonlyArray<{ environmentId: string | null; projectId: string | null }>,
  ) => {
    for (const thread of threads) {
      if (!thread.projectId) continue;
      projectKeysWithThreads.add(thread.projectId);
      if (thread.environmentId) {
        projectKeysWithThreads.add(`${thread.environmentId}:${thread.projectId}`);
      }
    }
  };
  for (const group of viewModel.groups) recordGroupThreads(group.threads);
  if (viewModel.ungrouped) recordGroupThreads(viewModel.ungrouped.threads);

  const projects = projectsInProfile(allProjects, activeSidebarProfile).filter((project) => {
    if (!project.archivedAt) return true;
    return (
      projectKeysWithThreads.has(`${project.environmentId}:${project.id}`) ||
      projectKeysWithThreads.has(project.id)
    );
  });

  const isPending = environments.some(
    (env) => env.canReadDiagnostics && env.isPending && env.report === null,
  );
  const firstFailed = environments.some((env) => env.failed);
  const firstError = firstFailed
    ? messages(msg("Group metrics could not be read from this environment."))
    : null;

  const refresh = () => {
    const input = { windowDays, timeZone };
    for (const env of environments) {
      if (
        env.canReadDiagnostics &&
        readEnvironmentScope(env.environmentId, AuthDiagnosticsReadScope)
      ) {
        appAtomRegistry.refresh(
          serverEnvironment.groupMetrics({ environmentId: env.environmentId, input }),
        );
      }
    }
  };

  return {
    viewModel,
    projects,
    quotaStore,
    policyStore,
    environments,
    isPending,
    hasError: firstError !== null && reports.length === 0,
    errorMessage: firstError,
    lastUpdatedAt,
    activeSidebarProfile,
    activeSidebarProfileName: activeSidebarProfile?.name ?? null,
    usdToIdrRate,
    refresh,
  };
}
