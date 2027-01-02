const DIFF_COUNT_FORMAT = new Intl.NumberFormat();

export function formatDiffCount(count: number): string {
  return DIFF_COUNT_FORMAT.format(count);
}

interface ChangedFileTotals {
  readonly changedFiles: number;
  readonly additions: number;
  readonly deletions: number;
}

/**
 * What a pull request's file list says it changes. A large diff arrives in pages, so the files
 * loaded so far can be fewer than the pull request reports.
 */
export function changedFileTotals(
  loaded: { readonly fileCount: number; readonly additions: number; readonly deletions: number },
  reported: ChangedFileTotals | null,
): ChangedFileTotals {
  return reported !== null && reported.changedFiles > loaded.fileCount
    ? {
        changedFiles: reported.changedFiles,
        additions: reported.additions,
        deletions: reported.deletions,
      }
    : {
        changedFiles: loaded.fileCount,
        additions: loaded.additions,
        deletions: loaded.deletions,
      };
}
