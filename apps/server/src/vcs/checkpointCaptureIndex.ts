import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type * as VcsDriver from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";

/**
 * Each checkpoint scope keeps the scratch index of its last capture, so the next capture's
 * `git add` trusts the stat data of files it already hashed instead of rehashing every untracked
 * or modified file. The index lives in the common Git directory, never in the worktree.
 */
const DIRECTORY = "t3-checkpoint-indexes";
export const PRIVATE_OBJECTS_PREFIX = "tmp_objdir-t3-checkpoint-";
const TEMP_INDEX_PREFIX = "t3-checkpoint-index-";
// A capture renames a kept index into place and sets its mtime to the index's own time, so only
// the name can say when the capture started.
export const tempIndexName = (nowMs: number, id: string) => `${TEMP_INDEX_PREFIX}t${nowMs}-${id}`;
const tempIndexStartedAt = (name: string) => {
  const match = /^t(\d+)-/.exec(name.slice(TEMP_INDEX_PREFIX.length));
  return match === null ? undefined : Number(match[1]);
};
// Earlier releases named temp indexes `t3-checkpoint-index-<uuid>[.lock|.keep]` without a start time.
const LEGACY_TEMP_INDEX_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\.(?:lock|keep))?$/i;
// A capture can queue behind Git process permits before its own timeout starts, so this stays far
// above any realistic wait rather than near the staging timeout.
const STALE_SCRATCH_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const EMPTY_TREE_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const EMPTY_TREE_SHA256 = "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321";
// Archived threads stop capturing; their indexes age out instead of waiting for a delete.
const IDLE_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_INDEXES = 32;
const LIST_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
// Without HEAD the diff lists every captured file (about 100 bytes plus its path), which passes
// LIST_MAX_OUTPUT_BYTES near 100k files. Rehashing them instead is what times captures out.
const UNBORN_LIST_MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

const operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION;

const Meta = Schema.Struct({
  scope: Schema.String,
  cwd: Schema.String,
  tree: Schema.String,
  fingerprint: Schema.String,
});
const MetaJson = Schema.fromJsonString(Meta);
const decodeMeta = Schema.decodeEffect(MetaJson);
const encodeMeta = Schema.encodeEffect(MetaJson);

/** The capture index no longer matches what a rebuilt index would stage; capture again without it. */
export class StaleCaptureIndex extends Schema.TaggedError<StaleCaptureIndex>()(
  "StaleCaptureIndex",
  {},
) {}

/** Refs of one scope differ only in their last segment, the ordinal. */
const scopeOf = (checkpointRef: string) =>
  checkpointRef.slice(0, checkpointRef.lastIndexOf("/") + 1);

const hex = (value: string) => (Hash.string(value) >>> 0).toString(16).padStart(8, "0");

/** Names every capture index of a scope, whatever folder it captured. */
export const scopeDirectoryPrefix = (scopeRefPrefix: string) => `${hex(scopeRefPrefix)}-`;

export const storeRoot = (path: Path.Path, gitCommonDir: string) =>
  path.join(gitCommonDir, DIRECTORY);

/** Removes the capture indexes of scopes whose refs were deleted. */
export const removeForScopes = Effect.fn("GitVcsDriver.checkpoints.removeCaptureIndexes")(
  function* (
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    gitCommonDir: string,
    scopeRefPrefixes: Iterable<string>,
  ) {
    const root = storeRoot(path, gitCommonDir);
    const prefixes = [...scopeRefPrefixes].map(scopeDirectoryPrefix);
    const entries = yield* fileSystem.readDirectory(root);
    yield* Effect.forEach(
      entries.filter((entry) => prefixes.some((prefix) => entry.startsWith(prefix))),
      (entry) => fileSystem.remove(path.join(root, entry), { recursive: true, force: true }),
      { discard: true },
    );
  },
  (effect) => Effect.ignore(effect),
);

/**
 * Removes checkpoint scratch left behind by a crash, hard kill, or locked handle. Captures finish or
 * time out long before `maxAgeMs`, so anything older belongs to none that is still running.
 */
export const removeStaleScratch = Effect.fn("GitVcsDriver.checkpoints.removeStaleScratch")(
  function* (
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    gitCommonDir: string,
    nowMs: number,
    maxAgeMs = STALE_SCRATCH_MAX_AGE_MS,
  ) {
    const cutoff = nowMs - maxAgeMs;
    const isStaleMtime = (mtime: Option.Option<Date>) =>
      Option.isSome(mtime) && mtime.value.getTime() <= cutoff;
    let removed = 0;

    const rootEntries = yield* fileSystem
      .readDirectory(gitCommonDir)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    // Process `.lock` files first so a stale lock removed here does not block removing its index.
    const orderedRootEntries = rootEntries.toSorted(
      (left, right) => Number(right.endsWith(".lock")) - Number(left.endsWith(".lock")),
    );
    const liveEntries = new Set(rootEntries);
    for (const entry of orderedRootEntries) {
      if (!entry.startsWith(TEMP_INDEX_PREFIX)) continue;
      const startedAt = tempIndexStartedAt(entry);
      const target = path.join(gitCommonDir, entry);
      if (startedAt !== undefined) {
        if (startedAt > cutoff) continue;
        const stat = yield* fileSystem.lstat(target).pipe(Effect.orElseSucceed(() => null));
        if (stat === null || stat.type !== "File") continue;
      } else {
        if (!LEGACY_TEMP_INDEX_PATTERN.test(entry.slice(TEMP_INDEX_PREFIX.length))) continue;
        const stat = yield* fileSystem.lstat(target).pipe(Effect.orElseSucceed(() => null));
        if (stat === null || stat.type !== "File" || !isStaleMtime(stat.mtime)) continue;
        // Git creates `.lock` files fresh without backdating mtime; non-lock legacy indexes may
        // carry a backdated mtime from `.git/index`, so also require creation age and no live lock.
        if (!entry.endsWith(".lock")) {
          const baseIndex = entry.endsWith(".keep") ? entry.slice(0, -".keep".length) : entry;
          if (liveEntries.has(`${baseIndex}.lock`)) continue;
          if (
            Option.isSome(stat.birthtime) &&
            stat.birthtime.value.getTime() > 0 &&
            stat.birthtime.value.getTime() > cutoff
          ) {
            continue;
          }
        }
      }
      const deleted = yield* fileSystem.remove(target, { force: true }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (deleted) {
        liveEntries.delete(entry);
        removed++;
      }
    }

    const objectsDir = path.join(gitCommonDir, "objects");
    const objectsStat = yield* fileSystem.lstat(objectsDir).pipe(Effect.orElseSucceed(() => null));
    if (objectsStat === null || objectsStat.type !== "Directory") return removed;
    const objectEntries = yield* fileSystem
      .readDirectory(objectsDir)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    for (const entry of objectEntries) {
      if (!entry.startsWith(PRIVATE_OBJECTS_PREFIX)) continue;
      const target = path.join(objectsDir, entry);
      const stat = yield* fileSystem.lstat(target).pipe(Effect.orElseSucceed(() => null));
      if (stat === null || stat.type !== "Directory" || !isStaleMtime(stat.mtime)) continue;
      const children = yield* fileSystem
        .readDirectory(target)
        .pipe(Effect.orElseSucceed(() => null));
      if (children === null) continue;
      let activeChild = false;
      for (const child of children) {
        const childStat = yield* fileSystem
          .lstat(path.join(target, child))
          .pipe(Effect.orElseSucceed(() => null));
        if (childStat === null || !isStaleMtime(childStat.mtime)) {
          activeChild = true;
          break;
        }
      }
      if (activeChild) continue;
      const deleted = yield* fileSystem.remove(target, { recursive: true, force: true }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (deleted) removed++;
    }
    return removed;
  },
);

/**
 * The value Git uses for `key` in `git config --null --get-regexp` output: the last one, as local
 * config follows global and system. Null marks a key written without a value.
 */
export const lastConfigValue = (stdout: string, key: string) => {
  let value: string | null | undefined;
  for (const record of stdout.split("\0")) {
    const newline = record.indexOf("\n");
    if ((newline === -1 ? record : record.slice(0, newline)) === key)
      value = newline === -1 ? null : record.slice(newline + 1);
  }
  return value;
};

/**
 * Git's boolean rules: a valueless key is true, an empty value false, and an integer true unless
 * zero. Integers parse as strtoimax base 0 does (leading space, 0x hex, 0 octal), then a k/m/g unit.
 */
export const gitBool = (value: string | null) => {
  if (value === null) return true;
  if (/^(?:true|yes|on)$/i.test(value)) return true;
  const integer = /^\s*[+-]?(?:0x([\da-f]+)|([1-9]\d*|0[0-7]*))[kmg]?$/i.exec(value);
  return integer !== null && /[1-9a-f]/i.test(integer[1] ?? integer[2]!);
};

const statSignature = (fileSystem: FileSystem.FileSystem, file: string) =>
  fileSystem.stat(file).pipe(
    Effect.map(
      (info) =>
        `${Option.match(info.mtime, { onNone: () => "", onSome: (at) => at.getTime() })}:${info.size}:${Option.getOrElse(info.ino, () => "")}`,
    ),
    Effect.orElseSucceed(() => "-"),
  );

export const make = (
  execute: VcsDriver.VcsDriver["Service"]["execute"],
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
) => {
  const locate = (input: {
    readonly gitCommonDir: string;
    readonly checkpointRef: string;
    readonly cwd: string;
  }) => {
    const scope = scopeOf(input.checkpointRef);
    const directory = path.join(
      storeRoot(path, input.gitCommonDir),
      `${scopeDirectoryPrefix(scope)}${hex(input.cwd)}`,
    );
    return { scope, cwd: input.cwd, directory };
  };
  type Location = ReturnType<typeof locate>;

  /**
   * What decides the blob `git add` records for a file whose stat is unchanged, outside the files
   * a capture stages: conversion config and attribute files above the folder or outside the tree.
   */
  const fingerprint = Effect.fn("GitVcsDriver.checkpoints.captureIndexFingerprint")(
    function* (input: {
      readonly cwd: string;
      readonly config: string;
      readonly gitCommonDir: string;
      readonly topLevel: string;
      readonly prefix: string;
      readonly hostEnv: NodeJS.ProcessEnv;
    }) {
      const { HOME: home, XDG_CONFIG_HOME: xdgConfigHome } = input.hostEnv;
      // Git expands ~, ~user and %(prefix) itself, so only a configured value costs a command.
      const globalAttributes =
        lastConfigValue(input.config, "core.attributesfile") === undefined
          ? xdgConfigHome
            ? path.join(xdgConfigHome, "git", "attributes")
            : home
              ? path.join(home, ".config", "git", "attributes")
              : ""
          : (yield* execute({
              operation,
              cwd: input.cwd,
              args: ["config", "--type=path", "--get", "core.attributesFile"],
              allowNonZeroExit: true,
            })).stdout.replace(/\n$/, "");
      // Files inside the folder are staged, so a change to a tracked or untracked .gitattributes
      // there shows in the tree; an ignored one above it, the root included, does not.
      const parents = [""];
      for (
        let end = input.prefix.indexOf("/");
        end !== -1;
        end = input.prefix.indexOf("/", end + 1)
      ) {
        if (end + 1 < input.prefix.length) parents.push(input.prefix.slice(0, end + 1));
      }
      const signatures = yield* Effect.forEach(
        [
          path.join(input.gitCommonDir, "info", "attributes"),
          // Git reads relative paths after moving to the working-tree root.
          globalAttributes === "" ? "" : path.resolve(input.topLevel, globalAttributes),
          ...parents.map((parent) => path.join(input.topLevel, parent, ".gitattributes")),
        ],
        (file) => (file === "" ? Effect.succeed("-") : statSignature(fileSystem, file)),
      );
      return `${input.config}\0${signatures.join("\0")}`;
    },
  );

  /** Whether a capture stages a path, given from the working-tree root. Undefined to rebuild. */
  const stagedPaths = (input: {
    readonly prefix: string;
    readonly excludePaths: ReadonlyArray<string>;
  }) => {
    const excluded = input.excludePaths.map(
      (entry) => `${input.prefix}${entry.replace(/^\.\//, "").replace(/\/+$/, "")}`,
    );
    if (excluded.some((entry) => entry === input.prefix || /(?:^|\/)\.\.(?:\/|$)/.test(entry))) {
      return undefined;
    }
    return (entryPath: string) =>
      entryPath.startsWith(input.prefix) &&
      !excluded.some((entry) => entryPath === entry || entryPath.startsWith(`${entry}/`));
  };

  /**
   * Of captured paths HEAD lacks, the ones `git add -A` would leave out of a rebuilt index, where
   * they are untracked: it skips them once ignored, and stages a directory that became a
   * repository as one gitlink. Undefined when Git cannot say.
   */
  const noLongerStaged = Effect.fnUntraced(function* (
    topLevel: string,
    paths: ReadonlyArray<string>,
  ) {
    // ./ avoids leading : pathspec magic; check-ignore rejects --literal-pathspecs.
    const stdin = paths.map((entryPath) => `./${entryPath}\0`).join("");
    const ignored = yield* execute({
      operation,
      cwd: topLevel,
      args: ["check-ignore", "--no-index", "-z", "--stdin"],
      stdin,
      allowNonZeroExit: true,
      maxOutputBytes: Buffer.byteLength(stdin),
      outputMode: "error",
    });
    if (ignored.exitCode > 1) return undefined;
    const ignoredPaths = new Set(
      ignored.stdout.split("\0").map((entryPath) => entryPath.replace(/^\.\//, "")),
    );
    const directories = new Set<string>();
    for (const entryPath of paths) {
      for (
        let end = entryPath.lastIndexOf("/");
        end > 0 && !directories.has(entryPath.slice(0, end));
        end = entryPath.lastIndexOf("/", end - 1)
      ) {
        directories.add(entryPath.slice(0, end));
      }
    }
    const repositories = new Set<string>();
    yield* Effect.forEach(
      directories,
      (directory) =>
        fileSystem.exists(path.join(topLevel, directory, ".git")).pipe(
          Effect.map((exists) => {
            if (exists) repositories.add(directory);
          }),
        ),
      { concurrency: 64, discard: true },
    );
    const insideRepository = (entryPath: string) => {
      for (
        let end = entryPath.lastIndexOf("/");
        end > 0;
        end = entryPath.lastIndexOf("/", end - 1)
      ) {
        if (repositories.has(entryPath.slice(0, end))) return true;
      }
      return false;
    };
    return new Set(
      paths.filter((entryPath) => ignoredPaths.has(entryPath) || insideRepository(entryPath)),
    );
  });

  /**
   * Moves the scope's index to `indexFile` and makes it hold exactly what a rebuilt index would
   * before `git add`: HEAD outside the staged pathspec, and inside it every previously captured
   * path that `git add -A` would still stage, except a nested checkout HEAD does not track.
   * Returns the tree it held, or undefined to rebuild.
   */
  const claim = Effect.fn("GitVcsDriver.checkpoints.claimCaptureIndex")(
    function* (input: {
      readonly location: Location;
      readonly fingerprint: string;
      readonly topLevel: string;
      readonly prefix: string;
      readonly excludePaths: ReadonlyArray<string>;
      readonly head: string | undefined;
      readonly indexFile: string;
      readonly env: NodeJS.ProcessEnv;
      readonly indexConfig: ReadonlyArray<string>;
    }) {
      const metaFile = path.join(input.location.directory, "meta.json");
      const raw = yield* fileSystem.readFileString(metaFile);
      // Claimed before use: a capture that fails from here on leaves nothing to trust.
      yield* fileSystem.remove(metaFile);
      const meta = yield* decodeMeta(raw);
      // A rename keeps the index's timestamp, which Git's racy-entry check depends on.
      yield* fileSystem.rename(
        path.join(input.location.directory, `index.${meta.tree}`),
        input.indexFile,
      );
      if (
        meta.scope !== input.location.scope ||
        meta.cwd !== input.location.cwd ||
        meta.fingerprint !== input.fingerprint
      ) {
        return undefined;
      }
      const staged = stagedPaths(input);
      if (staged === undefined) return undefined;
      const targetTree =
        input.head ??
        (meta.tree.length === 64
          ? EMPTY_TREE_SHA256
          : meta.tree.length === 40
            ? EMPTY_TREE_SHA1
            : undefined);
      if (targetTree === undefined) return undefined;

      const diff = yield* execute({
        operation,
        cwd: input.topLevel,
        args: [
          "diff-tree",
          "-r",
          "-z",
          "--raw",
          "--no-abbrev",
          "--no-renames",
          meta.tree,
          targetTree,
        ],
        maxOutputBytes:
          input.head === undefined ? UNBORN_LIST_MAX_OUTPUT_BYTES : LIST_MAX_OUTPUT_BYTES,
        outputMode: "error",
      });
      // Records are ":<old mode> <new mode> <old oid> <new oid> <status> NUL <path> NUL".
      const fields = diff.stdout.split("\0");
      const updates: string[] = [];
      const candidates: Array<{ path: string; oid: string }> = [];
      const kept = new Set<string>();
      for (let field = 0; field + 1 < fields.length; field += 2) {
        const [oldMode = "", newMode = "", oldOid = "", newOid = ""] =
          fields[field]!.slice(1).split(" ");
        const entryPath = fields[field + 1]!;
        // U+FFFD marks a name that is not UTF-8 and so cannot be fed back to Git from here.
        if (entryPath.includes("�")) return undefined;
        if (
          !staged(entryPath) ||
          oldMode === "000000" ||
          // A kept gitlink HEAD lacks makes add -A run git status inside that nested checkout.
          (oldMode === "160000" && newMode === "000000")
        ) {
          // HEAD's entry, as a rebuilt index holds it; add -A then decides as it would there.
          updates.push(
            newMode === "000000"
              ? `0 ${oldOid}\t${entryPath}`
              : `${newMode} ${newOid}\t${entryPath}`,
          );
        } else if (newMode === "000000") {
          candidates.push({ path: entryPath, oid: oldOid });
        } else if (oldMode !== "160000") {
          kept.add(oldOid);
        }
      }

      if (candidates.length > 0) {
        const dropped = yield* noLongerStaged(
          input.topLevel,
          candidates.map((entry) => entry.path),
        );
        if (dropped === undefined) return undefined;
        for (const entry of candidates) {
          if (dropped.has(entry.path)) {
            updates.push(`0 ${entry.oid}\t${entry.path}`);
          } else {
            kept.add(entry.oid);
          }
        }
      }

      if (kept.size > 0) {
        // Only refs keep objects from gc; a blob whose checkpoint was deleted may be gone.
        const objects = yield* execute({
          operation,
          cwd: input.topLevel,
          args: ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
          stdin: `${[...kept].join("\n")}\n`,
          maxOutputBytes: kept.size * 128,
          outputMode: "error",
        });
        const present = new Set(objects.stdout.split("\n"));
        for (const oid of kept) if (!present.has(`${oid} blob`)) return undefined;
      }

      if (updates.length > 0) {
        // Restore the timestamp Git's racy check reads; update-index advances it.
        const { mtime } = yield* fileSystem.stat(input.indexFile);
        const indexTime = Option.isSome(mtime) ? Math.floor(mtime.value.getTime() / 1000) : 0;
        if (indexTime <= 0) return undefined;
        yield* execute({
          operation,
          cwd: input.topLevel,
          args: [...input.indexConfig, "update-index", "-z", "--index-info"],
          stdin: `${updates.join("\0")}\0`,
          env: input.env,
        });
        yield* fileSystem.utimes(input.indexFile, indexTime, indexTime);
      }
      return meta.tree;
    },
    (effect, input) =>
      effect.pipe(
        Effect.tap((tree) =>
          tree === undefined
            ? fileSystem.remove(input.indexFile, { force: true }).pipe(Effect.ignore)
            : Effect.void,
        ),
        Effect.catch(() =>
          fileSystem
            .remove(input.indexFile, { force: true })
            .pipe(Effect.ignore, Effect.as(undefined)),
        ),
      ),
  );

  /**
   * Whether a capture now would write `tree` again: the scope's index is the one that wrote it,
   * and the `git add -A` of a capture would change nothing a rebuilt index would not also hold.
   * It only reads, so the index stays as it is for the next capture. False when Git cannot say.
   */
  const unchanged = Effect.fn("GitVcsDriver.checkpoints.captureIndexUnchanged")(
    function* <E>(input: {
      readonly location: Location;
      /** Read only once the index is known to be the tree's. */
      readonly fingerprint: Effect.Effect<string, E>;
      readonly topLevel: string;
      readonly prefix: string;
      readonly excludePaths: ReadonlyArray<string>;
      /** The commit the index was captured on. */
      readonly head: string;
      readonly tree: string;
      readonly indexConfig: ReadonlyArray<string>;
    }) {
      const { directory } = input.location;
      const meta = yield* decodeMeta(
        yield* fileSystem.readFileString(path.join(directory, "meta.json")),
      );
      if (
        meta.tree !== input.tree ||
        meta.scope !== input.location.scope ||
        meta.cwd !== input.location.cwd ||
        meta.fingerprint !== (yield* input.fingerprint)
      ) {
        return false;
      }
      const staged = stagedPaths(input);
      if (staged === undefined) return false;
      // The first column compares the index with HEAD, the second the files with the index.
      const status = yield* execute({
        operation,
        cwd: input.location.cwd,
        args: [
          ...input.indexConfig,
          "status",
          "--porcelain=v2",
          "--branch",
          "-z",
          "--no-renames",
          "--untracked-files=all",
          // A gitlink records the commit a nested checkout is on, not the files in it.
          "--ignore-submodules=dirty",
          "--",
          ".",
        ],
        // A status that refreshes the index would rewrite the timestamp its racy check reads.
        env: {
          GIT_INDEX_FILE: path.join(directory, `index.${meta.tree}`),
          GIT_OPTIONAL_LOCKS: "0",
        },
        maxOutputBytes: LIST_MAX_OUTPUT_BYTES,
        outputMode: "truncate",
      });
      if (status.stdoutTruncated) return false;
      let head: string | undefined;
      const added: string[] = [];
      const deleted: string[] = [];
      for (const record of status.stdout.split("\0")) {
        if (record === "") continue;
        if (record.startsWith("# ")) {
          if (record.startsWith("# branch.oid ")) head = record.slice(13);
          continue;
        }
        if (record.startsWith("? ")) {
          if (staged(record.slice(2))) return false;
          continue;
        }
        // "1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>"; an unmerged entry is a change.
        const fields = record.split(" ");
        if (fields[0] !== "1" || fields.length < 9) return false;
        const [, state = "", , , indexMode] = fields;
        const entryPath = fields.slice(8).join(" ");
        if (!staged(entryPath)) {
          // A capture holds HEAD's entry for a path it does not stage.
          if (state[0] !== ".") return false;
          continue;
        }
        if (state[1] !== ".") return false;
        if (state[0] !== "A" && state[0] !== "D") continue;
        // U+FFFD marks a name that is not UTF-8, which the checks below could not look up.
        if (entryPath.includes("\uFFFD")) return false;
        if (state[0] === "D") {
          deleted.push(entryPath);
          continue;
        }
        // A rebuilt index stages a nested checkout HEAD lacks afresh; claim drops it for that.
        if (indexMode === "160000") return false;
        added.push(entryPath);
      }
      if (head !== input.head) return false;
      // Status lists a file that came back as untracked, unless it is ignored; add -A stages it
      // either way, since HEAD tracks it.
      const restored = yield* Effect.forEach(
        deleted,
        (entryPath) => {
          const file = path.join(input.topLevel, entryPath);
          return fileSystem.exists(file).pipe(
            // A dangling symlink does not exist to a stat that follows it.
            Effect.flatMap((exists) =>
              exists ? Effect.succeed(true) : Effect.isSuccess(fileSystem.readLink(file)),
            ),
          );
        },
        { concurrency: 64 },
      );
      if (restored.includes(true)) return false;
      if (added.length === 0) return true;
      return (yield* noLongerStaged(input.topLevel, added))?.size === 0;
    },
    Effect.orElseSucceed(() => false),
  );

  /** Throws a capture's index away when `git add` may have trusted stale conversion rules. */
  const attributesChanged = (input: {
    readonly cwd: string;
    readonly previousTree: string;
    readonly tree: string;
    /** The capture's environment, whose private object store holds the new tree. */
    readonly env: NodeJS.ProcessEnv;
  }) =>
    execute({
      operation,
      cwd: input.cwd,
      env: input.env,
      args: [
        "diff-tree",
        "-r",
        "-z",
        "--name-only",
        "--no-renames",
        input.previousTree,
        input.tree,
        "--",
        ":(top,glob)**/.gitattributes",
      ],
      maxOutputBytes: 1,
      outputMode: "truncate",
    }).pipe(Effect.map((result) => result.stdout.length > 0));

  /** Keeps a published capture's index, hard-linked before anything else rewrote it, for the next. */
  const save = Effect.fn("GitVcsDriver.checkpoints.saveCaptureIndex")(
    function* (input: {
      readonly location: Location;
      readonly indexFile: string;
      readonly tree: string;
      readonly fingerprint: string;
    }) {
      const { directory } = input.location;
      const root = path.dirname(directory);
      yield* fileSystem.makeDirectory(directory, { recursive: true });
      // Named by its tree, so a racing save can never pair one capture's index with another's meta.
      const indexName = `index.${input.tree}`;
      yield* fileSystem.rename(input.indexFile, path.join(directory, indexName));
      const metaFile = path.join(directory, "meta.json");
      yield* fileSystem.writeFileString(
        `${metaFile}.tmp`,
        yield* encodeMeta({
          scope: input.location.scope,
          cwd: input.location.cwd,
          tree: input.tree,
          fingerprint: input.fingerprint,
        }),
      );
      yield* fileSystem.rename(`${metaFile}.tmp`, metaFile);
      yield* Effect.forEach(
        (yield* fileSystem.readDirectory(directory)).filter(
          (entry) => entry.startsWith("index.") && entry !== indexName,
        ),
        (entry) => fileSystem.remove(path.join(directory, entry), { force: true }),
        { discard: true },
      );

      const now = yield* Clock.currentTimeMillis;
      const others = yield* Effect.forEach(
        (yield* fileSystem.readDirectory(root)).filter(
          (entry) => path.join(root, entry) !== directory,
        ),
        (entry) =>
          fileSystem.stat(path.join(root, entry)).pipe(
            Effect.map((info) => ({
              entry,
              at: Option.match(info.mtime, { onNone: () => 0, onSome: (at) => at.getTime() }),
            })),
            Effect.orElseSucceed(() => ({ entry, at: 0 })),
          ),
      );
      const stale = others
        .toSorted((left, right) => right.at - left.at)
        .filter((other, index) => index >= MAX_INDEXES - 1 || now - other.at > IDLE_MS);
      yield* Effect.forEach(
        stale,
        ({ entry }) =>
          fileSystem
            .remove(path.join(root, entry), { recursive: true, force: true })
            .pipe(Effect.ignore),
        { discard: true },
      );
    },
    (effect, input) =>
      effect.pipe(
        Effect.ignore,
        Effect.ensuring(fileSystem.remove(input.indexFile, { force: true }).pipe(Effect.ignore)),
      ),
  );

  return { locate, fingerprint, claim, unchanged, attributesChanged, save };
};
