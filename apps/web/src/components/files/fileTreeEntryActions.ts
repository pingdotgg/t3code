import type { FileTreeDropTarget } from "@pierre/trees";

// Tree paths mark folders with a trailing slash; workspace paths do not.
export function workspacePathOf(treePath: string): string {
  return treePath.endsWith("/") ? treePath.slice(0, -1) : treePath;
}

function parentPathOf(path: string): string {
  const workspacePath = workspacePathOf(path);
  return workspacePath.slice(0, Math.max(0, workspacePath.lastIndexOf("/")));
}

export function baseNameOf(path: string): string {
  const workspacePath = workspacePathOf(path);
  return workspacePath.slice(workspacePath.lastIndexOf("/") + 1);
}

export function joinWorkspacePath(parentPath: string, name: string): string {
  return parentPath === "" ? name : `${parentPath}/${name}`;
}

/** New File and New Folder go inside a folder row, or beside a file row. */
export function creationParentOf(treePath: string | null | undefined): string {
  if (!treePath) return "";
  return treePath.endsWith("/") ? workspacePathOf(treePath) : parentPathOf(treePath);
}

/** Workspace moves for paths dropped on a folder or on the tree's root. */
export function dropMoves(
  draggedPaths: readonly string[],
  target: FileTreeDropTarget,
): { readonly from: string; readonly to: string }[] {
  const folder =
    target.kind === "root" || target.directoryPath === null
      ? ""
      : workspacePathOf(target.directoryPath);
  return draggedPaths.flatMap((draggedPath) => {
    const from = workspacePathOf(draggedPath);
    const to = joinWorkspacePath(folder, baseNameOf(from));
    return to === from ? [] : [{ from, to }];
  });
}

/** Renaming a file selects its name up to the extension, as code editors do. */
export function renameSelectionEnd(name: string, isFolder: boolean): number {
  const dot = isFolder ? -1 : name.lastIndexOf(".");
  return dot > 0 ? dot : name.length;
}

/** Drops paths inside another listed folder, which goes with that folder. */
export function outermostPaths(treePaths: readonly string[]): string[] {
  const folders = treePaths.filter((path) => path.endsWith("/"));
  return treePaths.filter(
    (path) => !folders.some((folder) => folder !== path && path.startsWith(folder)),
  );
}
