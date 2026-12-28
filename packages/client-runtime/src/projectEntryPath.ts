import type { ProjectEntry } from "@t3tools/contracts/project";

// The server reads a leading `~/` (or `~\`) as the home directory, so a workspace entry inside a
// folder literally named `~` is opened as `./~/...` and listed as `~/...`.
export function projectPanelPath(path: string): string {
  return path.startsWith("~/") || path.startsWith("~\\") ? `./${path}` : path;
}

export function projectEntryPath(path: string): string {
  return path.startsWith("./~/") || path.startsWith("./~\\") ? path.slice(2) : path;
}

/**
 * The listed folder ("" for the root) that should lead to `path` but does not show it, as when the
 * file was created after the listing. Null when `path` is listed or its next folder is not read yet.
 */
export function outdatedListingFor(
  path: string,
  listingOf: (directoryPath: string) => ReadonlyArray<ProjectEntry> | undefined,
): string | null {
  let directoryPath = "";
  for (const name of path.split("/")) {
    const listing = listingOf(directoryPath);
    if (listing === undefined) return null;
    const childPath = directoryPath === "" ? name : `${directoryPath}/${name}`;
    if (!listing.some((entry) => entry.path === childPath)) return directoryPath;
    directoryPath = childPath;
  }
  return null;
}
