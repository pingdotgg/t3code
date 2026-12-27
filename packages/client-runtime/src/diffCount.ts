import type { VcsStatusResult } from "@t3tools/contracts/git";

const DIFF_COUNT_FORMAT = new Intl.NumberFormat();

export function formatDiffCount(count: number): string {
  return DIFF_COUNT_FORMAT.format(count);
}

/** Lines a commit of these files adds and removes, or `null` when one of them was not counted. */
export function sumCommitFileLines(
  files: ReadonlyArray<VcsStatusResult["workingTree"]["files"][number]>,
): { readonly insertions: number; readonly deletions: number } | null {
  let insertions = 0;
  let deletions = 0;
  for (const file of files) {
    if (file.countUnavailable) return null;
    insertions += file.insertions;
    deletions += file.deletions;
  }
  return { insertions, deletions };
}
