import {
  parallelWorkLevelRank,
  type ParallelWorkLevel,
  type ParallelWorkPath,
} from "@t3tools/contracts";

export interface ChangedPath {
  readonly status: string;
  readonly path: string;
  readonly previousPath?: string;
}

/** `git diff --name-status -z -M`: `S\0path\0`, or `Rnn\0old\0new\0` for renames and copies. */
export function parseNameStatus(output: string): ReadonlyArray<ChangedPath> {
  const records = output.split("\0");
  const changes: ChangedPath[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const status = records[index];
    if (status === undefined || status.length === 0) continue;
    const first = records[index + 1];
    if (first === undefined || first.length === 0) break;
    if (status.startsWith("R") || status.startsWith("C")) {
      const second = records[index + 2];
      if (second === undefined || second.length === 0) break;
      changes.push({ status: status[0]!, path: second, previousPath: first });
      index += 2;
    } else {
      changes.push({ status: status[0]!, path: first });
      index += 1;
    }
  }
  return changes;
}

/** Changed paths, renames by both names, that the checkout's threads wrote themselves. */
export function authoredChanges(
  changes: ReadonlyArray<ChangedPath>,
  authored: ReadonlySet<string>,
): Map<string, ChangedPath> {
  const byName = new Map<string, ChangedPath>();
  for (const change of changes) {
    const names = [
      change.path,
      ...(change.previousPath === undefined ? [] : [change.previousPath]),
    ];
    if (!names.some((name) => authored.has(name))) continue;
    for (const name of names) byName.set(name, change);
  }
  return byName;
}

/** A base-side line span, inclusive. An insertion after line n is the point n + 0.5. */
export interface LineSpan {
  readonly start: number;
  readonly end: number;
}

/** `whole` when the file was added, deleted or binary on this side, so every line counts. */
export type FileEdits = "whole" | ReadonlyArray<LineSpan>;

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/;

/**
 * Base-side spans per path from `git diff -U0 --no-color`. A rename's spans are kept under both
 * names. Paths Git quotes (control characters) are skipped; their changes then read as unknown.
 */
export function parseZeroContextDiff(output: string): Map<string, FileEdits> {
  const edits = new Map<string, FileEdits>();
  let names: string[] = [];
  let spans: LineSpan[] | "whole" = [];
  const flush = () => {
    for (const name of names) edits.set(name, spans);
    names = [];
    spans = [];
  };
  for (const line of output.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush();
      continue;
    }
    const renamed = /^rename (?:from|to) (.+)$/.exec(line);
    if (renamed !== null) {
      if (!names.includes(renamed[1]!)) names.push(renamed[1]!);
      continue;
    }
    if (line.startsWith("--- ")) {
      const name = line.slice(4);
      if (name === "/dev/null") spans = "whole";
      else if (name.startsWith("a/") && !names.includes(name.slice(2))) names.push(name.slice(2));
      continue;
    }
    if (line.startsWith("+++ ")) {
      const name = line.slice(4);
      if (name === "/dev/null") spans = "whole";
      else if (name.startsWith("b/") && !names.includes(name.slice(2))) names.push(name.slice(2));
      continue;
    }
    if (line.startsWith("Binary files ")) {
      const match =
        /^Binary files (?:a\/(.+?)|\/dev\/null) and (?:b\/(.+?)|\/dev\/null) differ$/.exec(line);
      for (const name of [match?.[1], match?.[2]]) {
        if (name !== undefined && !names.includes(name)) names.push(name);
      }
      spans = "whole";
      continue;
    }
    const hunk = HUNK_HEADER.exec(line);
    if (hunk === null || spans === "whole") continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    spans.push(
      count === 0 ? { start: start + 0.5, end: start + 0.5 } : { start, end: start + count - 1 },
    );
  }
  flush();
  return edits;
}

/** Spans that overlap or sit on neighbouring lines, which Git also merges as one conflict. */
export function editsTouch(left: FileEdits | undefined, right: FileEdits | undefined): boolean {
  // An unknown side (quoted path, mode-only change) is not evidence of disjoint edits.
  if (left === undefined || right === undefined) return true;
  if (left === "whole" || right === "whole") return true;
  return left.some((a) => right.some((b) => a.start <= b.end + 1 && b.start <= a.end + 1));
}

/**
 * `git merge-tree --write-tree --name-only --no-messages -z`: the tree, then each conflicted path,
 * then an empty record. Exit code 1 means conflicts; anything else carries no conflict list.
 */
export function parseMergeTreeConflicts(output: string, exitCode: number): ReadonlySet<string> {
  if (exitCode !== 1) return new Set();
  const records = output.split("\0");
  const conflicted = new Set<string>();
  for (const record of records.slice(1)) {
    if (record.length === 0) break;
    conflicted.add(record);
  }
  return conflicted;
}

export function classifyPaths(input: {
  readonly shared: ReadonlyArray<string>;
  readonly leftEdits: ReadonlyMap<string, FileEdits>;
  readonly rightEdits: ReadonlyMap<string, FileEdits>;
  readonly conflicted: ReadonlySet<string>;
}): ReadonlyArray<ParallelWorkPath> {
  return input.shared
    .map((path) => {
      const level: ParallelWorkLevel = input.conflicted.has(path)
        ? "conflict"
        : editsTouch(input.leftEdits.get(path), input.rightEdits.get(path))
          ? "overlapping_edits"
          : "shared_path";
      return { path, level };
    })
    .toSorted(
      (a, b) =>
        parallelWorkLevelRank(b.level) - parallelWorkLevelRank(a.level) ||
        a.path.localeCompare(b.path),
    );
}

export function highestLevel(paths: ReadonlyArray<ParallelWorkPath>): ParallelWorkLevel {
  return paths.reduce<ParallelWorkLevel>(
    (level, path) =>
      parallelWorkLevelRank(path.level) > parallelWorkLevelRank(level) ? path.level : level,
    "shared_path",
  );
}

/** What an agent is told once per change in a collision, so repeats are not news. */
export function warningFingerprint(input: {
  readonly level: ParallelWorkLevel;
  readonly paths: ReadonlyArray<ParallelWorkPath>;
}): string {
  return [input.level, ...input.paths.map((path) => `${path.level}:${path.path}`)].join("\n");
}
