import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import {
  pullRequestProjectRefKey,
  type EnvironmentPullRequestEntry,
  type MergedPullRequestList,
  pullRequestProjectQueries,
  type PullRequestHostAvailability,
} from "@t3tools/client-runtime/pull-request-list-merge";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  boundPullRequestFilters,
  combinePullRequestFilters,
  parsePullRequestQuery,
} from "@t3tools/client-runtime/pull-request-query";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestInvolvement,
  PullRequestListFilters,
  PullRequestListResult,
  PullRequestListState,
} from "@t3tools/contracts/pullRequest";
import { useEffect, useState } from "react";

import { useAllEnvironmentShellsBootstrapped, useProjects } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { markPullRequestProjectSelections } from "~/state/pullRequests";
import {
  applyPullRequestOverrides,
  findProjectForRepository,
  findScopedProject,
  matchesPullRequestFilters,
  readPullRequestDiffStat,
  pullRequestEntryKey,
  pullRequestEntryViewer,
  pullRequestEnvironmentSetKey,
  pullRequestHostActions,
  resolveProjectScope,
  resolveQueryEnvironmentIds,
  resolveSelectedEnvironmentId,
  sortPullRequestGroups,
  withDiffStat,
  type PullRequestDiffStats,
  type PullRequestGroup,
  type PullRequestListOverride,
} from "./pullRequestList.logic";
import type { PullRequestExpectedHost } from "./PullRequestListFilters";
import type { PullRequestListPreferences, PullRequestListSort } from "./pullRequestListPreferences";
import { pullRequestFilterProjects } from "@t3tools/client-runtime/pull-request-project-filter";
import {
  pullRequestProjectScopeIncludes,
  pullRequestScopeEnvironmentIds,
  pullRequestScopeQueries,
} from "@t3tools/client-runtime/pull-request-project-scopes";
import { pullRequestListEntryId } from "./pullRequestListGroups.logic";

export interface PullRequestsSearch extends PullRequestListPreferences {
  readonly selectedUrl?: string | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly host?: string | undefined;
  readonly repository?: string | undefined;
  readonly number?: number | undefined;
  readonly selectedProjectId?: ProjectId | undefined;
  readonly selectedHost?: string | undefined;
  readonly selectedEnvironmentId?: EnvironmentId | undefined;
}

const SEARCH_DEBOUNCE_MS = 250;
const UNREACHABLE_PHASES: ReadonlySet<EnvironmentConnectionPhase> = new Set([
  "offline",
  "reconnecting",
  "error",
  "unsupported",
]);

/** Which servers and projects the page reads, from the URL and what this client knows. */
export function usePullRequestScope(
  search: PullRequestsSearch,
  hostAvailability: PullRequestHostAvailability,
) {
  const { environments } = useEnvironments();
  const allProjects = useProjects();
  const projectsKnown = useAllEnvironmentShellsBootstrapped();
  const capableEnvironments = environments
    .filter((environment) => environment.serverConfig !== null)
    .toSorted((left, right) => left.environmentId.localeCompare(right.environmentId));
  const scopedEnvironmentId =
    capableEnvironments.find((environment) => environment.environmentId === search.environmentId)
      ?.environmentId ?? null;
  const knownEnvironmentIds = new Set(environments.map((environment) => environment.environmentId));
  const environmentIds = capableEnvironments
    .filter(
      (environment) =>
        scopedEnvironmentId === null || environment.environmentId === scopedEnvironmentId,
    )
    .map((environment) => environment.environmentId);
  const environmentKey = pullRequestEnvironmentSetKey(environmentIds);
  const capabilityKnown = environments.some((environment) => environment.serverConfig !== null);
  const pullRequestsSupported = environmentIds.length > 0;
  const projects = allProjects.filter(
    (project) => !project.isScratch && environmentIds.includes(project.environmentId),
  );
  const environmentLabels = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const scopedProjectId = search.projectScopes?.length
    ? undefined
    : resolveProjectScope(search.projectId, projects, projectsKnown);
  const scopedProject = findScopedProject(projects, scopedEnvironmentId, scopedProjectId);
  const scopedProjects = pullRequestFilterProjects(
    projects,
    environmentLabels,
    scopedProject,
    search.projectScopes?.map(({ projectId, environmentId }) => ({ id: projectId, environmentId })),
  );

  const selectedHost = search.selectedHost ?? search.host;
  // A named server still connecting is kept named rather than falling back: falling back while it
  // is merely not ready yet would resolve the project against whatever other server has answered,
  // which can be the wrong one where two servers share a project id.
  const selectedEnvironmentId = resolveSelectedEnvironmentId(
    search.selectedEnvironmentId,
    knownEnvironmentIds,
    scopedEnvironmentId,
  );
  const projectForRepository =
    search.repository === undefined
      ? undefined
      : findProjectForRepository(projects, {
          repository: search.repository,
          host: selectedHost,
          selectedEnvironmentId,
          scopedProjectId,
          scopedEnvironmentId,
        });
  const linkedProjectId = resolveProjectScope(search.selectedProjectId, projects, projectsKnown);
  const selectedProject =
    linkedProjectId === undefined && search.repository !== undefined
      ? projectForRepository
      : findScopedProject(projects, selectedEnvironmentId, linkedProjectId ?? scopedProjectId);
  const queryEnvironmentIds = search.projectScopes?.length
    ? pullRequestScopeEnvironmentIds(environmentIds, search.projectScopes)
    : resolveQueryEnvironmentIds(
        environmentIds,
        projects,
        scopedProject,
        scopedProjectId,
        projectsKnown,
      );
  const unreachable = new Set(
    environments.flatMap((environment) =>
      UNREACHABLE_PHASES.has(environment.connection.phase) ? [environment.environmentId] : [],
    ),
  );
  const queriesFor = (
    availability?: PullRequestHostAvailability,
  ): ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectIds?: ReadonlyArray<ProjectId>;
  }> => {
    if (search.projectScopes?.length) {
      const queries = pullRequestScopeQueries(queryEnvironmentIds, search.projectScopes);
      // Before any read is sent: their answers must not stand in for the servers' whole lists.
      markPullRequestProjectSelections(queries);
      return queries;
    }
    const plain = queryEnvironmentIds.map((environmentId) => ({ environmentId }));
    if (!projectsKnown || scopedProjectId !== undefined) return plain;
    return pullRequestProjectQueries(projects, queryEnvironmentIds, availability, unreachable);
  };
  const environmentQueries = queriesFor(hostAvailability);
  // What the page reads once a refresh forgets host reads; refresh must refetch these too.
  const preferredEnvironmentQueries = queriesFor();
  const assignmentKey = environmentQueries
    .map(({ environmentId, projectIds }) => `${environmentId}#${projectIds?.join("+") ?? "*"}`)
    .join("|");
  // The URL is user-controlled and stands in for the PR link until detail loads.
  const selectedLink = search.selectedUrl
    ? sourceControlClients.parseChangeRequestUrl(search.selectedUrl)?.link
    : undefined;
  const selectedUrl =
    selectedLink !== undefined &&
    selectedLink.number === search.number &&
    selectedLink.repository.toLowerCase() === search.repository?.toLowerCase()
      ? search.selectedUrl
      : undefined;
  const linkedSelection =
    search.repository && search.number && selectedProject
      ? {
          environmentId: selectedProject.environmentId,
          repository: search.repository,
          number: search.number,
          projectId: selectedProject.id,
          ...(selectedUrl ? { url: selectedUrl, revealUrl: selectedUrl } : {}),
          ...(selectedHost ? { host: selectedHost } : {}),
        }
      : null;
  const expectedHosts = (() => {
    const byHost = new Map<string, PullRequestExpectedHost & { projectKeys: string[] }>();
    for (const project of scopedProject ? [scopedProject] : scopedProjectId ? [] : projects) {
      if (
        search.projectScopes?.length &&
        !pullRequestProjectScopeIncludes(search.projectScopes, project)
      ) {
        continue;
      }
      const kind = project.repositoryIdentity?.provider;
      if (kind === undefined) continue;
      const host = sourceControlClients.changeRequestHost(project.repositoryIdentity, kind);
      const entry = byHost.get(host) ?? { host, kind, projectKeys: [] };
      entry.projectKeys.push(pullRequestProjectRefKey(project.environmentId, project.id));
      byHost.set(host, entry);
    }
    return [...byHost.values()];
  })();

  return {
    capableEnvironments,
    scopedEnvironmentId,
    environmentKey,
    capabilityKnown,
    pullRequestsSupported,
    projects,
    environmentLabels,
    scopedProjectId,
    scopedProject,
    scopedProjects,
    selectedProject,
    queryEnvironmentIds,
    environmentQueries,
    preferredEnvironmentQueries,
    assignmentKey,
    linkedSelection,
    expectedHosts,
    projectsKnown,
  };
}

export function usePullRequestQueryFilters(search: PullRequestsSearch, typedQuery: string) {
  const [sentQuery, setSentQuery] = useState(typedQuery);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounce timer that sends the typed query after SEARCH_DEBOUNCE_MS
  useEffect(() => {
    const timer = window.setTimeout(() => setSentQuery(typedQuery), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [typedQuery]);
  const typedParsed = parsePullRequestQuery(typedQuery);
  const sentParsed = parsePullRequestQuery(sentQuery);

  const menuFilters = {
    ...(search.draft ? { draft: search.draft } : {}),
    ...(search.review ? { review: search.review } : {}),
    ...(search.checks ? { checks: search.checks } : {}),
    ...(search.author ? { author: search.author } : {}),
    ...(search.labels ? { labels: search.labels.map((label) => [label]) } : {}),
  };
  const menuFiltered = Object.keys(menuFilters).length > 0;
  const filters = boundPullRequestFilters(
    combinePullRequestFilters(menuFilters, sentParsed.filters),
  );
  const hasFilters = Object.keys(filters).length > 0;
  const localFilters = combinePullRequestFilters(menuFilters, typedParsed.filters);
  const hasLocalFilters = Object.keys(localFilters).length > 0;
  return {
    sentQuery,
    submitQuery: (query: string) => setSentQuery(query.trim()),
    querySettled: typedQuery === sentQuery,
    typedParsed,
    sentParsed,
    menuFilters,
    menuFiltered,
    filters,
    hasFilters,
    localFilters,
    hasLocalFilters,
  };
}

function mergePullRequestHosts<
  Host extends PullRequestExpectedHost & { readonly projectKeys?: ReadonlyArray<string> },
>(
  base: ReadonlyArray<Host>,
  incoming: PullRequestListResult["providers"],
  refined?: ReadonlySet<string>,
) {
  const byHost = new Map(incoming.map((e) => [e.host.toLowerCase(), e] as const));
  const seen = new Set(base.map((e) => e.host.toLowerCase()));
  return [
    ...base.flatMap(
      (e) =>
        byHost.get(e.host.toLowerCase()) ??
        (e.projectKeys?.length && e.projectKeys.every((k) => refined?.has(k)) ? [] : e),
    ),
    ...[...byHost.values()].filter((e) => !seen.has(e.host.toLowerCase())),
  ];
}

/**
 * The hosts the list has answered for (kept while a host filter narrows the answer), and the
 * groups as shown with measured sizes, optimistic actions, and the reader's sort.
 */
export function usePullRequestDisplayGroups({
  answered,
  allHostsAnswered,
  host,
  hostScopeKey,
  expectedHosts,
  groups,
  statsByRow,
  overrides,
  state,
  localFilters,
  hasLocalFilters,
  viewers,
  sort,
  text,
  involvement,
}: {
  answered: MergedPullRequestList | null;
  allHostsAnswered: boolean;
  host: string | undefined;
  hostScopeKey: string;
  expectedHosts: ReturnType<typeof usePullRequestScope>["expectedHosts"];
  groups: ReadonlyArray<PullRequestGroup<EnvironmentPullRequestEntry>>;
  statsByRow: PullRequestDiffStats;
  overrides: ReadonlyMap<string, PullRequestListOverride>;
  state: PullRequestListState;
  localFilters: PullRequestListFilters;
  hasLocalFilters: boolean;
  viewers: PullRequestListResult["viewers"];
  sort: PullRequestListSort;
  text: string;
  involvement: PullRequestInvolvement;
}) {
  const [hostsState, setHostsState] = useState<{
    readonly scope: string;
    readonly source: MergedPullRequestList | null;
    readonly complete: boolean;
    readonly hosts: PullRequestListResult["providers"];
    readonly refined?: ReadonlySet<string> | undefined;
  }>({ scope: hostScopeKey, source: null, complete: false, hosts: [] });
  const sameScope = hostsState.scope === hostScopeKey;
  const complete = !host && allHostsAnswered && !!answered?.providers.length;
  const nextComplete = (sameScope && hostsState.complete) || complete;
  const dirty =
    answered && (hostsState.source !== answered || hostsState.complete !== nextComplete);
  if (!sameScope || dirty) {
    const reset = !sameScope || complete;
    const providers = answered?.providers ?? [];
    const prevRefined = reset ? [] : (hostsState.refined ?? []);
    setHostsState({
      scope: hostScopeKey,
      source: answered,
      complete: nextComplete,
      hosts: reset ? providers : mergePullRequestHosts(hostsState.hosts, providers),
      refined: new Set([...prevRefined, ...(answered?.refinedProjectKeys ?? [])]),
    });
  }
  const { hosts, refined } = sameScope ? hostsState : { hosts: [], refined: undefined };
  const hostEntries =
    sameScope && hostsState.complete ? hosts : mergePullRequestHosts(expectedHosts, hosts, refined);
  const displayGroups = (() => {
    const enriched = groups.map((group) => {
      const overridden = applyPullRequestOverrides(
        group.entries.map((entry) => withDiffStat(entry, statsByRow)),
        overrides,
        pullRequestEntryKey,
        state,
      );
      return {
        ...group,
        entries:
          hasLocalFilters && overrides.size > 0
            ? overridden.filter(
                (entry) =>
                  !overrides.has(pullRequestEntryKey(entry)) ||
                  matchesPullRequestFilters(
                    entry,
                    localFilters,
                    pullRequestEntryViewer(entry, viewers),
                  ),
              )
            : overridden,
      };
    });
    return sortPullRequestGroups(
      enriched,
      sort,
      text,
      (entry) =>
        entry.additions + entry.deletions > 0 ||
        readPullRequestDiffStat(statsByRow, entry) !== undefined,
      involvement,
    );
  })();
  const shownCount = displayGroups.reduce((count, group) => count + group.entries.length, 0);
  const hostActionsOf = pullRequestHostActions(hosts);
  const closeSweepRows = new Map(
    displayGroups.flatMap((group) =>
      group.entries.map(
        (entry) => [pullRequestEntryKey(entry), { entry, groupKey: group.key }] as const,
      ),
    ),
  );
  const listedPullRequestsBySurface = new Map(
    displayGroups.flatMap((group) =>
      group.entries.map((entry) => [pullRequestListEntryId(entry), entry] as const),
    ),
  );

  return {
    hostEntries,
    displayGroups,
    shownCount,
    hostActionsOf,
    closeSweepRows,
    listedPullRequestsBySurface,
  };
}
