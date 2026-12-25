const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u;
const HEADER = /^(?:diff --git |--- |\+\+\+ |Binary files )/u;

/**
 * Bitbucket writes Git patches with `src://` and `dst://` where Git writes `a/` and `b/`. Only
 * headers change: a removed line `-- src://x` reads like one, so hunk lines are counted off.
 */
export function withGitPrefixes(patch: string): string {
  let oldLines = 0;
  let newLines = 0;
  return patch
    .split("\n")
    .map((line) => {
      if (oldLines > 0 || newLines > 0) {
        const kind = line.charAt(0);
        if (kind !== "+" && kind !== "\\") oldLines -= 1;
        if (kind !== "-" && kind !== "\\") newLines -= 1;
        return line;
      }
      const hunk = HUNK.exec(line);
      if (hunk !== null) {
        oldLines = Number(hunk[1] ?? 1);
        newLines = Number(hunk[2] ?? 1);
        return line;
      }
      return HEADER.test(line)
        ? line.replace(/( "?)src:\/\//u, "$1a/").replace(/( "?)dst:\/\/(?!.* "?dst:\/\/)/u, "$1b/")
        : line;
    })
    .join("\n");
}

/** Totals of a patch read without context lines. */
export function countPatch(patch: string) {
  let filesChanged = 0;
  let totalInsertions = 0;
  let totalDeletions = 0;
  let oldLines = 0;
  let newLines = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("-") && oldLines > 0) {
      oldLines -= 1;
      totalDeletions += 1;
    } else if (line.startsWith("+") && newLines > 0) {
      newLines -= 1;
      totalInsertions += 1;
    } else if (line.startsWith("diff --git ")) {
      filesChanged += 1;
    } else {
      const hunk = HUNK.exec(line);
      oldLines = hunk === null ? oldLines : Number(hunk[1] ?? 1);
      newLines = hunk === null ? newLines : Number(hunk[2] ?? 1);
    }
  }
  return { filesChanged, totalInsertions, totalDeletions };
}
