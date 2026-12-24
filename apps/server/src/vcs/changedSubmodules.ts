import type { VcsRefreshStatusResult } from "@t3tools/contracts/git";

// A submodule's `ignore` setting hides its edits from status, but a forced removal deletes them.
export function withChangedSubmodules(
  status: VcsRefreshStatusResult,
  submodulePaths: ReadonlyArray<string>,
): VcsRefreshStatusResult {
  const listed = new Set(status.workingTree.files.map((file) => file.path));
  const added = submodulePaths.filter((path) => !listed.has(path));
  if (added.length === 0) return status;
  // The digest no longer matches the file list, so drop it.
  const { filesDigest: _filesDigest, ...workingTree } = status.workingTree;
  return {
    ...status,
    hasWorkingTreeChanges: true,
    workingTree: {
      ...workingTree,
      files: [
        ...added.map((path) => ({ path, insertions: 0, deletions: 0 })),
        ...workingTree.files,
      ],
      ...(workingTree.fileCount === undefined
        ? {}
        : { fileCount: workingTree.fileCount + added.length }),
    },
  };
}
