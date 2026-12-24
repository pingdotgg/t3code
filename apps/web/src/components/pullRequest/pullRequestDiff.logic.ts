import type { FileDiffMetadata } from "@pierre/diffs";
import type { PullRequestDiffSide } from "@t3tools/contracts/pullRequest";

/** Only rendered hunks can anchor comments; list others off-diff. */
export function isLineInFileDiff(
  file: FileDiffMetadata,
  side: PullRequestDiffSide,
  line: number,
): boolean {
  return file.hunks.some((hunk) =>
    side === "left"
      ? line >= hunk.deletionStart && line < hunk.deletionStart + hunk.deletionCount
      : line >= hunk.additionStart && line < hunk.additionStart + hunk.additionCount,
  );
}

export function getFileViewedRange<T extends { readonly fileKey: string }>(
  files: ReadonlyArray<T>,
  fileKey: string,
  anchorFileKey: string | null,
): ReadonlyArray<T> {
  const index = files.findIndex((file) => file.fileKey === fileKey);
  if (index === -1) return [];
  const anchorIndex = files.findIndex((file) => file.fileKey === anchorFileKey);
  if (anchorIndex === -1) return files.slice(index, index + 1);
  return files.slice(Math.min(index, anchorIndex), Math.max(index, anchorIndex) + 1);
}

// A file showing less than this below the top edge is only its own leftover edge.
const MIN_VISIBLE_FILE_HEIGHT = 16;

export interface FileViewedStep {
  readonly mark: string | null;
  readonly next: string | null;
}

/**
 * What "mark viewed" does from the current scroll position: the first file on screen that is not
 * already viewed and folded is marked, and the next unviewed file after it is shown.
 */
export function resolveFileViewedStep(
  files: ReadonlyArray<{
    readonly id: string;
    readonly viewed: boolean;
    readonly collapsed?: boolean | undefined;
  }>,
  topOf: (id: string) => number | undefined,
  viewport: { readonly top: number; readonly height: number },
): FileViewedStep {
  const onScreen = files.findIndex((_, index) => {
    const following = files[index + 1];
    const bottom = following ? topOf(following.id) : Infinity;
    return bottom !== undefined && bottom > viewport.top + MIN_VISIBLE_FILE_HEIGHT;
  });
  if (onScreen === -1) return { mark: null, next: null };
  const index = files.findIndex(
    (file, index) => index >= onScreen && !(file.viewed && file.collapsed),
  );
  const target = files[index];
  if (target === undefined) return { mark: null, next: null };
  const top = topOf(target.id);
  // Never mark a file the reader has not seen; bring it on screen instead.
  if (top === undefined || top >= viewport.top + viewport.height) {
    return { mark: null, next: files.slice(index).find((file) => !file.viewed)?.id ?? null };
  }
  return {
    mark: target.id,
    next: files.slice(index + 1).find((file) => !file.viewed)?.id ?? null,
  };
}
