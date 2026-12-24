import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { PullRequestRef } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestKey } from "@t3tools/contracts/threadPullRequest";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { normalizeThreadPullRequestKey } from "../sourceControl/threadPullRequests.ts";

const canonicalKey = (key: string) =>
  sourceControlDefinitions.canonicalRepositoryKey(key.toLowerCase());

// Azure serves one organization as `dev.azure.com/{org}/...` and `{org}.visualstudio.com/...`; a
// host is the project's when either path under it canonicalizes to the project's own key.
function isProjectHost(refHost: string, host: string | undefined, key: string): boolean {
  const candidate = refHost.toLowerCase();
  if (candidate === host) return true;
  if (candidate.includes("/")) return false;
  const projectKey = canonicalKey(key);
  const path = projectKey.split("/").slice(1);
  return [path, path.slice(1)].some(
    (parts) => parts.length > 0 && canonicalKey(`${candidate}/${parts.join("/")}`) === projectKey,
  );
}

export function pullRequestSyncKey(
  reference: PullRequestRef,
  identity?: RepositoryIdentity | null,
): ThreadPullRequestKey | null {
  const host = identity
    ? sourceControlDefinitions.changeRequestHost(identity, identity.provider)
    : undefined;
  // A host whose tools select a repository by something other than its path (Azure DevOps takes
  // the bare name) can only key such a reference through the project's own repository.
  const definition = identity?.provider
    ? sourceControlDefinitions.find(identity.provider)
    : undefined;
  if (identity && definition?.repositorySelector && !reference.repository.includes("/")) {
    if (
      reference.repository.toLowerCase() !==
        definition.repositorySelector(identity)?.toLowerCase() ||
      (reference.host !== undefined && !isProjectHost(reference.host, host, identity.canonicalKey))
    )
      return null;
    const [projectHost, ...repository] = identity.canonicalKey.split("/");
    if (!projectHost || repository.length === 0) return null;
    return normalizeThreadPullRequestKey({
      host: projectHost,
      repository: repository.join("/"),
      number: reference.number,
    });
  }
  const resolvedHost = reference.host ?? host;
  return resolvedHost === undefined
    ? null
    : normalizeThreadPullRequestKey({
        host:
          (resolvedHost.toLowerCase() === host
            ? publicPullRequestHost(identity, reference.repository)
            : null) ?? resolvedHost,
        repository: reference.repository,
        number: reference.number,
      });
}

/**
 * The host the project's own pull requests are linked under when its remote is a proxy: the
 * public one their URLs name. Null for any other repository or remote.
 */
export function publicPullRequestHost(
  identity: RepositoryIdentity | null | undefined,
  repository: string,
): string | null {
  if (!identity) return null;
  return sourceControlDefinitions.repositorySelector(identity)?.toLowerCase() ===
    repository.toLowerCase()
    ? sourceControlDefinitions.publicChangeRequestHost(identity)
    : null;
}

/**
 * The repositories whose pull requests are the project's own, each with the remote to fetch it
 * from: its primary one, then the fork its `origin` remote names when that is on the same host.
 */
export function ownPullRequestRepositories(
  identity: RepositoryIdentity | null | undefined,
): ReadonlyArray<{
  readonly key: Pick<ThreadPullRequestKey, "host" | "repository">;
  readonly locator: RepositoryIdentity["locator"];
}> {
  if (!identity) return [];
  const candidates: Array<RepositoryIdentity> = [identity];
  const origin = identity.origin;
  const [host, ...path] = origin?.canonicalKey.split("/") ?? [];
  if (
    origin?.remoteUrl !== undefined &&
    path.length > 0 &&
    host === identity.canonicalKey.split("/")[0]
  ) {
    const { owner: _owner, name: _name, ...primary } = identity;
    candidates.push({
      ...primary,
      canonicalKey: origin.canonicalKey,
      displayName: origin.displayName ?? path.join("/"),
      locator: { source: "git-remote", remoteName: "origin", remoteUrl: origin.remoteUrl },
    });
  }
  return candidates.flatMap((candidate) => {
    const key = pullRequestSyncKey(
      {
        projectId: ProjectId.make("own"),
        repository: sourceControlDefinitions.repositorySelector(candidate) ?? "",
        number: 1,
      },
      candidate,
    );
    return key === null
      ? []
      : [{ key: { host: key.host, repository: key.repository }, locator: candidate.locator }];
  });
}
