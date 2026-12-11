import { spaceHistoryEntries, spaceRevisionChangeCounts } from "@t2code/client-runtime/spaces";
import { spaceBlocksToMarkdown } from "@t2code/client-runtime/spaces-markdown";
import type {
  SpaceBlock,
  SpacePageRevisionDiffResult,
  SpacePageRevisionEntry,
  SpacePageRevisionsResult,
} from "@t2code/contracts/spaces";

export interface HistoryRow {
  readonly entry: SpacePageRevisionEntry;
  /** current: the page as it is now; kept: can be previewed; gone: older changes are no longer kept. */
  readonly state: "current" | "kept" | "gone";
}

/** The retained versions newest first; a version older than a gap cannot be compared any more. */
export function historyRows(result: SpacePageRevisionsResult): readonly HistoryRow[] {
  return spaceHistoryEntries(result).map(({ entry, current, restorable }) => ({
    entry,
    state: current ? "current" : restorable ? "kept" : "gone",
  }));
}

/** What a version looked like: the blocks that later changed or went away, as text. */
export function historyPreview(diff: SpacePageRevisionDiffResult): {
  readonly markdown: string;
  readonly counts: ReturnType<typeof spaceRevisionChangeCounts>;
  readonly truncated: boolean;
} | null {
  if (diff.status !== "ready") return null;
  const before: SpaceBlock[] = [];
  for (const { change, before: block } of diff.changes)
    if (block !== null && (change === "changed" || change === "removed")) before.push(block);
  return {
    markdown: spaceBlocksToMarkdown(before).trim(),
    counts: spaceRevisionChangeCounts(diff),
    truncated: diff.truncated,
  };
}
