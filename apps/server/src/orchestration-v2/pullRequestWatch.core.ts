import type { PullRequestComment, PullRequestDetail, ServerSettings } from "@t3tools/contracts";

export type OwnPostsSince = NonNullable<ServerSettings["pullRequestWatchOwnPostsSince"]>;

export function ownPostsCutoff(
  detail: Pick<PullRequestDetail, "provider" | "viewer" | "baseRepositoryUserOwnerLogin">,
  since: OwnPostsSince,
): number {
  if (detail.provider !== "github" || detail.viewer === undefined) return Infinity;
  const ownsBase =
    detail.baseRepositoryUserOwnerLogin?.toLowerCase() === detail.viewer.toLowerCase();
  return Math.min(
    since.everywhere ?? Infinity,
    ownsBase ? (since.ownedRepos ?? Infinity) : Infinity,
  );
}

export function requiresOwnPostsSettings(
  detail: Pick<PullRequestDetail, "provider" | "viewer">,
  remarks: readonly PullRequestComment[] | null,
): boolean {
  return (
    detail.provider === "github" &&
    detail.viewer !== undefined &&
    (remarks?.some(
      (remark) => remark.author?.login.toLowerCase() === detail.viewer?.toLowerCase(),
    ) ??
      false)
  );
}
