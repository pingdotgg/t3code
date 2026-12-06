import type {
  PullRequestComment,
  PullRequestDetail,
  ServerSettings,
  ThreadPullRequestWatch,
} from "@t3tools/contracts";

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
  watch: ThreadPullRequestWatch,
  detail: Pick<PullRequestDetail, "provider" | "viewer" | "author">,
  remarks: readonly PullRequestComment[] | null,
): boolean {
  return (
    detail.provider === "github" &&
    detail.viewer !== undefined &&
    unseenPullRequestRemarks(watch, detail, remarks).some(
      (remark) => remark.author?.login.toLowerCase() === detail.viewer?.toLowerCase(),
    )
  );
}

export function unseenPullRequestRemarks(
  watch: ThreadPullRequestWatch,
  detail: Pick<PullRequestDetail, "viewer" | "author">,
  remarks: readonly PullRequestComment[] | null,
): readonly PullRequestComment[] {
  const own = (detail.viewer ?? detail.author?.login)?.toLowerCase();
  const through = Date.parse(watch.remarksThrough);
  const activeAt = (remark: PullRequestComment) => remark.editedAt ?? remark.createdAt;
  const suppressedById = new Map(
    (watch.suppressedRemarks ?? []).map((remark) => [remark.id, remark.at]),
  );
  const initialOwnThrough = Math.floor(Date.parse(watch.startedAt) / 1000) * 1000;
  return (remarks ?? []).filter((remark) => {
    const at = Date.parse(activeAt(remark));
    if (suppressedById.get(remark.id) === activeAt(remark)) return false;
    return (
      at > through ||
      (at === through && !watch.remarkIds.includes(remark.id)) ||
      (remark.author?.login.toLowerCase() === own &&
        through === Date.parse(watch.startedAt) &&
        at >= initialOwnThrough &&
        !watch.remarkIds.includes(remark.id))
    );
  });
}
