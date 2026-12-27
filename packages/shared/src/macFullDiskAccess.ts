// oxlint-disable effecttsgo/node-builtin-import -- Zero-prompt macOS Full Disk Access probe using O_RDONLY open().
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export const MAC_TCC_USER_RELATIVE_PATHS = [
  "Desktop",
  "Documents",
  "Downloads",
  "Pictures",
  "Movies",
  "Music",
  "Library/Application Support/MobileSync",
  "Library/Containers",
  "Library/Group Containers",
  "Library/Safari",
  "Library/Mail",
  "Library/Messages",
  "Library/Calendars",
  "Library/Reminders",
  "Library/Cookies",
] as const;

function macFullDiskAccessProbePaths(homeDir: string): readonly string[] {
  return [
    "/Library/Application Support/com.apple.TCC/TCC.db",
    NodePath.posix.join(homeDir, "Library", "Application Support", "com.apple.TCC", "TCC.db"),
    NodePath.posix.join(homeDir, "Library", "Safari", "Bookmarks.plist"),
    NodePath.posix.join(homeDir, "Library", "Safari", "CloudTabs.db"),
  ];
}

/**
 * Checks macOS Full Disk Access without triggering any OS TCC permission dialog.
 * Opening an FDA-only system database (`TCC.db` or Safari metadata) returns `EPERM`
 * silently when Full Disk Access is absent and succeeds when granted.
 */
export async function hasMacFullDiskAccess(
  homeDir: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  if (platform !== "darwin") return true;
  for (const probePath of macFullDiskAccessProbePaths(homeDir)) {
    try {
      const handle = await NodeFSP.open(probePath, "r");
      await handle.close().catch(() => {});
      return true;
    } catch {
      // EPERM/EACCES/ENOENT: try next FDA-gated probe path without prompting the user.
    }
  }
  return false;
}

function isSameOrChildPosix(parent: string, candidate: string): boolean {
  const normalizedParent = NodePath.posix.resolve(parent);
  const normalizedCandidate = NodePath.posix.resolve(candidate);
  return (
    normalizedCandidate === normalizedParent ||
    normalizedCandidate.startsWith(normalizedParent === "/" ? "/" : `${normalizedParent}/`)
  );
}

/**
 * Returns true if `filePath` is inside a macOS TCC-protected location (user folders,
 * removable `/Volumes/*`, or MobileSync/Safari/Mail data) that triggers an interactive
 * macOS permission dialog when probed without Full Disk Access.
 */
export function isMacTccProtectedPath(filePath: string, homeDir: string): boolean {
  const normalized = NodePath.posix.resolve(filePath).toLowerCase();
  if (normalized.startsWith("/volumes/") && normalized.length > "/Volumes/".length) {
    return true;
  }
  const normalizedHome = NodePath.posix.resolve(homeDir);
  for (const relative of MAC_TCC_USER_RELATIVE_PATHS) {
    if (
      isSameOrChildPosix(NodePath.posix.join(normalizedHome, relative).toLowerCase(), normalized)
    ) {
      return true;
    }
  }
  return false;
}
