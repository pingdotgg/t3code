import type { PullRequestFilesViewedResult } from "@t3tools/contracts/pullRequest";

const omitsNothing = () => false;

/**
 * Whether a read leaves a file's state unknown. Reads stop at a row limit that writes do not have,
 * so a saved Viewed mark can be missing from a truncated answer and must not be cleared by it.
 */
export function filesOmittedFromViewedRead(
  answer: PullRequestFilesViewedResult | null,
): (path: string) => boolean {
  if (!answer?.truncated) return omitsNothing;
  const listed = new Set(answer.files.map((file) => file.path));
  return (path) => !listed.has(path);
}
