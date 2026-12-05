import type { OrchestrationV2ThreadProjection, VcsStatusLocalResult } from "@t3tools/contracts";
import { deriveThreadCheckpointSummaries } from "@t3tools/client-runtime/state/thread-checkpoints";
import { turnChanges } from "@t3tools/client-runtime/state/thread-repositories";
import { getReadyReviewCheckpoints, getReviewSectionIdForCheckpoint } from "../review/reviewModel";

export type ThreadChangeSummary = {
  readonly sectionId: string;
  readonly kind: "working-tree" | "turn";
  readonly count: number;
  readonly additions: number;
  readonly deletions: number;
};

type CheckpointProjection = Pick<
  OrchestrationV2ThreadProjection,
  "checkpoints" | "checkpointScopes"
>;

export function resolveThreadChangeSummary(
  gitStatus: Pick<VcsStatusLocalResult, "isRepo" | "workingTree"> | null,
  projection: CheckpointProjection | null,
): ThreadChangeSummary | null {
  if (!gitStatus) return null;
  if (gitStatus.isRepo && gitStatus.workingTree.files.length > 0) {
    const { files, insertions, deletions } = gitStatus.workingTree;
    return {
      sectionId: "git:working-tree",
      kind: "working-tree",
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
