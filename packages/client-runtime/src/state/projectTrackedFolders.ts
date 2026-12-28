import { PROJECT_TRACKED_FOLDERS_MAX, type ProjectTrackedFolder } from "@t3tools/contracts/project";
import type { WorkspaceScannedFolder } from "@t3tools/contracts/workspaceFolders";
import { normalizeFileMetadataPath } from "@t3tools/shared/path";

/**
 * Folders a project's `.code-workspace` file lists that the project does not cover yet. The
 * server finds repositories inside the project folder itself; a listed folder outside it is only
 * offered, since adding it lets agents work somewhere new.
 */
export function suggestedTrackedFolders(
  tracked: ReadonlyArray<ProjectTrackedFolder>,
  scanned: ReadonlyArray<WorkspaceScannedFolder>,
): ReadonlyArray<ProjectTrackedFolder> {
  const seen = new Set(tracked.map((folder) => normalizeFileMetadataPath(folder.path)));
  return scanned.flatMap((folder) => {
    const key = normalizeFileMetadataPath(folder.path);
    if (folder.source !== "code-workspace" || seen.has(key)) return [];
    seen.add(key);
    // The project schema caps a name's length.
    return [{ path: folder.path, name: folder.name.slice(0, 128).trim() || folder.path }];
  });
}

/**
 * The list to send as a project's `trackedFolders` after adding folders. Tracked folders keep
 * their place and name; `null` means the result would pass the server's limit.
 */
export function appendTrackedFolders(
  tracked: ReadonlyArray<ProjectTrackedFolder>,
  added: ReadonlyArray<ProjectTrackedFolder>,
): ReadonlyArray<ProjectTrackedFolder> | null {
  const seen = new Set(tracked.map((folder) => normalizeFileMetadataPath(folder.path)));
  const next = [...tracked];
  for (const folder of added) {
    const key = normalizeFileMetadataPath(folder.path);
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(folder);
  }
  return next.length > PROJECT_TRACKED_FOLDERS_MAX ? null : next;
}

/**
 * Whether the project already tracks the maximum number of explicitly added folders.
 * Discovered repositories inside the project folder do not count against this limit.
 */
export function isTrackedFolderLimitReached(
  tracked: ReadonlyArray<Pick<ProjectTrackedFolder, "discovered">> | undefined,
): boolean {
  let added = 0;
  for (const folder of tracked ?? []) {
    if (folder.discovered !== true) {
      added += 1;
      if (added >= PROJECT_TRACKED_FOLDERS_MAX) return true;
    }
  }
  return false;
}
