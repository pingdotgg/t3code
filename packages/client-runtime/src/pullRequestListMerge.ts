import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import {
  PULL_REQUEST_LIST_PROJECT_LIMIT,
  type PullRequestListCursors,
  type PullRequestListEntry,
  type PullRequestListProjectError,
  type PullRequestListResult,
  type PullRequestProviderSummary,
} from "@t3tools/contracts/pullRequest";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";

import { pullRequestListEntryRepositoryKey } from "./pullRequestList.ts";
import { sourceControlClients } from "./sourceControlClients.ts";
import { toSortableTimestamp } from "./state/threadSort.ts";

export interface EnvironmentPullRequestEntry extends PullRequestListEntry {
  readonly environmentId: EnvironmentId;
}

export interface EnvironmentPullRequestError extends PullRequestListProjectError {
  readonly environmentId: EnvironmentId;
}

export const pullRequestProjectRefKey = (environmentId: EnvironmentId, projectId: ProjectId) =>
  JSON.stringify([environmentId, projectId]);

/** Newest update first; a row without a readable time goes last. */
export function comparePullRequestsByRecency(
  left: PullRequestListEntry,
  right: PullRequestListEntry,
) {
  return compareUpdateTimestamps(
    toSortableTimestamp(left.updatedAt),
    toSortableTimestamp(right.updatedAt),
  );
}

/** `comparePullRequestsByRecency` on update times already parsed with `toSortableTimestamp`. */
export function compareUpdateTimestamps(left: number | null, right: number | null) {
  if (left === null || right === null) return Number(left === null) - Number(right === null);
  return right - left;
}

/** Same order as sorting with `comparePullRequestsByRecency`, parsing each row's time once. */
export function sortPullRequestsByRecency<Entry extends PullRequestListEntry>(
  entries: ReadonlyArray<Entry>,
): Array<Entry> {
  return entries
    .map((entry) => ({ entry, updated: toSortableTimestamp(entry.updatedAt) }))
    .sort((left, right) => compareUpdateTimestamps(left.updated, right.updated))
    .map(({ entry }) => entry);
}

export interface MergedPullRequestList {
  /** Each environment's viewer per host, keyed `${environmentId} ${host}`. */
  readonly viewers: Readonly<Record<string, string>>;
  readonly providers: PullRequestListResult["providers"];
  /** `[environmentId, projectId]` keys of the projects a host answered for. */
  readonly refinedProjectKeys: ReadonlySet<string>;
  readonly entries: ReadonlyArray<EnvironmentPullRequestEntry>;
  readonly errors: ReadonlyArray<EnvironmentPullRequestError>;
  readonly truncated: boolean;
  readonly nextCursors: Readonly<Record<string, PullRequestListCursors>>;
  readonly truncatedEnvironments: ReadonlyArray<string>;
}

/**
 * The first environment to answer keeps a pull request several
 * read (a newer copy from that same environment replaces it), a host's providers add up, and the
 * rows are sorted newest first.
 */
export function mergePullRequestLists(
  answers: ReadonlyArray<readonly [EnvironmentId, PullRequestListResult]>,
): MergedPullRequestList | null {
  if (answers.length === 0) return null;
  const viewers: Record<string, string> = {};
  const truncatedEnvironments = new Set<string>();
  const providers = new Map<string, PullRequestListResult["providers"][number]>();
  const refinedProjectKeys = new Set<string>();
  const entries = new Map<string, EnvironmentPullRequestEntry>();
  const errors: EnvironmentPullRequestError[] = [];
  const nextCursors: Record<string, PullRequestListCursors> = {};
  let truncated = false;
  for (const [environmentId, answer] of answers) {
    for (const [host, login] of Object.entries(answer.viewers)) {
      viewers[`${environmentId} ${host}`] = login;
    }
    for (const provider of answer.providers) {
      for (const id of provider.projectIds ?? [])
        refinedProjectKeys.add(pullRequestProjectRefKey(environmentId, id));
      const held = providers.get(provider.host);
      providers.set(
        provider.host,
        held === undefined
          ? provider
          : {
              ...(held.configured ? held : provider),
              projectCount: held.projectCount + provider.projectCount,
              searchesOnHost: held.searchesOnHost && provider.searchesOnHost,
              configured: held.configured || provider.configured,
            },
      );
    }
    for (const entry of answer.entries) {
      const held = entries.get(entry.url);
      if (
        held === undefined ||
        (held.environmentId === environmentId && comparePullRequestsByRecency(entry, held) < 0)
      ) {
        entries.set(entry.url, { ...entry, environmentId });
      }
    }
    errors.push(...answer.errors.map((error) => ({ ...error, environmentId })));
    truncated ||= answer.truncated;
    if (answer.truncated) truncatedEnvironments.add(environmentId);
    if (Object.keys(answer.nextCursors).length > 0) {
      nextCursors[environmentId] = { ...nextCursors[environmentId], ...answer.nextCursors };
    }
  }
  const merged =
    entries.size < 2
      ? Array.from(entries.values())
      : Array.from(entries.values(), (entry) => ({
          entry,
          updatedAtMs: toSortableTimestamp(entry.updatedAt) ?? Number.NEGATIVE_INFINITY,
        }))
          // Equal times compare as 0 explicitly: -Infinity minus -Infinity is NaN.
          .sort((left, right) =>
            right.updatedAtMs === left.updatedAtMs ? 0 : right.updatedAtMs - left.updatedAtMs,
          )
          .map(({ entry }) => entry);
  return {
    viewers,
    providers: [...providers.values()],
    refinedProjectKeys,
    entries: merged,
    errors,
    truncated,
    nextCursors,
    truncatedEnvironments: [...truncatedEnvironments],
  };
}

export interface AssignableProject {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly archivedAt?: string | null | undefined;
  readonly repositoryIdentity?:
    | Partial<Pick<RepositoryIdentity, "canonicalKey" | "provider" | "locator">>
    | null
    | undefined;
}

/** A held answer can outlive its query. A missing project, though, can just be offline. */
export function pullRequestInboxFilter(
  projects: ReadonlyArray<AssignableProject>,
  projectId: string | undefined,
) {
  if (projectId !== undefined) return undefined;
  const archived = new Set<string>();
  for (const project of projects) {
    if (project.archivedAt != null)
      archived.add(pullRequestProjectRefKey(project.environmentId, project.id));
  }
  if (archived.size === 0) return undefined;

  // Older servers list a shared repository under its first checkout, even if archived. Current ones
  // send no such row, so the repositories are read only when one turns up.
  let active: Map<EnvironmentId, Set<string>> | undefined;
  const activeRepositories = () => {
    if (active !== undefined) return active;
    active = new Map();
    for (const project of projects) {
      if (project.archivedAt != null) continue;
      const key = pullRequestRepositoryKey(project);
      if (!key) continue;
      const repositories = active.get(project.environmentId) ?? new Set<string>();
      repositories.add(sourceControlClients.canonicalRepositoryKey(key));
      active.set(project.environmentId, repositories);
    }
    return active;
  };
  return (
    row:
      | EnvironmentPullRequestEntry
      | { readonly environmentId: EnvironmentId; readonly projectId?: ProjectId },
  ) => {
    if (
      row.projectId === undefined ||
      !archived.has(pullRequestProjectRefKey(row.environmentId, row.projectId))
    )
      return true;
    if (!("repository" in row)) return false;
    return (
      activeRepositories().get(row.environmentId)?.has(pullRequestListEntryRepositoryKey(row)) ??
      false
    );
  };
}

export interface PullRequestHostRead {
  readonly observedAt: number;
  readonly resetAt?: number;
  readonly hosts: ReadonlyMap<
    string,
    { readonly configured: boolean; readonly observedAt: number }
  >;
  readonly projectHosts: ReadonlyMap<
    ProjectId,
    { readonly host: string; readonly observedAt: number }
  >;
}

export type PullRequestHostAvailability = ReadonlyMap<
  EnvironmentId,
  Pick<PullRequestHostRead, "hosts" | "projectHosts">
>;

/** A refresh forgets what the hosts answered before it. */
export function resetPullRequestHosts(
  previous: ReadonlyMap<EnvironmentId, PullRequestHostRead>,
): ReadonlyMap<EnvironmentId, PullRequestHostRead> {
  return new Map(
    [...previous].map(([id, read]) => [
      id,
      { ...read, resetAt: read.observedAt, hosts: new Map(), projectHosts: new Map() },
    ]),
  );
}

/** Which hosts each environment can read, newest answer wins. */
export function rememberPullRequestHosts(
  previous: ReadonlyMap<EnvironmentId, PullRequestHostRead>,
  observations: ReadonlyArray<
    readonly [
      EnvironmentId,
      { readonly providers: ReadonlyArray<PullRequestProviderSummary> },
      number,
    ]
  >,
): ReadonlyMap<EnvironmentId, PullRequestHostRead> {
  const activeHosts = new Map<
    EnvironmentId,
    Map<string, { configured: boolean; observedAt: number }>
  >();
  for (const [environmentId, { providers }, observedAt] of observations) {
    if (observedAt <= (previous.get(environmentId)?.resetAt ?? -Infinity)) continue;
    let hosts = activeHosts.get(environmentId);
    if (hosts === undefined) {
      hosts = new Map();
      activeHosts.set(environmentId, hosts);
    }
    for (const provider of providers) {
      const host = provider.host.toLowerCase();
      const held = hosts.get(host);
      hosts.set(host, {
        configured: provider.configured || held?.configured === true,
        observedAt: Math.max(observedAt, held?.observedAt ?? -Infinity),
      });
    }
  }
  let next = previous;
  for (const [environmentId, { providers }, observedAt] of observations) {
    const before = next.get(environmentId);
    if (observedAt <= (before?.resetAt ?? -Infinity)) continue;
    const hosts = new Map(before?.hosts);
    const projectHosts = new Map(before?.projectHosts);
    let changed = false;
    let latestObservedAt = observedAt;
    for (const provider of providers) {
      const host = provider.host.toLowerCase();
      const active = activeHosts.get(environmentId)?.get(host);
      if (active === undefined) continue;
      const held = hosts.get(host);
      if (
        active.observedAt > (held?.observedAt ?? -Infinity) ||
        (active.observedAt === held?.observedAt && active.configured && !held.configured)
      ) {
        hosts.set(host, active);
        latestObservedAt = Math.max(latestObservedAt, active.observedAt);
        changed = true;
      }
      for (const projectId of provider.projectIds ?? []) {
        if (observedAt > (projectHosts.get(projectId)?.observedAt ?? -Infinity)) {
          projectHosts.set(projectId, { host, observedAt });
          changed = true;
        }
      }
    }
    if (!changed) continue;
    next = new Map(next).set(environmentId, {
      ...before,
      observedAt: Math.max(before?.observedAt ?? -Infinity, latestObservedAt),
      hosts,
      projectHosts,
    });
  }
  return next;
}

export const pullRequestRepositoryKey = (project: AssignableProject): string | undefined =>
  project.repositoryIdentity?.canonicalKey?.toLowerCase();

/**
 * A repository checked out on several environments is
 * read by one of them, the cheapest (reachable, its host readable), then the preferred, then the
 * first in order.
 */
export function assignProjectsToEnvironments(
  projects: ReadonlyArray<AssignableProject>,
  environmentIds: ReadonlyArray<EnvironmentId>,
  preferredEnvironmentId?: EnvironmentId | null,
  hostAvailability?: PullRequestHostAvailability,
  unreachableEnvironmentIds: ReadonlySet<EnvironmentId> = new Set(),
): Map<EnvironmentId, ProjectId[]> {
  const rank = new Map(environmentIds.map((id, index) => [id, index] as const));
  const owner = new Map<string, AssignableProject>();
  const unreadable = (project: AssignableProject) => {
    const availability = hostAvailability?.get(project.environmentId);
    const host =
      availability?.projectHosts.get(project.id)?.host ??
      sourceControlClients.changeRequestHost(
        project.repositoryIdentity,
        (project.repositoryIdentity?.provider ?? "unknown") as SourceControlProviderKind,
      );
    return availability?.hosts.get(host)?.configured === false;
  };
  const cost = (project: AssignableProject) =>
    (unreachableEnvironmentIds.has(project.environmentId) ? 2 : 0) + (unreadable(project) ? 1 : 0);
  for (const project of projects) {
    const key = pullRequestRepositoryKey(project);
    if (!key) continue;
    const environmentRank = rank.get(project.environmentId);
    if (environmentRank === undefined) continue;
    const current = owner.get(key);
    if (current === undefined) {
      owner.set(key, project);
      continue;
    }
    const currentCost = cost(current);
    const candidateCost = cost(project);
    if (currentCost !== candidateCost) {
      if (candidateCost < currentCost) owner.set(key, project);
      continue;
    }
    if (current.environmentId === preferredEnvironmentId) continue;
    if (
      project.environmentId === preferredEnvironmentId ||
      environmentRank < (rank.get(current.environmentId) ?? Number.MAX_SAFE_INTEGER)
    ) {
      owner.set(key, project);
    }
  }
  const assignment = new Map<EnvironmentId, ProjectId[]>();
  for (const project of projects) {
    if (!rank.has(project.environmentId)) continue;
    const key = pullRequestRepositoryKey(project);
    if (key && owner.get(key)?.environmentId !== project.environmentId) continue;
    const listed = assignment.get(project.environmentId);
    if (listed === undefined) assignment.set(project.environmentId, [project.id]);
    else listed.push(project.id);
  }
  return assignment;
}

/**
 * The reads a list across environments makes, each project
 * on its one environment. An environment that reads all its projects asks for all of them; one
 * that reads some names them, at most a hundred per read; one that reads none is not asked.
 * Archived projects are left out, as the server does when it is asked for all of them.
 */
export function pullRequestProjectQueries(
  allProjects: ReadonlyArray<AssignableProject>,
  environmentIds: ReadonlyArray<EnvironmentId>,
  hostAvailability?: PullRequestHostAvailability,
  unreachableEnvironmentIds?: ReadonlySet<EnvironmentId>,
): ReadonlyArray<{
  readonly environmentId: EnvironmentId;
  readonly projectIds?: ReadonlyArray<ProjectId>;
}> {
  const active = allProjects.filter((project) => project.archivedAt == null);
  // Still asked with only archived ones left: the empty answer is what clears the rows on screen.
  const projects = active.length > 0 ? active : allProjects;
  const assignment = assignProjectsToEnvironments(
    projects,
    environmentIds,
    environmentIds[0],
    hostAvailability,
    unreachableEnvironmentIds,
  );
  const totals = new Map<EnvironmentId, number>();
  for (const project of projects)
    totals.set(project.environmentId, (totals.get(project.environmentId) ?? 0) + 1);
  return environmentIds.flatMap((environmentId) => {
    const projectIds = assignment.get(environmentId);
    if (projectIds === undefined) return [];
    if (active.length === 0 || projectIds.length === totals.get(environmentId))
      return [{ environmentId }];
    const queries: Array<{ environmentId: EnvironmentId; projectIds: ReadonlyArray<ProjectId> }> =
      [];
    for (let offset = 0; offset < projectIds.length; offset += PULL_REQUEST_LIST_PROJECT_LIMIT) {
      queries.push({
        environmentId,
        projectIds: projectIds.slice(offset, offset + PULL_REQUEST_LIST_PROJECT_LIMIT),
      });
    }
    return queries;
  });
}
