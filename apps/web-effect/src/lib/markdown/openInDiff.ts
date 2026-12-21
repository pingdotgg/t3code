import {
  findLatestTurnChangingFile,
  type ThreadCheckpointSummary,
} from "@t3tools/client-runtime/state/thread-checkpoints";

/**
 * apps/web ChatMarkdown's resolveOpenInDiff: the latest turn that changed the linked file, and
 * the file's path in that turn's diff.
 */
export function resolveOpenInDiff(
  summaries: ReadonlyArray<ThreadCheckpointSummary>,
  linkPath: string,
): { readonly path: string; readonly scope: string } | null {
  const found = findLatestTurnChangingFile(summaries, linkPath);
  return found === null
    ? null
    : { path: found.path, scope: `turn:${found.summary.checkpointTurnCount}` };
}
