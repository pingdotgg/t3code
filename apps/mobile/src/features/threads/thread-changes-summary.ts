import type { OrchestrationV2ThreadProjection, VcsStatusLocalResult } from "@t3tools/contracts";
import { deriveThreadCheckpointSummaries } from "@t3tools/client-runtime/state/thread-checkpoints";
import {
  turnChanges,
  type ThreadGitRepository,
} from "@t3tools/client-runtime/state/thread-repositories";
import {
  getReadyReviewCheckpoints,
  getReviewGitSectionId,
  getReviewSectionIdForCheckpoint,
} from "../review/reviewModel";

export type ThreadChangeSummary = {
  readonly sectionId: string;
  readonly kind: "working-tree" | "turn";
  readonly repositoryCwd?: string;
  readonly count: number;
  readonly additions: number;
  readonly deletions: number;
};

type CheckpointProjection = Pick<
  OrchestrationV2ThreadProjection,
  "checkpoints" | "checkpointScopes"
>;

type ThreadGitStatus = Pick<VcsStatusLocalResult, "isRepo" | "workingTree">;

type TrackedThreadWorktree = {
  readonly cwd: string;
  readonly status: ThreadGitStatus;
};

export function threadHasWorkingTreeChanges(status: ThreadGitStatus): boolean {
  return status.isRepo && status.workingTree.files.length > 0;
}

/** Reads only as far as the first dirty checkout, with earlier checkouts still observed. */
export function findDirtyTrackedThreadWorktree(
  repositories: ReadonlyArray<Pick<ThreadGitRepository, "cwd">>,
  threadCwd: string,
  threadRepositoryRoot: string | undefined,
  readStatus: (cwd: string) => ThreadGitStatus | "pending" | null,
): TrackedThreadWorktree | "pending" | null {
  const seen = new Set([threadCwd, threadRepositoryRoot]);
  let pending = false;
  for (const { cwd } of repositories) {
    if (seen.has(cwd)) continue;
    seen.add(cwd);
    const status = readStatus(cwd);
    if (status === "pending") {
      pending = true;
      continue;
    }
    if (
      status === null ||
      (status.workingTree.rootPath === threadRepositoryRoot && threadRepositoryRoot !== undefined)
    ) {
      continue;
    }
    if (threadHasWorkingTreeChanges(status)) return { cwd, status };
  }
  return pending ? "pending" : null;
}

export function resolveThreadChangeSummary(
  gitStatus: ThreadGitStatus | null,
  projection: CheckpointProjection | null,
  trackedWorktree: TrackedThreadWorktree | "pending" | null = null,
): ThreadChangeSummary | null {
  if (!gitStatus) return null;
  const rootHasChanges = threadHasWorkingTreeChanges(gitStatus);
  if (!rootHasChanges && trackedWorktree === "pending") return null;
  const repository = rootHasChanges || trackedWorktree === "pending" ? null : trackedWorktree;
  if (rootHasChanges || repository) {
    const { files, insertions, deletions } = (repository?.status ?? gitStatus).workingTree;
    return {
      sectionId: getReviewGitSectionId("working-tree", repository?.cwd),
      kind: "working-tree",
      ...(repository ? { repositoryCwd: repository.cwd } : {}),
      count: files.length,
      additions: insertions,
      deletions,
    };
  }

  if (!projection) return null;
  const checkpoints = getReadyReviewCheckpoints(
    deriveThreadCheckpointSummaries({ ...projection, messages: [] }),
  );
  for (const checkpoint of checkpoints) {
    const { totals } = turnChanges(checkpoint);
    if (totals.count > 0) {
      return { sectionId: getReviewSectionIdForCheckpoint(checkpoint), kind: "turn", ...totals };
    }
  }
  return null;
}
