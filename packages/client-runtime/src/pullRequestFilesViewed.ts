import type { PullRequestFilesViewedResult } from "@t3tools/contracts/pullRequest";

/** Completed server reads of one change request's Viewed marks, numbered from 1. */
export interface FilesViewedReads {
  readonly count: number;
  /** The last read that covered every file. */
  readonly complete: number;
  /** The last truncated read to list each file, since `complete`. */
  readonly listed: ReadonlyMap<string, number>;
}

export const NO_FILES_VIEWED_READS: FilesViewedReads = {
  count: 0,
  complete: 0,
  listed: new Map(),
};

export function recordFilesViewedRead(
  reads: FilesViewedReads,
  answer: PullRequestFilesViewedResult,
): FilesViewedReads {
  const count = reads.count + 1;
  if (!answer.truncated) return { count, complete: count, listed: NO_FILES_VIEWED_READS.listed };
  const listed = new Map(reads.listed);
  for (const { path } of answer.files) listed.set(path, count);
  return { count, complete: reads.complete, listed };
}

/**
 * Whether the host has answered for a press saved after read `savedAfter`. Reads stop at a row
 * limit that writes do not have, so a truncated read that leaves out a marked file says nothing
 * about it. A file left out already shows as unviewed, so an unmarked one needs no such care.
 */
export function isViewedPressAnswered(
  reads: FilesViewedReads,
  path: string,
  viewed: boolean,
  savedAfter: number,
): boolean {
  if (!viewed) return reads.count > savedAfter;
  return Math.max(reads.complete, reads.listed.get(path) ?? 0) > savedAfter;
}
