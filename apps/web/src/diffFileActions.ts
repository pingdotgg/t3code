import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { joinPath } from "@t3tools/shared/fileLinks";
import {
  isAbsolutePath,
  isPosixAbsolutePath,
  isWindowsAbsolutePath,
  normalizeFileMetadataPath,
  workspaceRelativeFilePath,
} from "@t3tools/shared/path";

import { useRightPanelStore } from "./rightPanelStore";

interface OpenDiffFilePrimaryActionInput {
  readonly threadRef: ScopedThreadRef | null;
  readonly filePath: string;
  readonly activeCwd: string | undefined;
  /** The folder the file viewer reads from, when it is not `activeCwd`. */
  readonly panelRoot?: string | undefined;
  readonly repositoryRoot?: string | undefined;
  /** Opens a path as written: a diff names files, so `report.txt:12` is not a line link. */
  readonly openInEditor: (targetPath: string, options: { readonly exactPath: true }) => void;
}

function normalizedRelativePathSegments(
  filePath: string,
  windowsRoot: boolean,
  allowDrivePrefix: boolean,
): ReadonlyArray<string> | null {
  if (
    filePath.startsWith("/") ||
    isWindowsAbsolutePath(filePath) ||
    (!allowDrivePrefix && /^[a-zA-Z]:/.test(filePath))
  ) {
    return null;
  }

  // On POSIX a backslash is part of a file name; Windows treats it as a separator
  // (tool-call patches can name files with either), so reject ".." either way.
  const parts = filePath.split(/[\\/]/);
  if (parts.includes("..")) return null;
  const segments = (windowsRoot ? parts : filePath.split("/")).filter(
    (segment) => segment.length > 0 && segment !== ".",
  );
  if (segments.length === 0) return null;
  return segments;
}

function repositoryRelativeWorkspaceSegments(
  workspaceRoot: string | undefined,
  repositoryRoot: string | undefined,
): ReadonlyArray<string> | null {
  if (!workspaceRoot || !repositoryRoot) return null;

  const normalizedWorkspaceRoot = normalizeFileMetadataPath(workspaceRoot);
  const normalizedRepositoryRoot = normalizeFileMetadataPath(repositoryRoot);
  if (normalizedWorkspaceRoot === normalizedRepositoryRoot) return [];

  const separator = isWindowsAbsolutePath(normalizedRepositoryRoot) ? "\\" : "/";
  const repositoryPrefix = normalizedRepositoryRoot.endsWith(separator)
    ? normalizedRepositoryRoot
    : `${normalizedRepositoryRoot}${separator}`;
  if (!normalizedWorkspaceRoot.startsWith(repositoryPrefix)) return null;

  return normalizedWorkspaceRoot.slice(repositoryPrefix.length).split(separator).filter(Boolean);
}

export function resolveDiffPathForWorkspace(input: {
  readonly filePath: string;
  readonly workspaceRoot: string | undefined;
  readonly repositoryRoot: string | undefined;
}): string | null {
  const windowsRoot = [input.workspaceRoot, input.repositoryRoot].some(
    (root) => root !== undefined && isWindowsAbsolutePath(root),
  );
  const allowDrivePrefix =
    !windowsRoot && input.workspaceRoot !== undefined && isPosixAbsolutePath(input.workspaceRoot);
  // Claude and ACP tool-call diffs name files by absolute path.
  if (isAbsolutePath(input.filePath)) {
    const relativePath = workspaceRelativeFilePath(input.filePath, input.workspaceRoot);
    const segments =
      relativePath === null
        ? null
        : normalizedRelativePathSegments(relativePath, windowsRoot, allowDrivePrefix);
    return segments ? segments.join("/") : null;
  }

  const fileSegments = normalizedRelativePathSegments(
    input.filePath,
    windowsRoot,
    allowDrivePrefix,
  );
  if (!fileSegments) return null;

  const workspaceSegments = repositoryRelativeWorkspaceSegments(
    input.workspaceRoot,
    input.repositoryRoot,
  );
  if (!workspaceSegments || workspaceSegments.length === 0) {
    return fileSegments.join("/");
  }

  const caseInsensitive = input.repositoryRoot
    ? isWindowsAbsolutePath(input.repositoryRoot)
    : false;
  const belongsToWorkspace = workspaceSegments.every((segment, index) => {
    const candidate = fileSegments[index];
    if (candidate === undefined) return false;
    return caseInsensitive ? candidate.toLowerCase() === segment : candidate === segment;
  });
  if (!belongsToWorkspace) return null;

  const relativeSegments = fileSegments.slice(workspaceSegments.length);
  return relativeSegments.length > 0 ? relativeSegments.join("/") : null;
}

export function joinDiffFilePath(cwd: string, relativePath: string): string {
  return joinPath(cwd, relativePath, isWindowsAbsolutePath(cwd) ? "\\" : "/");
}

export function openDiffFilePrimaryAction({
  threadRef,
  filePath,
  activeCwd,
  panelRoot = activeCwd,
  repositoryRoot,
  openInEditor,
}: OpenDiffFilePrimaryActionInput): void {
  const workspaceFilePath = resolveDiffPathForWorkspace({
    filePath,
    workspaceRoot: activeCwd,
    repositoryRoot,
  });
  if (!workspaceFilePath) return;

  if (threadRef) {
    const fullPath =
      activeCwd && activeCwd !== panelRoot ? joinDiffFilePath(activeCwd, workspaceFilePath) : null;
    const panelPath =
      fullPath === null
        ? workspaceFilePath
        : (workspaceRelativeFilePath(fullPath, panelRoot) ?? fullPath);
    useRightPanelStore.getState().openFile(threadRef, projectPanelPath(panelPath));
    return;
  }

  openInEditor(activeCwd ? joinDiffFilePath(activeCwd, workspaceFilePath) : workspaceFilePath, {
    exactPath: true,
  });
}
