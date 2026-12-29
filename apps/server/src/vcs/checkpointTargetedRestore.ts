import { unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";

/** Above this, one full restore costs less than handling paths one by one. */
const MAX_PATHS = 512;
const IGNORE_OR_ATTRIBUTES_PATH = /(?:^|\/)\.(?:gitignore|gitattributes)$/i;

export interface TargetedRestore {
  /** Paths from the working-tree root the checkpoint does not have. */
  readonly toDelete: ReadonlyArray<string>;
  /** Paths from the working-tree root to write from the checkpoint. */
  readonly toRestore: ReadonlyArray<string>;
}

/**
 * The untracked directories `git clean -dn` lists, relative to the folder it ran in. Undefined
 * when only a real `git clean` gets the result right.
 */
export const parseCleanDryRunDirs = (stdout: string): ReadonlyArray<string> | undefined => {
  const dirs: Array<string> = [];
  for (const line of stdout.split("\n")) {
    if (line === "" || line.startsWith("Would skip repository ")) continue;
    if (!line.startsWith("Would remove ")) return undefined;
    const raw = line.slice("Would remove ".length);
    const decoded = raw.startsWith('"') ? unquoteGitPatchPath(raw) : raw;
    if (decoded.includes("\uFFFD") || IGNORE_OR_ATTRIBUTES_PATH.test(decoded)) return undefined;
    if (!decoded.endsWith("/")) continue;
    // Git lists an empty nested workspace as `./`; removing it needs the full restore.
    if (decoded === "./" || decoded.startsWith("../")) return undefined;
    dirs.push(decoded.slice(0, -1));
  }
  return dirs;
};

const ancestorsOf = (paths: Iterable<string>) => {
  const ancestors = new Set<string>();
  for (const entryPath of paths) {
    for (let end = entryPath.lastIndexOf("/"); end > 0; end = entryPath.lastIndexOf("/", end - 1)) {
      const parent = entryPath.slice(0, end);
      if (ancestors.has(parent)) break;
      ancestors.add(parent);
    }
  }
  return ancestors;
};

const hasCaseCollision = (paths: ReadonlyArray<string>) => {
  const spellings = new Map<string, string>();
  for (const entryPath of [...paths, ...ancestorsOf(paths)]) {
    const folded = entryPath.normalize("NFC").toLowerCase();
    if ((spellings.get(folded) ?? entryPath) !== entryPath) return true;
    spellings.set(folded, entryPath);
  }
  return false;
};

/**
 * What turns the workspace into the checkpoint, from `git diff-tree -r -z --raw --no-renames`.
 * Undefined when changing paths one by one could end up different from a full restore: ignore or
 * attribute rules change, a submodule moves, a path swaps between file and directory, or two
 * spellings share one file.
 */
export const planTargetedRestore = (input: {
  readonly diff: string;
  /** Paths to write even where both trees agree: their bytes on disk may not match the blob. */
  readonly rewritePaths: ReadonlyArray<string>;
  readonly prefix: string;
  readonly ignoreCase: boolean;
  readonly cleanDirs: ReadonlyArray<string>;
}): TargetedRestore | undefined => {
  const toDelete: Array<string> = [];
  const toRestore: Array<string> = [];
  const fields = input.diff.split("\0");
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const entryPath = fields[index + 1]!;
    const header = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([ADMT])$/.exec(fields[index]!);
    if (
      header === null ||
      header[1] === "160000" ||
      header[2] === "160000" ||
      entryPath.includes("\uFFFD") ||
      !entryPath.startsWith(input.prefix) ||
      IGNORE_OR_ATTRIBUTES_PATH.test(entryPath)
    ) {
      return undefined;
    }
    (header[3] === "D" ? toDelete : toRestore).push(entryPath);
  }
  const planned = new Set([...toDelete, ...toRestore]);
  for (const entryPath of new Set(input.rewritePaths)) {
    if (planned.has(entryPath)) continue;
    if (entryPath.includes("\uFFFD")) return undefined;
    toRestore.push(entryPath);
  }
  if (toDelete.length + toRestore.length > MAX_PATHS) return undefined;
  if (input.ignoreCase && hasCaseCollision([...toDelete, ...toRestore])) return undefined;
  const restoreAncestors = ancestorsOf(toRestore);
  if (toDelete.some((entryPath) => restoreAncestors.has(entryPath))) return undefined;
  const removedDirs = input.cleanDirs.map((dir) => `${input.prefix}${dir}`);
  const replacedDirs = ancestorsOf([...toDelete, ...removedDirs]);
  for (const dir of removedDirs) replacedDirs.add(dir);
  if (toRestore.some((entryPath) => replacedDirs.has(entryPath))) return undefined;
  return { toDelete, toRestore };
};
