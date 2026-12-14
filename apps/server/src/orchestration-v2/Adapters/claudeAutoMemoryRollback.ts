import type * as Path from "effect/Path";

import { field } from "../unknownField.ts";

export interface ClaudeAutoMemoryRestore {
  readonly filePath: string;
  /** What the newest removed write left on disk; anything else means another session wrote since. */
  readonly expected: string;
  /** The content before the oldest removed write, or null when that write created the file. */
  readonly restore: string | null;
}

const stringOrUndefined = (value: unknown) => (typeof value === "string" ? value : undefined);

function fileWrite(result: unknown) {
  const filePath = stringOrUndefined(field(result, "filePath"));
  if (filePath === undefined) return undefined;
  const originalFile = field(result, "originalFile");
  const before = originalFile === null ? null : stringOrUndefined(originalFile);
  const written = stringOrUndefined(field(result, "content"));
  if (written !== undefined && before !== undefined) return { filePath, before, after: written };
  const oldString = stringOrUndefined(field(result, "oldString"));
  const newString = stringOrUndefined(field(result, "newString"));
  if (typeof before !== "string" || oldString === undefined || newString === undefined) {
    return undefined;
  }
  const after =
    field(result, "replaceAll") === true
      ? before.replaceAll(oldString, () => newString)
      : before.replace(oldString, () => newString);
  return { filePath, before, after };
}

const relativeBelow = (path: Path.Path, directory: string, target: string) => {
  const relative = path.relative(directory, target);
  return relative.length === 0 ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
    ? undefined
    : relative;
};

/**
 * Every folder the given Claude Code settings name as `autoMemoryDirectory`, not only the one
 * Claude Code would pick: its pick also depends on workspace trust and file ownership, and
 * settings can change after a note is written. Refuses what Claude Code refuses: relative paths,
 * the filesystem root, and `~/` paths that leave the home folder.
 */
export function claudeAutoMemoryDirectories(input: {
  readonly settings: ReadonlyArray<unknown>;
  readonly home: string;
  readonly path: Path.Path;
}): ReadonlyArray<string> {
  const { path, home } = input;
  const directories = new Set<string>();
  for (const settings of input.settings) {
    const configured = field(settings, "autoMemoryDirectory");
    if (typeof configured !== "string") continue;
    const inHome = configured.startsWith("~/") || configured.startsWith("~\\");
    const directory = inHome ? path.resolve(home, configured.slice(2)) : path.resolve(configured);
    if (
      inHome ? relativeBelow(path, home, directory) === undefined : !path.isAbsolute(configured)
    ) {
      continue;
    }
    if (path.dirname(directory) !== directory) directories.add(directory);
  }
  return [...directories];
}

/** Whether a written file is auto-memory: `<projectsDir>/<project>/memory/**` or a configured folder. */
export function isClaudeAutoMemoryPath(
  filePath: string,
  roots: {
    readonly path: Path.Path;
    readonly projectsDir: string;
    readonly autoMemoryDirectories: ReadonlyArray<string>;
  },
): boolean {
  const { path } = roots;
  if (!path.isAbsolute(filePath)) return false;
  const target = path.resolve(filePath);
  const [, folder, ...rest] =
    relativeBelow(path, path.resolve(roots.projectsDir), target)?.split(path.sep) ?? [];
  return (
    (folder === "memory" && rest.length > 0) ||
    roots.autoMemoryDirectories.some(
      (directory) => relativeBelow(path, directory, target) !== undefined,
    )
  );
}

// Claude Code stamps a note's frontmatter `modified:` line on every write, after the content the
// transcript records.
const withoutModifiedStamp = (content: string) => {
  if (!content.startsWith("---\n")) return content;
  const end = content.indexOf("\n---", 3);
  if (end === -1) return content;
  return content.slice(0, end).replace(/^[ \t]*modified:[^\n]*$/gm, "") + content.slice(end);
};

export function isUnchangedSinceRemovedWrite(
  current: string | undefined,
  restore: ClaudeAutoMemoryRestore,
): boolean {
  return (
    current !== undefined &&
    withoutModifiedStamp(current) === withoutModifiedStamp(restore.expected)
  );
}

type FileWrite = NonNullable<ReturnType<typeof fileWrite>>;

// Keeps only each entry's parent link and memory write, so a long transcript is never held whole.
interface TranscriptEntrySummary {
  readonly parentUuid: string | undefined;
  readonly write: FileWrite | undefined;
}

/**
 * Claude Code's auto-memory is written with ordinary Write/Edit calls, so the transcript records
 * each write's prior content. Walks the active branch from `headUuid` back to `cursorUuid`
 * (exclusive; null walks to the session start) and returns how to undo the memory writes on it.
 */
export function createClaudeAutoMemoryRestoreCollector(
  isMemoryPath: (filePath: string) => boolean,
) {
  const entries = new Map<string, TranscriptEntrySummary>();
  let lastUuid: string | undefined;

  return {
    push(line: string): void {
      if (line.length === 0) return;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        return;
      }
      const uuid = stringOrUndefined(field(entry, "uuid"));
      if (uuid === undefined || field(entry, "isSidechain") === true) return;
      const result = field(entry, "toolUseResult");
      const filePath = stringOrUndefined(field(result, "filePath"));
      entries.set(uuid, {
        parentUuid:
          stringOrUndefined(field(entry, "parentUuid")) ??
          stringOrUndefined(field(entry, "logicalParentUuid")),
        write: filePath !== undefined && isMemoryPath(filePath) ? fileWrite(result) : undefined,
      });
      lastUuid = uuid;
    },
    resolve(input: {
      readonly headUuid: string | undefined;
      readonly cursorUuid: string | null;
    }): ReadonlyArray<ClaudeAutoMemoryRestore> {
      const removed: Array<FileWrite> = [];
      const visited = new Set<string>();
      let uuid = input.headUuid ?? lastUuid;
      while (uuid !== undefined && uuid !== input.cursorUuid && !visited.has(uuid)) {
        visited.add(uuid);
        const entry = entries.get(uuid);
        if (entry === undefined) break;
        if (entry.write !== undefined) removed.push(entry.write);
        uuid = entry.parentUuid;
      }
      // Without reaching the cursor the walk cannot tell removed turns from kept ones.
      if (input.cursorUuid !== null && uuid !== input.cursorUuid) return [];
      return finalizeClaudeAutoMemoryRestores(removed);
    },
  };
}

export function claudeAutoMemoryRestores(input: {
  readonly transcriptLines: ReadonlyArray<string>;
  readonly headUuid: string | undefined;
  readonly cursorUuid: string | null;
  readonly isMemoryPath: (filePath: string) => boolean;
}): ReadonlyArray<ClaudeAutoMemoryRestore> {
  const collector = createClaudeAutoMemoryRestoreCollector(input.isMemoryPath);
  for (const line of input.transcriptLines) collector.push(line);
  return collector.resolve({ headUuid: input.headUuid, cursorUuid: input.cursorUuid });
}

function finalizeClaudeAutoMemoryRestores(
  removed: ReadonlyArray<FileWrite>,
): ReadonlyArray<ClaudeAutoMemoryRestore> {
  const restores = new Map<string, ClaudeAutoMemoryRestore>();
  // Another session wrote between two removed writes; undo only the removed writes after it.
  const interleaved = new Set<string>();
  for (const write of removed) {
    if (interleaved.has(write.filePath)) continue;
    const newer = restores.get(write.filePath);
    if (
      newer !== undefined &&
      (newer.restore === null ||
        withoutModifiedStamp(newer.restore) !== withoutModifiedStamp(write.after))
    ) {
      interleaved.add(write.filePath);
      continue;
    }
    restores.set(write.filePath, {
      filePath: write.filePath,
      expected: newer?.expected ?? write.after,
      restore: write.before,
    });
  }
  return [...restores.values()];
}
