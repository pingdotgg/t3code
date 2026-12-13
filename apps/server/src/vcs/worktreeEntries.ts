// A failed editor save can leave the only copy of an edit in an ignored staging folder.
// The private ignore rule is disposable only when it is the entire folder.
export const EDITOR_IGNORE_RULE = "*\n";

export function editorSaveContents(
  name: string,
  entries: ReadonlyArray<string | { readonly name: string }>,
) {
  if (!name.startsWith(".t3-save-") || entries.length === 0) return "none";
  const first = entries[0]!;
  return entries.length === 1 && (typeof first === "string" ? first : first.name) === ".gitignore"
    ? "marker"
    : "backup";
}

// A bare repository has directories for objects and refs. Three ordinary files with
// these names are not a repository. Treat links and unreadable entries conservatively.
export function containsRepository<T extends { readonly name: string }>(
  entries: ReadonlyArray<T>,
  isFile: (entry: T) => boolean,
) {
  const has = (name: string, directory = false) =>
    entries.some((entry) => entry.name.toLowerCase() === name && (!directory || !isFile(entry)));
  return has(".git") || (has("head") && has("objects", true) && has("refs", true));
}
