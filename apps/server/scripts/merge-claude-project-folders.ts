#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import { ServerCliCommandExitError } from "./cliErrors.ts";
import {
  type ContainerPathMapRule,
  describeRule,
  ensureOutsideSharedHome,
  isIdentityRule,
  isInside,
  loadContainerPathMap,
  resolveThroughSymlinks,
  rewriteContainerPath,
  validateContainerPathMap,
} from "./containerMigrationPaths.ts";
import { collectBytes, runProcess } from "./containerMigrationShared.ts";

// UNCONFIRMED: Claude may truncate or hash folder names past some length. Nothing in this repo or
// .repos/ says where, so any name longer than this is left alone.
export const CLAUDE_FOLDER_NAME_LENGTH_THRESHOLD = 200;

export class ClaudeFolderMergeProjectsDirMissingError extends Schema.TaggedError<ClaudeFolderMergeProjectsDirMissingError>()(
  "ClaudeFolderMergeProjectsDirMissingError",
  { projectsDir: Schema.String },
) {
  override get message(): string {
    return `The projects dir '${this.projectsDir}' does not exist. Pass --projects-dir if Claude keeps its sessions elsewhere.`;
  }
}

export class ClaudeFolderMergeUsageError extends Schema.TaggedError<ClaudeFolderMergeUsageError>()(
  "ClaudeFolderMergeUsageError",
  { reason: Schema.String },
) {
  override get message(): string {
    return `${this.reason} Run with --help for usage.`;
  }
}

export class ClaudeFolderMergeMapConflictError extends Schema.TaggedError<ClaudeFolderMergeMapConflictError>()(
  "ClaudeFolderMergeMapConflictError",
  { files: Schema.Array(Schema.String), problems: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `The map files ${this.files.join(", ")} cannot be combined:\n${this.problems.map((problem) => `  - ${problem}`).join("\n")}`;
  }
}

export class ClaudeFolderMergeBackupDirError extends Schema.TaggedError<ClaudeFolderMergeBackupDirError>()(
  "ClaudeFolderMergeBackupDirError",
  { backupDir: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `Refusing backup dir '${this.backupDir}': ${this.reason}`;
  }
}

export class ClaudeFolderMergeBackupError extends Schema.TaggedError<ClaudeFolderMergeBackupError>()(
  "ClaudeFolderMergeBackupError",
  { tarball: Schema.String, missing: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `The backup '${this.tarball}' does not hold everything the merge will move. Nothing was moved. Missing from it:\n${this.missing.map((entry) => `  - ${entry}`).join("\n")}`;
  }
}

export class ClaudeFolderMergeOutputExistsError extends Schema.TaggedError<ClaudeFolderMergeOutputExistsError>()(
  "ClaudeFolderMergeOutputExistsError",
  { path: Schema.String },
) {
  override get message(): string {
    return `'${this.path}' already exists. Nothing was written or moved; the script never overwrites.`;
  }
}

export class ClaudeFolderMergeMoveError extends Schema.TaggedError<ClaudeFolderMergeMoveError>()(
  "ClaudeFolderMergeMoveError",
  { from: Schema.String, to: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not move '${this.from}' to '${this.to}'. The script never falls back to copying. Moves done so far are in the undo log.`;
  }
}

export class ClaudeFolderMergeUndoBackupMissingError extends Schema.TaggedError<ClaudeFolderMergeUndoBackupMissingError>()(
  "ClaudeFolderMergeUndoBackupMissingError",
  {
    backupPath: Schema.String,
    moves: Schema.Array(Schema.Struct({ from: Schema.String, to: Schema.String })),
  },
) {
  override get message(): string {
    const moves = this.moves.map((move) => `  ${move.from} -> ${move.to}`).join("\n");
    return `The backup '${this.backupPath}' is missing or does not hold every backed-up folder. Nothing was changed. To undo by hand, move each entry back:\n${moves}`;
  }
}

interface ClaudeFolderSessionEntry {
  readonly name: string;
  readonly kind: "file" | "directory";
}

interface ClaudeFolderSessionMove {
  readonly id: string;
  readonly entries: ReadonlyArray<ClaudeFolderSessionEntry>;
}

interface ClaudeFolderConflict extends ClaudeFolderSessionMove {
  readonly reason: "target-has-session" | "another-source-moves-it";
}

interface ClaudeFolderRecent extends ClaudeFolderSessionMove {
  readonly minutesAgo: number;
}

interface ClaudeFolderMemoryItem {
  readonly file: string;
  readonly targetHasOne: boolean;
}

interface ClaudeFolderMergeSource {
  readonly source: string;
  readonly rule: ContainerPathMapRule;
  readonly moves: ReadonlyArray<ClaudeFolderSessionMove>;
  readonly conflicts: ReadonlyArray<ClaudeFolderConflict>;
  readonly recent: ReadonlyArray<ClaudeFolderRecent>;
  readonly memory: ReadonlyArray<ClaudeFolderMemoryItem>;
  readonly other: ReadonlyArray<string>;
}

interface ClaudeFolderMergeTarget {
  readonly target: string;
  readonly targetExists: boolean;
  readonly sources: ReadonlyArray<ClaudeFolderMergeSource>;
}

interface ClaudeFolderDuplicate {
  readonly id: string;
  readonly folders: ReadonlyArray<string>;
}

interface ClaudeFolderMergePlan {
  readonly projectsDir: string;
  readonly rules: ReadonlyArray<ContainerPathMapRule>;
  readonly quietMinutes: number;
  readonly recentAfter: string;
  readonly targets: ReadonlyArray<ClaudeFolderMergeTarget>;
  readonly longNames: ReadonlyArray<string>;
  readonly unmapped: ReadonlyArray<string>;
  readonly duplicates: ReadonlyArray<ClaudeFolderDuplicate>;
}

interface ClaudeFolderMergeInput {
  readonly projectsDir: string;
  readonly rules: ReadonlyArray<ContainerPathMapRule>;
  readonly quietMinutes: number;
}

type ClaudeFolderCheckStatus = "collisions" | "not-merged" | "attention";

interface ClaudeFolderCheckFolder {
  readonly folder: string;
  readonly status: ClaudeFolderCheckStatus;
  readonly reasons: ReadonlyArray<string>;
}

interface ClaudeFolderCheck {
  readonly projectsDir: string;
  readonly duplicates: ReadonlyArray<ClaudeFolderDuplicate>;
  readonly remaining: ReadonlyArray<ClaudeFolderCheckFolder>;
  readonly exitCode: 0 | 2 | 3;
  readonly plan: ClaudeFolderMergePlan;
}

const ClaudeFolderMergeUndoLog = Schema.Struct({
  version: Schema.Literal(1),
  projectsDir: Schema.String,
  appliedAt: Schema.String,
  backupPath: Schema.String,
  backedUpFolders: Schema.Array(Schema.String),
  createdFolders: Schema.Array(Schema.String),
  removedFolders: Schema.Array(Schema.String),
  moves: Schema.Array(
    Schema.Struct({
      from: Schema.String,
      to: Schema.String,
      kind: Schema.Literals(["file", "directory"]),
    }),
  ),
});
type ClaudeFolderMergeUndoLog = typeof ClaudeFolderMergeUndoLog.Type;

const decodeUndoLog = Schema.decodeEffect(Schema.fromJsonString(ClaudeFolderMergeUndoLog));
const encodeUndoLog = Schema.encodeEffect(fromJsonStringPretty(ClaudeFolderMergeUndoLog));

interface ClaudeFolderMergeUndoPlan {
  readonly log: ClaudeFolderMergeUndoLog;
  readonly setAsideDir: string;
  readonly foldersToSetAside: ReadonlyArray<string>;
  readonly foldersToRestore: ReadonlyArray<string>;
}

interface ClaudeFolderMergeUndoResult {
  readonly setAsideDir: string;
  readonly movedBack: ReadonlyArray<string>;
  readonly leftSetAside: ReadonlyArray<{
    readonly path: string;
    readonly changedSinceApply: boolean;
  }>;
  readonly duplicates: ReadonlyArray<ClaudeFolderDuplicate>;
}

export const encodeClaudeProjectFolderName = (value: string): string =>
  value.replace(/[^A-Za-z0-9]/g, "-");

const isContainerNamedFolder = (name: string): boolean =>
  name.startsWith("-workspaces-") ||
  name.startsWith("-mnt-t3-state-worktrees-") ||
  (name.startsWith("-home-") &&
    (name.includes("-workspaces-worktrees-") || name.includes("--t3-worktrees-")));

const SESSION_HEAD_BYTES = 64 * 1024;
const SESSION_FILES_READ = 10;
const decodeJsonString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));

const skipSpace = (text: string, from: number) => {
  let index = from;
  while (index < text.length && " \t\r\n".includes(text.charAt(index))) index++;
  return index;
};

const endOfString = (text: string, open: number) => {
  for (let index = open + 1; index < text.length; index++) {
    const char = text.charAt(index);
    if (char === "\\") index++;
    else if (char === '"') return index + 1;
  }
  return undefined;
};

// The head can cut a line off inside a long "message", so the line is scanned rather than decoded;
// Claude writes "cwd" before "message".
const readTopLevelCwd = (line: string) => {
  let index = skipSpace(line, 0);
  if (line.charAt(index) !== "{") return undefined;
  let depth = 1;
  let expectingKey = true;
  for (index++; index < line.length; index++) {
    const char = line.charAt(index);
    if (char === '"') {
      const end = endOfString(line, index);
      if (end === undefined) return undefined;
      if (depth > 1 || !expectingKey) {
        index = end - 1;
        continue;
      }
      expectingKey = false;
      const colon = skipSpace(line, end);
      if (line.charAt(colon) !== ":") return undefined;
      const value = skipSpace(line, colon + 1);
      if (line.slice(index, end) === '"cwd"' && line.charAt(value) === '"') {
        const valueEnd = endOfString(line, value);
        if (valueEnd === undefined) return undefined;
        return Option.getOrUndefined(decodeJsonString(line.slice(value, valueEnd)));
      }
      index = value - 1;
    } else if (char === "{" || char === "[") {
      depth++;
    } else if (char === "}" || char === "]") {
      depth--;
      if (depth === 0) return undefined;
    } else if (char === "," && depth === 1) {
      expectingKey = true;
    }
  }
  return undefined;
};

const readSessionCwd = Effect.fn("claudeFolderMerge.readSessionCwd")(function* (
  folderPath: string,
  children: ReadonlyArray<FileSystem.DirectoryEntry>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sessions = children
    .filter((child) => child.type === "File" && child.name.endsWith(".jsonl"))
    .map((child) => child.name)
    .sort()
    .slice(0, SESSION_FILES_READ);
  for (const session of sessions) {
    const head = yield* collectBytes(
      fs.stream(path.join(folderPath, session), { bytesToRead: SESSION_HEAD_BYTES }),
    ).pipe(Effect.orElseSucceed(() => Buffer.alloc(0)));
    for (const line of head.toString("utf8").split("\n")) {
      const cwd = readTopLevelCwd(line);
      if (cwd !== undefined) return cwd;
    }
  }
  return undefined;
});

const isoFromMillis = (millis: number): string => DateTime.formatIso(DateTime.makeUnsafe(millis));

export const loadClaudeFolderMergeRules = Effect.fn("loadClaudeFolderMergeRules")(function* (
  files: ReadonlyArray<string>,
) {
  const filesByRule = new Map<string, { rule: ContainerPathMapRule; files: Array<string> }>();
  for (const file of files) {
    for (const rule of yield* loadContainerPathMap(file)) {
      const key = `${rule.from}\u0000${rule.to}`;
      const known = filesByRule.get(key);
      if (known === undefined) filesByRule.set(key, { rule, files: [file] });
      else if (!known.files.includes(file)) known.files.push(file);
    }
  }
  const entries = [...filesByRule.values()];
  const rules = entries.map((entry) => entry.rule);
  const problems = [...validateContainerPathMap(rules)];

  const byEncodedFrom = new Map<string, ContainerPathMapRule>();
  for (const rule of rules) {
    const encoded = encodeClaudeProjectFolderName(rule.from);
    const other = byEncodedFrom.get(encoded);
    if (other !== undefined && other.to !== rule.to) {
      problems.push(
        `${describeRule(rule)} and ${describeRule(other)}: both 'from' paths name the Claude folder '${encoded}' but map it to different places`,
      );
    } else if (other === undefined) {
      byEncodedFrom.set(encoded, rule);
    }
  }

  if (problems.length > 0) {
    const annotated = problems.map((problem) => {
      const involved = entries
        .filter((entry) => problem.includes(describeRule(entry.rule)))
        .flatMap((entry) => entry.files);
      const named = [...new Set(involved)];
      return named.length > 0 ? `${problem} (from ${named.join(", ")})` : problem;
    });
    return yield* new ClaudeFolderMergeMapConflictError({ files, problems: annotated });
  }
  return rules;
});

const runTar = Effect.fn("claudeFolderMerge.tar")(function* (args: ReadonlyArray<string>) {
  const { stdout, exitCode } = yield* runProcess("tar", args);
  if (exitCode !== 0) {
    return yield* new ServerCliCommandExitError({ command: "tar", args: [...args], exitCode });
  }
  return stdout;
});

const tarListing = Effect.fn("claudeFolderMerge.tarListing")(function* (tarball: string) {
  const output = yield* runTar(["-tzf", tarball]);
  return new Set(
    output
      .split("\n")
      .map((line) => line.replace(/^\.\//, "").replace(/\/+$/, ""))
      .filter((line) => line !== ""),
  );
});

interface WalkedEntry {
  readonly path: string;
  readonly type: FileSystem.File.Type;
}

const walkEntries = Effect.fn("claudeFolderMerge.walkEntries")(function* (
  dir: string,
): Effect.fn.Return<
  ReadonlyArray<WalkedEntry>,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const found: Array<WalkedEntry> = [];
  for (const entry of yield* fs.readDirectoryEntries(dir)) {
    const entryPath = path.join(dir, entry.name);
    if (entry.type === "Directory") found.push(...(yield* walkEntries(entryPath)));
    else found.push({ path: entryPath, type: entry.type });
  }
  return found;
});

const newestMtime = Effect.fn("claudeFolderMerge.newestMtime")(function* (
  absolute: string,
  kind: "file" | "directory",
) {
  const fs = yield* FileSystem.FileSystem;
  const files =
    kind === "file"
      ? [absolute]
      : (yield* walkEntries(absolute)).filter((entry) => entry.type === "File").map((e) => e.path);
  const times = yield* Effect.forEach(
    files,
    (file) =>
      fs.stat(file).pipe(
        Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime()),
        Effect.orElseSucceed(() => undefined),
      ),
    { concurrency: 16 },
  );
  let newest: number | undefined;
  for (const time of times) {
    if (time !== undefined && (newest === undefined || time > newest)) newest = time;
  }
  return newest;
});

const listTopLevelFolders = Effect.fn("claudeFolderMerge.listTopLevelFolders")(function* (
  projectsDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(projectsDir))) {
    return yield* new ClaudeFolderMergeProjectsDirMissingError({ projectsDir });
  }
  const entries = yield* fs.readDirectoryEntries(projectsDir);
  const folders = entries
    .filter((entry) => entry.type === "Directory")
    .map((entry) => entry.name)
    .sort();
  return yield* Effect.forEach(
    folders,
    (name) =>
      Effect.map(fs.readDirectoryEntries(`${projectsDir}/${name}`), (children) => ({
        name,
        children,
      })),
    { concurrency: 8 },
  );
});

const findDuplicates = (
  folders: ReadonlyArray<{
    readonly name: string;
    readonly children: ReadonlyArray<FileSystem.DirectoryEntry>;
  }>,
): ReadonlyArray<ClaudeFolderDuplicate> => {
  const byId = new Map<string, Array<string>>();
  for (const folder of folders) {
    for (const child of folder.children) {
      if (child.type !== "File" || !child.name.endsWith(".jsonl")) continue;
      const id = child.name.slice(0, -".jsonl".length);
      byId.set(id, [...(byId.get(id) ?? []), folder.name]);
    }
  }
  return [...byId.entries()]
    .filter(([, names]) => names.length > 1)
    .map(([id, names]) => ({ id, folders: names }))
    .sort((a, b) => a.id.localeCompare(b.id));
};

const groupSessions = (
  children: ReadonlyArray<FileSystem.DirectoryEntry>,
): {
  readonly sessions: Map<string, Array<ClaudeFolderSessionEntry>>;
  readonly other: Array<string>;
  readonly hasMemoryDir: boolean;
} => {
  const sessions = new Map<string, Array<ClaudeFolderSessionEntry>>();
  const other: Array<string> = [];
  let hasMemoryDir = false;
  const add = (id: string, entry: ClaudeFolderSessionEntry) =>
    sessions.set(id, [...(sessions.get(id) ?? []), entry]);
  for (const child of [...children].sort((a, b) => a.name.localeCompare(b.name))) {
    if (child.type === "Directory" && child.name === "memory") hasMemoryDir = true;
    else if (child.type === "File" && child.name.endsWith(".jsonl") && child.name.length > 6) {
      add(child.name.slice(0, -".jsonl".length), { name: child.name, kind: "file" });
    } else if (child.type === "Directory") add(child.name, { name: child.name, kind: "directory" });
    else other.push(child.name);
  }
  return { sessions, other, hasMemoryDir };
};

export const planClaudeFolderMerge = Effect.fn("planClaudeFolderMerge")(function* (
  input: ClaudeFolderMergeInput,
) {
  const path = yield* Path.Path;
  const now = yield* Clock.currentTimeMillis;
  const folders = yield* listTopLevelFolders(input.projectsDir);
  const childrenByFolder = new Map(folders.map((folder) => [folder.name, folder.children]));

  const ordered = input.rules
    .filter((rule) => !isIdentityRule(rule))
    .map((rule) => ({ rule, encodedFrom: encodeClaudeProjectFolderName(rule.from) }))
    .toSorted((a, b) => b.encodedFrom.length - a.encodedFrom.length);
  const samePathFolders = input.rules
    .filter(isIdentityRule)
    .map((rule) => encodeClaudeProjectFolderName(rule.from));
  const underSamePath = (folder: string) =>
    samePathFolders.some((encoded) => folder === encoded || folder.startsWith(`${encoded}-`));

  const longNames: Array<string> = [];
  const unmapped: Array<string> = [];
  const pending = new Map<
    string,
    Array<{ readonly folder: string; readonly rule: ContainerPathMapRule }>
  >();
  for (const { name: folder } of folders) {
    const match = ordered.find(
      ({ encodedFrom }) => folder === encodedFrom || folder.startsWith(`${encodedFrom}-`),
    );
    if (match === undefined) {
      if (isContainerNamedFolder(folder) && !underSamePath(folder)) unmapped.push(folder);
      continue;
    }
    let rule = match.rule;
    let target =
      encodeClaudeProjectFolderName(match.rule.to) + folder.slice(match.encodedFrom.length);
    // The encoding is lossy, so a prefix match can be a sibling like /workspaces/repo-docs; the
    // launch directory recorded in a session settles which rule really applies.
    if (folder !== match.encodedFrom) {
      const cwd = yield* readSessionCwd(
        path.join(input.projectsDir, folder),
        childrenByFolder.get(folder) ?? [],
      );
      if (cwd !== undefined && encodeClaudeProjectFolderName(cwd) === folder) {
        const hit = rewriteContainerPath(input.rules, cwd);
        if (hit === undefined) {
          if (!underSamePath(folder)) unmapped.push(folder);
          continue;
        }
        rule = hit.rule;
        target = encodeClaudeProjectFolderName(hit.rewritten);
      }
    }
    if (target === folder) continue;
    if (
      folder.length > CLAUDE_FOLDER_NAME_LENGTH_THRESHOLD ||
      target.length > CLAUDE_FOLDER_NAME_LENGTH_THRESHOLD
    ) {
      longNames.push(folder);
      continue;
    }
    pending.set(target, [...(pending.get(target) ?? []), { folder, rule }]);
  }

  const recentCutoff = now - input.quietMinutes * 60_000;
  const targets: Array<ClaudeFolderMergeTarget> = [];
  for (const target of [...pending.keys()].sort()) {
    const sources = pending.get(target) ?? [];
    const targetChildren = childrenByFolder.get(target);
    const targetNames = new Set((targetChildren ?? []).map((child) => child.name));
    const targetPath = path.join(input.projectsDir, target);
    const grouped = sources.map((entry) => ({
      ...entry,
      ...groupSessions(childrenByFolder.get(entry.folder) ?? []),
    }));

    const sourcesPerId = new Map<string, number>();
    for (const entry of grouped) {
      for (const id of entry.sessions.keys()) sourcesPerId.set(id, (sourcesPerId.get(id) ?? 0) + 1);
    }

    const targetMemory = new Set<string>();
    if (targetNames.has("memory")) {
      const memoryDir = path.join(targetPath, "memory");
      for (const file of yield* walkEntries(memoryDir)) {
        targetMemory.add(path.relative(memoryDir, file.path));
      }
    }

    const mergedSources: Array<ClaudeFolderMergeSource> = [];
    for (const entry of grouped.toSorted((a, b) => a.folder.localeCompare(b.folder))) {
      const sourcePath = path.join(input.projectsDir, entry.folder);
      const moves: Array<ClaudeFolderSessionMove> = [];
      const conflicts: Array<ClaudeFolderConflict> = [];
      const recent: Array<ClaudeFolderRecent> = [];
      for (const [id, entries] of entry.sessions) {
        const sorted = entries.toSorted((a, b) =>
          a.kind === b.kind ? 0 : a.kind === "file" ? -1 : 1,
        );
        if (targetNames.has(`${id}.jsonl`) || targetNames.has(id)) {
          conflicts.push({ id, entries: sorted, reason: "target-has-session" });
          continue;
        }
        if ((sourcesPerId.get(id) ?? 0) > 1) {
          conflicts.push({ id, entries: sorted, reason: "another-source-moves-it" });
          continue;
        }
        const times = yield* Effect.forEach(
          sorted,
          (item) => newestMtime(path.join(sourcePath, item.name), item.kind),
          { concurrency: 4 },
        );
        const newest = times.reduce<number | undefined>(
          (best, time) => (time !== undefined && (best === undefined || time > best) ? time : best),
          undefined,
        );
        if (newest !== undefined && newest > recentCutoff) {
          recent.push({
            id,
            entries: sorted,
            minutesAgo: Math.max(0, Math.round((now - newest) / 60_000)),
          });
        } else {
          moves.push({ id, entries: sorted });
        }
      }

      const memory: Array<ClaudeFolderMemoryItem> = [];
      if (entry.hasMemoryDir) {
        const memoryDir = path.join(sourcePath, "memory");
        for (const file of yield* walkEntries(memoryDir)) {
          const relative = path.relative(memoryDir, file.path);
          memory.push({ file: relative, targetHasOne: targetMemory.has(relative) });
        }
        memory.sort((a, b) => a.file.localeCompare(b.file));
      }

      mergedSources.push({
        source: entry.folder,
        rule: entry.rule,
        moves: moves.toSorted((a, b) => a.id.localeCompare(b.id)),
        conflicts: conflicts.toSorted((a, b) => a.id.localeCompare(b.id)),
        recent: recent.toSorted((a, b) => a.id.localeCompare(b.id)),
        memory,
        other: entry.other,
      });
    }
    targets.push({ target, targetExists: targetChildren !== undefined, sources: mergedSources });
  }

  const plan: ClaudeFolderMergePlan = {
    projectsDir: input.projectsDir,
    rules: input.rules,
    quietMinutes: input.quietMinutes,
    recentAfter: isoFromMillis(recentCutoff),
    targets,
    longNames,
    unmapped,
    duplicates: findDuplicates(folders),
  };
  return plan;
});

const sourcesOf = (plan: ClaudeFolderMergePlan) => plan.targets.flatMap((target) => target.sources);

const countSessions = (plan: ClaudeFolderMergePlan) =>
  sourcesOf(plan).reduce((total, source) => total + source.moves.length, 0);

export const claudeFolderMergeExitCode = (plan: ClaudeFolderMergePlan): 0 | 2 | 3 => {
  const sources = sourcesOf(plan);
  const needsAttention =
    plan.longNames.length > 0 ||
    plan.unmapped.length > 0 ||
    plan.duplicates.length > 0 ||
    sources.some((source) => source.recent.length > 0 || source.other.length > 0);
  if (needsAttention) return 3;
  const collisions = sources.some(
    (source) => source.conflicts.length > 0 || source.memory.length > 0,
  );
  return collisions ? 2 : 0;
};

export const checkClaudeFolders = Effect.fn("checkClaudeFolders")(function* (
  input: ClaudeFolderMergeInput,
) {
  const plan = yield* planClaudeFolderMerge(input);
  const folders = yield* listTopLevelFolders(input.projectsDir);
  const sources = new Map(sourcesOf(plan).map((source) => [source.source, source]));
  const remaining: Array<ClaudeFolderCheckFolder> = [];
  for (const { name } of folders) {
    const source = sources.get(name);
    const planHasItems =
      source !== undefined &&
      [source.moves, source.conflicts, source.recent, source.other, source.memory].some(
        (items) => items.length > 0,
      );
    if (
      !isContainerNamedFolder(name) &&
      !plan.unmapped.includes(name) &&
      !plan.longNames.includes(name) &&
      !planHasItems
    ) {
      continue;
    }
    const reasons: Array<string> = [];
    let status: ClaudeFolderCheckStatus = "collisions";
    if (plan.longNames.includes(name)) {
      status = "attention";
      reasons.push("name too long to map safely");
    } else if (source === undefined) {
      status = "attention";
      reasons.push("no --map rule covers it");
    } else {
      if (source.recent.length > 0) reasons.push(`${source.recent.length} RECENT session(s)`);
      if (source.other.length > 0) reasons.push(`${source.other.length} OTHER item(s)`);
      if (source.recent.length > 0 || source.other.length > 0) status = "attention";
      if (source.moves.length > 0) {
        reasons.push(`${source.moves.length} session(s) still to move`);
        if (status !== "attention") status = "not-merged";
      }
      if (source.conflicts.length > 0) reasons.push(`${source.conflicts.length} CONFLICT`);
      if (source.memory.length > 0) reasons.push(`${source.memory.length} MEMORY file(s)`);
      if (reasons.length === 0) {
        status = "attention";
        reasons.push("empty folder left behind; remove it by hand");
      }
    }
    remaining.push({ folder: name, status, reasons });
  }
  const exitCode =
    plan.duplicates.length > 0 || remaining.some((folder) => folder.status !== "collisions")
      ? 3
      : remaining.length > 0
        ? 2
        : 0;
  const check: ClaudeFolderCheck = {
    projectsDir: input.projectsDir,
    duplicates: plan.duplicates,
    remaining,
    exitCode,
    plan,
  };
  return check;
});

const EXIT_MEANING: Record<0 | 2 | 3, string> = {
  0: "clean. Nothing is left to move or settle.",
  2: "collisions to settle. Only CONFLICT and MEMORY items remain; they stay in their source folders for you to settle by hand.",
  3: "needs attention. Something besides collisions is left: RECENT, OTHER or DUPLICATE items, an unmapped or too-long folder, or sessions not merged yet.",
};

const sessionLabel = (move: ClaudeFolderSessionMove): string =>
  move.entries
    .map((entry) => (entry.kind === "directory" ? `${entry.name}/` : entry.name))
    .join(" + ");

const label = (kind: string) => `    ${kind.padEnd(10)}`;

const duplicateLine = (duplicate: ClaudeFolderDuplicate) =>
  `DUPLICATE  ${duplicate.id}.jsonl is in: ${duplicate.folders.join(", ")}  (claude --resume fails for this id)`;

interface ClaudeFolderMergeFormatDetails {
  readonly mapFiles?: ReadonlyArray<string> | undefined;
  readonly applied?:
    | {
        readonly backupPath: string | undefined;
        readonly undoLogPath: string | undefined;
        readonly removedFolders: ReadonlyArray<string>;
        readonly check: ClaudeFolderCheck;
      }
    | undefined;
}

const formatClaudeFolderMergePlan = (
  plan: ClaudeFolderMergePlan,
  details: ClaudeFolderMergeFormatDetails = {},
): string => {
  const applied = details.applied !== undefined;
  const lines: Array<string> = [
    applied
      ? "Claude folder merge: APPLIED."
      : "Claude folder merge: DRY RUN, nothing was changed.",
    `Projects dir: ${plan.projectsDir}`,
  ];
  if (details.mapFiles !== undefined && details.mapFiles.length > 0) {
    lines.push(`Map files: ${details.mapFiles.join(", ")}`);
  }
  lines.push(
    `Skipping sessions written after ${plan.recentAfter} (--quiet-minutes ${plan.quietMinutes}).`,
  );

  for (const target of plan.targets) {
    lines.push(
      "",
      `Target ${target.target} (${target.targetExists ? "exists" : applied ? "new folder, created" : "new folder, will be created"})`,
    );
    for (const source of target.sources) {
      lines.push(`  From ${source.source}   rule ${source.rule.from} -> ${source.rule.to}`);
      for (const move of source.moves) {
        lines.push(`${label(applied ? "MOVED" : "MOVE")}${sessionLabel(move)}`);
      }
      for (const conflict of source.conflicts) {
        const why =
          conflict.reason === "target-has-session"
            ? "target already has this session"
            : "another source folder moves this id into the same target";
        lines.push(`${label("CONFLICT")}${sessionLabel(conflict)}  ${why}; left in source`);
      }
      for (const recent of source.recent) {
        lines.push(
          `${label("RECENT")}${sessionLabel(recent)}  written ${recent.minutesAgo} min ago; left in source`,
        );
      }
      for (const item of source.memory) {
        lines.push(
          `${label("MEMORY")}memory/${item.file}  ${item.targetHasOne ? "target has one too; merge by hand" : "target has none; move by hand"}`,
        );
      }
      for (const name of source.other) {
        lines.push(`${label("OTHER")}${name}  not a session; left in source`);
      }
    }
  }

  lines.push("");
  if (plan.unmapped.length > 0) {
    lines.push(`Unmapped container folders (no --map rule): ${plan.unmapped.join(", ")}`);
  }
  if (plan.longNames.length > 0) {
    lines.push(`Names too long to map safely (Claude may hash them): ${plan.longNames.join(", ")}`);
  }
  for (const duplicate of plan.duplicates) lines.push(duplicateLine(duplicate));

  const sources = sourcesOf(plan);
  const sum = (pick: (source: ClaudeFolderMergeSource) => number) =>
    sources.reduce((total, source) => total + pick(source), 0);
  const movingTargets = plan.targets.filter((target) =>
    target.sources.some((source) => source.moves.length > 0),
  );
  const sourceFoldersWithMoves = sources.filter((source) => source.moves.length > 0).length;
  const conflictCount = sum((source) => source.conflicts.length);
  const recentCount = sum((source) => source.recent.length);
  const memoryCount = sum((source) => source.memory.length);
  const otherCount = sum((source) => source.other.length);
  lines.push(
    `Summary: ${countSessions(plan)} sessions ${applied ? "moved" : "to move"} from ${sourceFoldersWithMoves} folders into ${movingTargets.length} targets (${movingTargets.filter((target) => !target.targetExists).length} new). ${conflictCount} CONFLICT, ${recentCount} RECENT, ${memoryCount} MEMORY, ${plan.duplicates.length} DUPLICATE.`,
  );

  const exitCode = details.applied?.check.exitCode ?? claudeFolderMergeExitCode(plan);
  if (details.applied !== undefined) {
    const { backupPath, undoLogPath, removedFolders, check } = details.applied;
    if (backupPath !== undefined) lines.push(`Backup: ${backupPath}`);
    if (undoLogPath !== undefined) lines.push(`Undo log: ${undoLogPath}`);
    if (removedFolders.length > 0) {
      lines.push(`Removed empty source folders: ${removedFolders.join(", ")}`);
    }
    lines.push(formatClaudeFolderCheck(check));
  }
  lines.push(`Exit ${exitCode}: ${EXIT_MEANING[exitCode]}`);

  const todo: Array<string> = [];
  const anyConflict = conflictCount > 0;
  if (anyConflict) {
    todo.push(
      "  CONFLICT   Both folders hold this session id. Compare them, keep one, move the other out of ~/.claude/projects, and rerun.",
    );
  }
  if (memoryCount > 0) {
    todo.push(
      "  MEMORY     Merge or move these memory files into the target's memory/ by hand, then delete the source copies.",
    );
  }
  if (recentCount > 0) {
    todo.push(
      "  RECENT     A Claude process wrote this session recently. Stop it, wait out the window, and rerun.",
    );
  }
  if (plan.duplicates.length > 0) {
    todo.push(
      "  DUPLICATE  Keep one copy of the id, move the other out of ~/.claude/projects, and rerun.",
    );
  }
  if (otherCount > 0) {
    todo.push("  OTHER      Look at these items, move them by hand, and rerun.");
  }
  if (plan.unmapped.length > 0) {
    todo.push("  UNMAPPED   Add a --map rule for these folders and rerun.");
  }
  if (plan.longNames.length > 0) {
    todo.push("  TOO LONG   Merge these folders by hand; the script will not guess their names.");
  }
  if (todo.length > 0) lines.push("What to do:", ...todo);

  if (details.applied?.undoLogPath !== undefined) {
    lines.push(
      `Next: rerun with --check to verify. To undo, run --undo ${details.applied.undoLogPath} and add --apply.`,
    );
  } else if (applied) {
    lines.push("Next: rerun with --check to verify.");
  } else {
    lines.push("Next: rerun with --apply --backup-dir <dir>.");
  }
  return lines.join("\n");
};

const formatClaudeFolderCheck = (check: ClaudeFolderCheck): string => {
  const lines = [`Check (read-only) of ${check.projectsDir}:`];
  for (const duplicate of check.duplicates) lines.push(`  ${duplicateLine(duplicate)}`);
  const names: Record<ClaudeFolderCheckStatus, string> = {
    collisions: "collisions to settle",
    "not-merged": "not merged yet",
    attention: "needs attention",
  };
  for (const folder of check.remaining) {
    lines.push(`  ${folder.folder}: ${names[folder.status]} (${folder.reasons.join(", ")})`);
  }
  if (check.duplicates.length === 0 && check.remaining.length === 0) {
    lines.push("  No duplicate ids and no container-named folders left.");
  }
  lines.push(`Check exit ${check.exitCode}: ${EXIT_MEANING[check.exitCode]}`);
  return lines.join("\n");
};

const stampFromClock = Effect.map(Clock.currentTimeMillis, (millis) =>
  isoFromMillis(millis).replace(/[:.]/g, "-"),
);

const validateBackupDir = Effect.fn("claudeFolderMerge.validateBackupDir")(function* (
  projectsDir: string,
  backupDir: string,
  sharedHome: string | undefined,
) {
  const path = yield* Path.Path;
  const resolvedBackup = yield* resolveThroughSymlinks(path.resolve(backupDir));
  const resolvedProjects = yield* resolveThroughSymlinks(path.resolve(projectsDir));
  if (isInside(path, resolvedProjects, resolvedBackup)) {
    return yield* new ClaudeFolderMergeBackupDirError({
      backupDir,
      reason:
        "it is inside the projects dir, where Claude would scan the backup as extra sessions.",
    });
  }
  yield* ensureOutsideSharedHome(backupDir, { role: "backup", sharedHome }).pipe(
    Effect.catchTags({
      ContainerMigrationSharedHomeError: (error) =>
        Effect.fail(new ClaudeFolderMergeBackupDirError({ backupDir, reason: error.message })),
    }),
  );
});

interface ClaudeFolderMergeApplyInput extends ClaudeFolderMergeInput {
  readonly backupDir: string;
}

export const applyClaudeFolderMerge = Effect.fn("applyClaudeFolderMerge")(function* (
  input: ClaudeFolderMergeApplyInput,
  options: { readonly sharedHome?: string | undefined } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const plan = yield* planClaudeFolderMerge(input);
  const projectsDir = path.resolve(input.projectsDir);
  const backupDir = path.resolve(input.backupDir);
  yield* validateBackupDir(projectsDir, backupDir, options.sharedHome);

  const moving = plan.targets.flatMap((target) =>
    target.sources
      .filter((source) => source.moves.length > 0)
      .map((source) => ({ target, source })),
  );
  if (moving.length === 0) {
    const check = yield* checkClaudeFolders(input);
    return {
      plan,
      backupPath: undefined,
      undoLogPath: undefined,
      removedFolders: new Array<string>(),
      check,
    };
  }

  const stamp = yield* stampFromClock;
  const appliedAt = isoFromMillis(yield* Clock.currentTimeMillis);
  const tarball = path.join(backupDir, `claude-folder-merge-${stamp}.tar.gz`);
  const undoLogPath = path.join(backupDir, `claude-folder-merge-${stamp}.undo.json`);
  yield* fs.makeDirectory(backupDir, { recursive: true });
  for (const file of [tarball, undoLogPath]) {
    if (yield* fs.exists(file))
      return yield* new ClaudeFolderMergeOutputExistsError({ path: file });
  }

  const backedUpFolders = [
    ...new Set([
      ...moving.map(({ source }) => source.source),
      ...moving.filter(({ target }) => target.targetExists).map(({ target }) => target.target),
    ]),
  ].sort();
  yield* runTar(["-czf", tarball, "-C", projectsDir, "--", ...backedUpFolders]);
  const listing = yield* tarListing(tarball);
  const required = [
    ...backedUpFolders,
    ...moving.flatMap(({ source }) =>
      source.moves.flatMap((move) => move.entries.map((entry) => `${source.source}/${entry.name}`)),
    ),
  ];
  const missing = required.filter((entry) => !listing.has(entry));
  if (missing.length > 0) {
    return yield* new ClaudeFolderMergeBackupError({ tarball, missing });
  }

  const log = {
    version: 1,
    projectsDir,
    appliedAt,
    backupPath: tarball,
    backedUpFolders: backedUpFolders.map((name) => path.join(projectsDir, name)),
    createdFolders: new Array<string>(),
    removedFolders: new Array<string>(),
    moves: new Array<ClaudeFolderMergeUndoLog["moves"][number]>(),
  } satisfies ClaudeFolderMergeUndoLog;
  yield* fs.writeFileString(undoLogPath, yield* encodeUndoLog(log), { flag: "wx" });
  const persist = Effect.gen(function* () {
    yield* writeFileStringAtomically({
      filePath: undoLogPath,
      contents: yield* encodeUndoLog(log),
    });
  });

  const entryExists = (entryPath: string) =>
    fs.lstat(entryPath).pipe(Effect.option, Effect.map(Option.isSome));
  const skipped = new Map<string, Array<ClaudeFolderSessionMove>>();
  const removedFolders: Array<string> = [];
  const performMoves = Effect.gen(function* () {
    for (const target of plan.targets) {
      const targetSources = target.sources.filter((source) => source.moves.length > 0);
      if (targetSources.length === 0) continue;
      const targetPath = path.join(projectsDir, target.target);
      if (!target.targetExists) {
        log.createdFolders.push(targetPath);
        yield* persist;
        yield* fs.makeDirectory(targetPath);
      }
      for (const source of targetSources) {
        const sourcePath = path.join(projectsDir, source.source);
        for (const move of source.moves) {
          let ready = true;
          for (const entry of move.entries) {
            if (
              !(yield* entryExists(path.join(sourcePath, entry.name))) ||
              (yield* entryExists(path.join(targetPath, entry.name)))
            ) {
              ready = false;
              break;
            }
          }
          if (!ready) {
            skipped.set(source.source, [...(skipped.get(source.source) ?? []), move]);
            continue;
          }
          for (const entry of move.entries) {
            const from = path.join(sourcePath, entry.name);
            const to = path.join(targetPath, entry.name);
            yield* fs
              .rename(from, to)
              .pipe(
                Effect.mapError((cause) => new ClaudeFolderMergeMoveError({ from, to, cause })),
              );
            log.moves.push({ from, to, kind: entry.kind });
            yield* persist;
          }
        }
      }
    }
    for (const { source } of moving) {
      const sourcePath = path.join(projectsDir, source.source);
      if ((yield* fs.readDirectory(sourcePath)).length === 0) {
        yield* fs.remove(sourcePath);
        log.removedFolders.push(sourcePath);
        removedFolders.push(source.source);
        yield* persist;
      }
    }
  }).pipe(
    Effect.tapError(() =>
      Console.error(
        `Stopped part way. ${log.moves.length} entries were moved; the undo log is ${undoLogPath} and the backup is ${tarball}.`,
      ),
    ),
  );
  yield* performMoves;

  const settledPlan: ClaudeFolderMergePlan = {
    ...plan,
    targets: plan.targets.map((target) => ({
      ...target,
      sources: target.sources.map((source) => {
        const left = skipped.get(source.source) ?? [];
        return {
          ...source,
          moves: source.moves.filter((move) => !left.includes(move)),
          conflicts: [
            ...source.conflicts,
            ...left.map((move) => ({ ...move, reason: "target-has-session" as const })),
          ],
        };
      }),
    })),
  };
  const check = yield* checkClaudeFolders(input);
  return { plan: settledPlan, backupPath: tarball, undoLogPath, removedFolders, check };
});

const setAsideDirFor = (projectsDir: string, stamp: string, path: Path.Path) =>
  path.join(path.dirname(projectsDir), `claude-folder-merge-restore-${stamp}`);

export const planClaudeFolderMergeUndo = Effect.fn("planClaudeFolderMergeUndo")(function* (
  undoLogPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const log = yield* fs.readFileString(undoLogPath).pipe(Effect.flatMap(decodeUndoLog));
  const missingBackup = new ClaudeFolderMergeUndoBackupMissingError({
    backupPath: log.backupPath,
    moves: log.moves.map(({ from, to }) => ({ from, to })),
  });
  if (!(yield* fs.exists(log.backupPath))) return yield* missingBackup;
  const listing = yield* tarListing(log.backupPath).pipe(Effect.mapError(() => missingBackup));
  if (log.backedUpFolders.some((folder) => !listing.has(path.basename(folder)))) {
    return yield* missingBackup;
  }

  const stamp = yield* stampFromClock;
  const setAsideDir = setAsideDirFor(log.projectsDir, stamp, path);
  if (yield* fs.exists(setAsideDir)) {
    return yield* new ClaudeFolderMergeOutputExistsError({ path: setAsideDir });
  }
  const affected = [...new Set([...log.backedUpFolders, ...log.createdFolders])];
  const foldersToSetAside: Array<string> = [];
  for (const folder of affected) {
    if (yield* fs.exists(folder)) foldersToSetAside.push(folder);
  }
  const plan: ClaudeFolderMergeUndoPlan = {
    log,
    setAsideDir,
    foldersToSetAside,
    foldersToRestore: log.backedUpFolders,
  };
  return plan;
});

export const applyClaudeFolderMergeUndo = Effect.fn("applyClaudeFolderMergeUndo")(function* (
  undoLogPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { log, setAsideDir, foldersToSetAside } = yield* planClaudeFolderMergeUndo(undoLogPath);
  const appliedAt = Date.parse(log.appliedAt);

  yield* fs.makeDirectory(setAsideDir);
  for (const folder of foldersToSetAside) {
    yield* fs.rename(folder, path.join(setAsideDir, path.basename(folder)));
  }
  yield* runTar(["-xzf", log.backupPath, "-C", log.projectsDir]);

  const movedIn = new Set(log.moves.map((move) => move.to));
  const movedBack: Array<string> = [];
  const leftSetAside: Array<{ path: string; changedSinceApply: boolean }> = [];
  for (const folder of foldersToSetAside) {
    const asideFolder = path.join(setAsideDir, path.basename(folder));
    for (const child of yield* fs.readDirectoryEntries(asideFolder)) {
      const asidePath = path.join(asideFolder, child.name);
      const restoredPath = path.join(folder, child.name);
      const restoredNames = (yield* fs.exists(folder)) ? yield* fs.readDirectory(folder) : [];
      if (!movedIn.has(restoredPath) && !restoredNames.includes(child.name)) {
        if (!(yield* fs.exists(folder))) yield* fs.makeDirectory(folder);
        yield* fs.rename(asidePath, restoredPath);
        movedBack.push(restoredPath);
        continue;
      }
      const newest = yield* newestMtime(
        asidePath,
        child.type === "Directory" ? "directory" : "file",
      );
      leftSetAside.push({
        path: asidePath,
        changedSinceApply: newest !== undefined && newest > appliedAt,
      });
    }
  }
  const folders = yield* listTopLevelFolders(log.projectsDir);
  const result: ClaudeFolderMergeUndoResult = {
    setAsideDir,
    movedBack,
    leftSetAside,
    duplicates: findDuplicates(folders),
  };
  return result;
});

const formatClaudeFolderMergeUndoPlan = (plan: ClaudeFolderMergeUndoPlan): string =>
  [
    "Claude folder merge undo: DRY RUN, nothing was changed.",
    `Backup: ${plan.log.backupPath} (verified)`,
    `Folders to set aside in ${plan.setAsideDir}:`,
    ...plan.foldersToSetAside.map((folder) => `  ${folder}`),
    "Folders to restore from the backup:",
    ...plan.foldersToRestore.map((folder) => `  ${folder}`),
    "Exit 0: restoring would succeed.",
    "Next: rerun with --apply to restore.",
  ].join("\n");

const formatClaudeFolderMergeUndoResult = (result: ClaudeFolderMergeUndoResult): string => {
  const lines = ["Claude folder merge undo: RESTORED.", `Set-aside folder: ${result.setAsideDir}`];
  for (const moved of result.movedBack) {
    lines.push(`  MOVED BACK  ${moved}  created after the merge`);
  }
  for (const left of result.leftSetAside) {
    lines.push(
      `  SET ASIDE   ${left.path}${left.changedSinceApply ? "  changed since apply" : ""}`,
    );
  }
  for (const duplicate of result.duplicates) lines.push(duplicateLine(duplicate));
  lines.push(
    "Exit 0: restored. Entries marked 'changed since apply' hold newer writes; copy anything you need out of the set-aside folder.",
  );
  return lines.join("\n");
};

type ClaudeFolderMergeMode =
  | { readonly kind: "dry-run"; readonly maps: ReadonlyArray<string> }
  | { readonly kind: "apply"; readonly maps: ReadonlyArray<string>; readonly backupDir: string }
  | { readonly kind: "check"; readonly maps: ReadonlyArray<string> }
  | { readonly kind: "undo-preview"; readonly undoLog: string }
  | { readonly kind: "undo-apply"; readonly undoLog: string };

export const resolveClaudeFolderMergeMode = (flags: {
  readonly map: ReadonlyArray<string>;
  readonly apply: boolean;
  readonly backupDir: string | undefined;
  readonly check: boolean;
  readonly undo: string | undefined;
  readonly quietMinutes: number;
}): Effect.Effect<ClaudeFolderMergeMode, ClaudeFolderMergeUsageError> => {
  const fail = (reason: string) => Effect.fail(new ClaudeFolderMergeUsageError({ reason }));
  if (flags.quietMinutes < 0) return fail("--quiet-minutes cannot be negative.");
  if (flags.check && (flags.apply || flags.undo !== undefined)) {
    return fail("--check cannot be combined with --apply or --undo.");
  }
  if (flags.undo !== undefined) {
    if (flags.map.length > 0) return fail("--map cannot be used with --undo.");
    return Effect.succeed(
      flags.apply
        ? { kind: "undo-apply", undoLog: flags.undo }
        : { kind: "undo-preview", undoLog: flags.undo },
    );
  }
  if (flags.map.length === 0) return fail("Pass --map <file> at least once.");
  if (flags.check) return Effect.succeed({ kind: "check", maps: flags.map });
  if (flags.apply) {
    if (flags.backupDir === undefined) return fail("--apply needs --backup-dir <dir>.");
    return Effect.succeed({ kind: "apply", maps: flags.map, backupDir: flags.backupDir });
  }
  return Effect.succeed({ kind: "dry-run", maps: flags.map });
};

const COMMAND_DESCRIPTION = `Merge the Claude Code session folders that containers wrote (named after container paths, such as -workspaces-fsm) into the Mac-named folders under ~/.claude/projects, one target folder at a time.

Modes (dry run is the default):
  dry run   --map <file> [--map <file> ...]                    Print the plan. Changes nothing.
  apply     --map ... --apply --backup-dir <dir>               Back up, verify the backup, move, remove emptied source folders, then check.
  check     --map ... --check                                  Read-only. Also runs at the end of apply.
  undo      --undo <undo-log> [--apply]                        Preview, or with --apply restore from the tarball.

Run it AFTER 'git worktree repair', with NO Claude session running for these projects. The script cannot detect either.
It moves (renames) sessions, never copies, never overwrites, never moves memory/ files and never rewrites transcripts.

Exit codes:
  0  Clean. Nothing left to move, no collisions, no duplicate ids, no container-named folders left. Dry run: an apply would end clean. Undo: restored.
  1  Error. The script stopped. The message says what was changed so far and where the undo log is, if one was written.
  2  Collisions to settle. Only CONFLICT and MEMORY items are left, still in their source folders, for you to settle by hand.
  3  Needs attention. Something besides collisions is left: RECENT, OTHER or DUPLICATE items, an unmapped folder, a name too long to map, or (check only) sessions not merged yet.
  When both 2 and 3 apply, the code is 3.

What the labels mean:
  CONFLICT   The target already has this session id. Compare both, keep one, move the other out of ~/.claude/projects, and rerun.
  MEMORY     A file under a source memory/ folder. The script never moves these; merge or move them by hand.
  RECENT     A session written within --quiet-minutes. A Claude process may still be writing it. Stop it, wait, and rerun.
  DUPLICATE  The same <id>.jsonl is in more than one folder, and claude --resume fails for that id. Keep one copy and move the others out of ~/.claude/projects.`;

const claudeFolderMergeCommand = Command.make(
  "merge-claude-project-folders",
  {
    map: Flag.String("map").pipe(
      Flag.atLeast(0),
      Flag.withDescription(
        'A path-map JSON file ({ "rules": [ { "from", "to" } ] }). Repeat it once per file. Required except with --undo.',
      ),
    ),
    projectsDir: Flag.String("projects-dir").pipe(
      Flag.optional,
      Flag.withDescription("Claude's projects folder. Defaults to ~/.claude/projects."),
    ),
    quietMinutes: Flag.Int("quiet-minutes").pipe(
      Flag.withDefault(30),
      Flag.withDescription(
        "Leave a session alone if anything in it was written within this many minutes, in case a container is still writing. Must not be negative.",
      ),
    ),
    apply: Flag.Boolean("apply").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Do the work. Without it, the script only prints what it would do."),
    ),
    backupDir: Flag.String("backup-dir").pipe(
      Flag.optional,
      Flag.withDescription(
        "With --apply: where the backup tarball and undo log go. It must be outside the projects dir and outside ~/.t3.",
      ),
    ),
    check: Flag.Boolean("check").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Read-only check for duplicate ids and container-named folders left behind.",
      ),
    ),
    undo: Flag.String("undo").pipe(
      Flag.optional,
      Flag.withDescription(
        "Restore from an undo log written by --apply. Previews unless --apply is also given.",
      ),
    ),
  },
  (flags) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = yield* HostProcess.HomeDirectory;
      const mode = yield* resolveClaudeFolderMergeMode({
        map: flags.map,
        apply: flags.apply,
        backupDir: Option.getOrUndefined(flags.backupDir),
        check: flags.check,
        undo: Option.getOrUndefined(flags.undo),
        quietMinutes: flags.quietMinutes,
      });
      const projectsDir =
        Option.getOrUndefined(flags.projectsDir) ?? path.join(home, ".claude", "projects");

      let exitCode: number;
      if (mode.kind === "undo-preview") {
        yield* Console.log(
          formatClaudeFolderMergeUndoPlan(yield* planClaudeFolderMergeUndo(mode.undoLog)),
        );
        exitCode = 0;
      } else if (mode.kind === "undo-apply") {
        yield* Console.log(
          formatClaudeFolderMergeUndoResult(yield* applyClaudeFolderMergeUndo(mode.undoLog)),
        );
        exitCode = 0;
      } else {
        const rules = yield* loadClaudeFolderMergeRules(mode.maps);
        const input = { projectsDir, rules, quietMinutes: flags.quietMinutes };
        if (mode.kind === "check") {
          const check = yield* checkClaudeFolders(input);
          yield* Console.log(formatClaudeFolderCheck(check));
          exitCode = check.exitCode;
        } else if (mode.kind === "apply") {
          const result = yield* applyClaudeFolderMerge({ ...input, backupDir: mode.backupDir });
          yield* Console.log(
            formatClaudeFolderMergePlan(result.plan, {
              mapFiles: mode.maps,
              applied: result,
            }),
          );
          exitCode = result.check.exitCode;
        } else {
          const plan = yield* planClaudeFolderMerge(input);
          yield* Console.log(formatClaudeFolderMergePlan(plan, { mapFiles: mode.maps }));
          exitCode = claudeFolderMergeExitCode(plan);
        }
      }
      // exitCode, not a failed exit: runMain calls process.exit() on failure, and piped stdout is
      // asynchronous on macOS, so it would cut off the printed plan.
      yield* Effect.sync(() => {
        process.exitCode = exitCode;
      });
    }),
).pipe(Command.withDescription(COMMAND_DESCRIPTION));

if (import.meta.main) {
  Command.run(claudeFolderMergeCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
