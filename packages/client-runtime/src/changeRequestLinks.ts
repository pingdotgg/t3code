import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { PullRequestRef } from "@t3tools/contracts/pullRequest";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { canonicalRepositoryPath } from "@t3tools/shared/git";
import type { ChangeRequestLink } from "@t3tools/source-control-core/shared/definition";

import { sourceControlClients } from "./sourceControlClients.ts";

interface ChangeRequestProject {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
}

/** The project whose own repository holds the change request, not just one on its host. */
export function findProjectForChangeRequest<Project extends ChangeRequestProject>(
  projects: ReadonlyArray<Project>,
  link: ChangeRequestLink,
): Project | undefined {
  return projects.find((project) => {
    const identity = project.repositoryIdentity;
    return (
      identity?.provider !== undefined &&
      sourceControlClients.get(identity.provider).isChangeRequestInRepository(identity, link)
    );
  });
}

export interface RepositoryLabelTarget {
  readonly environmentId: string;
  /** The project the change request was opened or linked from; its spelling wins. */
  readonly projectId: string | null;
  /** Without one, `repository` belongs to `projectId`. */
  readonly host?: string | undefined;
  readonly repository: string;
}

/**
 * `repository` with the capitalization of its project in the same environment. Links and the
 * routes opened from them carry a lower-case key, which is for matching and not for display.
 */
export function repositoryLabel(
  projects: ReadonlyArray<ChangeRequestProject>,
  { environmentId, projectId, host, repository }: RepositoryLabelTarget,
): string {
  const key = repository.toLowerCase();
  let label: string | undefined;
  for (const project of projects) {
    const name = project.repositoryIdentity?.displayName;
    if (project.environmentId !== environmentId || name?.toLowerCase() !== key) continue;
    const own = project.id === projectId;
    if (
      host === undefined
        ? !own
        : findProjectForChangeRequest([project], { host, repository: key, number: 1 }) === undefined
    )
      continue;
    if (own) return name;
    // Remotes can differ only by case; the lowest spelling wins so project order cannot change it.
    if (label === undefined || name < label) label = name;
  }
  return label ?? repository;
}

/** Prefers the project checked out from the link's repository, else lends any project on its host. */
export function findProjectOnChangeRequestHost<Project extends ChangeRequestProject>(
  projects: ReadonlyArray<Project>,
  link: ChangeRequestLink,
): Project | undefined {
  return (
    findProjectForChangeRequest(projects, link) ??
    projects.find((project) => {
      const identity = project.repositoryIdentity;
      return (
        identity?.provider !== undefined &&
        sourceControlClients.get(identity.provider).canReadChangeRequestOnHost(identity, link)
      );
    })
  );
}

/**
 * Where every client opens a change request link in the app, or null for the browser. A link
 * opened into a pull request view may borrow any project on its host, so a mirror's or a
 * sibling repository's link still opens in the app.
 */
export function resolveChangeRequestLinkTarget<Project extends ChangeRequestProject>({
  url,
  projects,
  configLoaded,
  environmentId,
  projectId,
  primaryEnvironmentId,
  lendHostProject,
}: {
  url: string;
  projects: ReadonlyArray<Project>;
  configLoaded: (environmentId: EnvironmentId) => boolean;
  /** The link's own environment; without one, any environment that reads change requests. */
  environmentId?: EnvironmentId | undefined;
  /** The project the link came from, tried first. */
  projectId?: ProjectId | undefined;
  primaryEnvironmentId?: EnvironmentId | null | undefined;
  lendHostProject: boolean;
}): {
  readonly project: Project;
  readonly repository: string;
  readonly number: number;
  readonly host?: string;
} | null {
  const link = sourceControlClients.parseChangeRequestUrl(url)?.link;
  if (link === undefined) return null;
  // Matching remotes do not make project ids usable outside the link's environment.
  const candidates = (
    environmentId === undefined
      ? projects.filter((project) => configLoaded(project.environmentId))
      : projects.filter((project) => project.environmentId === environmentId)
  ).sort(
    (left, right) =>
      Number(right.id === projectId) - Number(left.id === projectId) ||
      Number(right.environmentId === primaryEnvironmentId) -
        Number(left.environmentId === primaryEnvironmentId),
  );
  const project =
    findProjectForChangeRequest(candidates, link) ??
    (lendHostProject
      ? (findProjectOnChangeRequestHost(candidates, link) ??
        // A folder of several repositories has no remote of its own; the server reads its
        // pull requests through its tracked folders.
        candidates.find((candidate) => candidate.id === projectId && !candidate.repositoryIdentity))
      : undefined);
  if (project === undefined || !configLoaded(project.environmentId)) return null;
  return {
    project,
    repository: link.repository,
    number: link.number,
    host: link.authority ?? link.host,
  };
}

export function resolvePullRequestPreviewTarget({
  environmentId,
  projects,
  pullRequestsEnabled,
  url,
  projectId,
  lendHostProject = false,
}: {
  environmentId: EnvironmentId | null;
  projects: ReadonlyArray<ChangeRequestProject>;
  pullRequestsEnabled: boolean;
  url: string;
  projectId?: ProjectId | undefined;
  lendHostProject?: boolean | undefined;
}): { environmentId: EnvironmentId; input: PullRequestRef } | null {
  if (!pullRequestsEnabled || environmentId === null) return null;
  const parsed = sourceControlClients.parseChangeRequestUrl(url)?.link;
  if (parsed === undefined) return null;
  const candidates = projects
    .filter((candidate) => candidate.environmentId === environmentId)
    .sort((left, right) => Number(right.id === projectId) - Number(left.id === projectId));
  const ownProject = findProjectForChangeRequest(candidates, parsed);
  const project =
    ownProject ??
    (lendHostProject ? findProjectOnChangeRequestHost(candidates, parsed) : undefined) ??
    candidates.find((candidate) => candidate.id === projectId && !candidate.repositoryIdentity);
  if (project === undefined) return null;
  return {
    environmentId,
    input: {
      projectId: project.id,
      host: parsed.authority ?? parsed.host,
      repository:
        (ownProject === undefined
          ? null
          : sourceControlClients.repositorySelector(ownProject.repositoryIdentity)) ??
        parsed.repository,
      number: parsed.number,
    },
  };
}

function trimmedRepositoryPath(path: string): string {
  return canonicalRepositoryPath(path.replace(/^\/+|\/+$/g, ""));
}

function webUrlRepositoryPath(webUrl: string | undefined): string | null {
  if (webUrl === undefined) return null;
  try {
    const path = trimmedRepositoryPath(new URL(webUrl).pathname);
    return path === "" ? null : path;
  } catch {
    return null;
  }
}

/** The project host's browser URL for one of its change requests, before its detail loads. */
export function projectChangeRequestUrl(
  identity: RepositoryIdentity | null | undefined,
  repository: string,
  number: number,
): string | null {
  if (identity?.provider === undefined) return null;
  const [host, ...path] = identity.canonicalKey.split("/");
  if (!host) return null;
  // The RPC selector can be shorter than the browser path (Azure's `web` for
  // `org/project/_git/web`), so the project's own repository uses its full key. A host
  // mounted under a path prefix names it with that prefix, which only its webUrl carries.
  const ownRepository =
    sourceControlClients.repositorySelector(identity)?.toLowerCase() === repository.toLowerCase() ||
    webUrlRepositoryPath(identity.webUrl) === trimmedRepositoryPath(repository);
  return sourceControlClients.get(identity.provider).changeRequestUrl({
    host,
    repository: ownRepository ? path.join("/") : repository,
    number,
    remoteUrl: identity.locator.remoteUrl.trim(),
    ...(ownRepository && identity.webUrl !== undefined ? { webUrl: identity.webUrl } : {}),
  });
}

/**
 * The provider that serves a reference and its page there. A reference naming another host than
 * the project's (a TanStack Source PR in a GitHub checkout) belongs to that host, not the project.
 */
export function pullRequestReferenceHostTarget(
  reference: Pick<PullRequestRef, "host" | "repository" | "number">,
  identity: RepositoryIdentity | null | undefined,
): { readonly provider: SourceControlProviderKind | undefined; readonly url: string | null } {
  // Only a forge's public host can be foreign: a self-hosted host has no public definition, and
  // stays the project's.
  const definition =
    reference.host === undefined
      ? undefined
      : sourceControlClients.findByPublicHost(reference.host);
  if (
    reference.host === undefined ||
    !definition ||
    (definition.kind === identity?.provider &&
      sourceControlClients.changeRequestHost(identity, definition.kind) === definition.publicHost)
  ) {
    return {
      provider: identity?.provider,
      url: projectChangeRequestUrl(identity, reference.repository, reference.number),
    };
  }
  return {
    provider: definition.kind,
    url: definition.changeRequestUrl({
      host: reference.host,
      repository: reference.repository,
      number: reference.number,
    }),
  };
}

export function projectCommitUrl(
  identity: RepositoryIdentity | null | undefined,
  sha: string,
): string | null {
  if (identity?.provider === undefined) return null;
  const [host, ...path] = identity.canonicalKey.split("/");
  if (!host) return null;
  return (
    sourceControlClients.get(identity.provider).commitUrl?.({
      host,
      repository: path.join("/"),
      sha,
      remoteUrl: identity.locator.remoteUrl.trim(),
      ...(identity.webUrl !== undefined ? { webUrl: identity.webUrl } : {}),
    }) ?? null
  );
}
