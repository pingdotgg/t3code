import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { PullRequestRef } from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";

import type * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { ownPullRequestRepositories, pullRequestSyncKey } from "./pullRequestSyncKey.ts";

const CHECKOUT_CONCURRENCY = 8;

/**
 * The project whose checkout holds the pull request's repository, `preferred` first. A tracked
 * repository stands in as its project, at its own folder. Git runs only when no identity already
 * on the project answers.
 */
export const findPullRequestCheckout = Effect.fn("findPullRequestCheckout")(function* (
  resolver: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"],
  reference: Pick<PullRequestRef, "host" | "repository">,
  preferred: OrchestrationProjectShell | undefined,
  listProjects: Effect.Effect<ReadonlyArray<OrchestrationProjectShell>>,
) {
  const owns = (identity: RepositoryIdentity | null | undefined) => {
    const key = pullRequestSyncKey(
      {
        projectId: ProjectId.make("checkout"),
        host: reference.host,
        repository: reference.repository,
        number: 1,
      },
      identity,
    );
    return (
      key !== null &&
      ownPullRequestRepositories(identity).some(
        (own) => own.key.host === key.host && own.key.repository === key.repository,
      )
    );
  };
  const searchFolders = (projects: ReadonlyArray<OrchestrationProjectShell>) =>
    Effect.forEach(
      projects.flatMap((project) =>
        [
          ...(project.repositoryIdentity == null ? [project.workspaceRoot] : []),
          ...(project.trackedFolders ?? []).map((folder) => folder.path),
        ].map((workspaceRoot) => ({ project, workspaceRoot })),
      ),
      ({ project, workspaceRoot }) =>
        resolver.resolve(workspaceRoot).pipe(
          Effect.orElseSucceed(() => null),
          Effect.map((repositoryIdentity) =>
            owns(repositoryIdentity) ? [{ ...project, workspaceRoot, repositoryIdentity }] : [],
          ),
        ),
      { concurrency: CHECKOUT_CONCURRENCY },
    ).pipe(Effect.map((found) => found.flat()[0]));

  if (preferred !== undefined) {
    if (owns(preferred.repositoryIdentity)) return preferred;
    const tracked = yield* searchFolders([preferred]);
    if (tracked !== undefined) return tracked;
  }
  // Without a host, the repository can only be one of the preferred project's own.
  if (reference.host === undefined) return undefined;
  const others = (yield* listProjects).filter((project) => project.id !== preferred?.id);
  return (
    others.find((project) => owns(project.repositoryIdentity)) ?? (yield* searchFolders(others))
  );
});
