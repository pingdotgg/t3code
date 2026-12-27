import type { VcsStatusResult } from "@t3tools/contracts/git";

const DIFF_COUNT_FORMAT = new Intl.NumberFormat();

export function formatDiffCount(count: number): string {
  return DIFF_COUNT_FORMAT.format(count);
}

/** The line totals of the files picked for a commit, and whether some of them have no count. */
export function sumCommitFileChanges(files: VcsStatusResult["workingTree"]["files"]) {
  let insertions = 0;
  let deletions = 0;
  let countUnavailable = false;
  for (const file of files) {
    insertions += file.insertions;
    deletions += file.deletions;
    if (file.countUnavailable) countUnavailable = true;
  }
  return { insertions, deletions, countUnavailable };
}
