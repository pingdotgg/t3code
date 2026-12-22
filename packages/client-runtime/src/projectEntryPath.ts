// The server reads a leading `~/` (or `~\`) as the home directory, so a workspace entry inside a
// folder literally named `~` is opened as `./~/...` and listed as `~/...`.
export function projectPanelPath(path: string): string {
  return path.startsWith("~/") || path.startsWith("~\\") ? `./${path}` : path;
}

export function projectEntryPath(path: string): string {
  return path.startsWith("./~/") || path.startsWith("./~\\") ? path.slice(2) : path;
}
