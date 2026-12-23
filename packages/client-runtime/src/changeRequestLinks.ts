import type {
  EnvironmentId,
  ProjectId,
  PullRequestRef,
  RepositoryIdentity,
  SourceControlProviderKind,
} from "@t3tools/contracts";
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
 * The project a change request is read through: one checked out from its repository, else,
 * when `lendHostProject`, one on its host. `ownProjectId`'s project wins either kind.
 */
export function selectProjectForChangeRequest<Project extends ChangeRequestProject>(
  projects: ReadonlyArray<Project>,
  link: ChangeRequestLink,
  options: {
    readonly ownProjectId?: ProjectId | null | undefined;
    /** Only projects of this environment; without one, every project given. */
    readonly environmentId?: EnvironmentId | undefined;
    readonly lendHostProject: boolean;
  },
): Project | undefined {
  let holder: Project | undefined;
  let ownOnHost: Project | undefined;
  let onHost: Project | undefined;
  for (const project of projects) {
    if (options.environmentId !== undefined && project.environmentId !== options.environmentId) {
      continue;
    }
    const identity = project.repositoryIdentity;
    if (identity?.provider === undefined) continue;
    const client = sourceControlClients.get(identity.provider);
    const own = project.id === options.ownProjectId;
    if (client.isChangeRequestInRepository(identity, link)) {
      if (own) return project;
      holder ??= project;
    } else if (
      options.lendHostProject &&
      holder === undefined &&
      (own ? ownOnHost === undefined : onHost === undefined) &&
      client.canReadChangeRequestOnHost(identity, link)
    ) {
      if (own) ownOnHost = project;
      else onHost = project;
    }
  }
  return holder ?? ownOnHost ?? onHost;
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
    selectProjectForChangeRequest(candidates, link, { ownProjectId: projectId, lendHostProject }) ??
    (lendHostProject
      ? // A folder of several repositories has no remote of its own; the server reads its
        // pull requests through its tracked folders.
        candidates.find((candidate) => candidate.id === projectId && !candidate.repositoryIdentity)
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
    sourceControlClients.repositorySelector(identity) === repository ||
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
  // Only another forge's own public host is foreign: a self-hosted project host has no public
  // definition, and stays the project's.
  const definition =
    reference.host === undefined
      ? undefined
      : sourceControlClients.findByPublicHost(reference.host);
  if (reference.host === undefined || !definition || definition.kind === identity?.provider) {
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
