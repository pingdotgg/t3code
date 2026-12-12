import type { ThreadCheckpointSummary } from "@t3tools/client-runtime/state/thread-checkpoints";
import { repositoryFilePath } from "@t3tools/client-runtime/state/thread-repositories";
import { needsWorkspaceBasenameLookup } from "@t3tools/client-runtime/workspace-basename-lookup";

/**
 * apps/web ChatMarkdown's resolveOpenInDiff: the latest turn that changed the linked file, and
 * the file's path in that turn's diff. A bare name (`user.ts`) can mean a file anywhere in the
 * tree, so it counts when exactly one changed file ends with it; a path must match exactly.
 */
export function resolveOpenInDiff(
  summaries: ReadonlyArray<ThreadCheckpointSummary>,
  linkPath: string,
): { readonly path: string; readonly scope: string } | null {
  for (const summary of summaries.toReversed()) {
    const paths = new Set([
      ...summary.files.map((file) => file.path),
      ...(summary.repositories ?? []).flatMap(({ relativePath, files }) =>
        relativePath === undefined || relativePath.startsWith("../")
          ? []
          : files.map((file) => repositoryFilePath(relativePath, file.path)),
      ),
    ]);
    const found: ReadonlyArray<string> = paths.has(linkPath)
      ? [linkPath]
      : needsWorkspaceBasenameLookup(linkPath)
        ? [...paths].filter((changed) => changed.endsWith(`/${linkPath}`))
        : [];
    // A turn that lists only some of its files can hide another file with the same name.
    const truncated =
      summary.filesTotal !== undefined ||
      summary.repositories?.some((repository) => repository.filesTotal !== undefined) === true;
    const [path] = found;
    if (found.length === 1 && path !== undefined && (path === linkPath || !truncated)) {
      return { path, scope: `turn:${summary.checkpointTurnCount}` };
    }
    // Never fall back to an older turn past an ambiguous or incomplete one.
    if (found.length > 0 || truncated) return null;
  }
  return null;
}
