import type { CheckpointChangedFile } from "@t3tools/contracts";

export interface TurnDiffFileSummary {
  readonly path: string;
  readonly previousPath?: string;
  readonly additions: number;
  readonly deletions: number;
}

export function parseTurnDiffFilesFromNumstat(numstat: string): ReadonlyArray<TurnDiffFileSummary> {
  const records = numstat.split("\0");
  const files: TurnDiffFileSummary[] = [];

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    const counts = /^(\d+|-)\t(\d+|-)\t/.exec(record);
    if (!counts) continue;

    let path = record.slice(counts[0].length);
    let previousPath: string | undefined;
    if (path.length === 0) {
      previousPath = records[index + 1];
      path = records[index + 2] ?? "";
      index += 2;
    }
    if (path.length === 0) continue;

    files.push({
      path,
      ...(previousPath === undefined ? {} : { previousPath }),
      additions: counts[1] === "-" ? 0 : Number(counts[1]),
      deletions: counts[2] === "-" ? 0 : Number(counts[2]),
    });
  }

  return files.toSorted((left, right) => left.path.localeCompare(right.path));
}

export function isGitImport(
  file: TurnDiffFileSummary,
  authoredPaths: ReadonlySet<string> | null,
): boolean {
  return (
    authoredPaths !== null &&
    !authoredPaths.has(file.path) &&
    (file.previousPath === undefined || !authoredPaths.has(file.previousPath))
  );
}

const nameStatusCodes: ReadonlyMap<string, CheckpointChangedFile["status"]> = new Map([
  ["A", "added"],
  ["M", "modified"],
  ["D", "deleted"],
  ["R", "renamed"],
  ["T", "type_changed"],
]);

/** Git's -z format preserves tabs, newlines, backslashes, and spaces in paths. */
export function parseCheckpointChangedFiles(
  output: string,
): ReadonlyArray<CheckpointChangedFile> | undefined {
  if (output === "") return [];
  if (!output.endsWith("\0")) return undefined;
  const fields = output.slice(0, -1).split("\0");
  const files: CheckpointChangedFile[] = [];

  for (let index = 0; index < fields.length;) {
    const code = fields[index++];
    const status = nameStatusCodes.get(code?.charAt(0) ?? "");
    const firstPath = fields[index++];
    if (status === undefined || !firstPath) return undefined;
    if (status === "renamed") {
      const path = fields[index++];
      if (!path) return undefined;
      files.push({ path, status, previousPath: firstPath });
    } else {
      files.push({ path: firstPath, status });
    }
  }
  // Code-unit order keeps the offset stable across host locales and handles case distinctly.
  return files.toSorted((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
}
