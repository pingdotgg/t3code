// oxlint-disable effecttsgo/node-builtin-import -- Git index stat data needs bigint lstat, which FileSystem lacks.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import { GitCommandError } from "@t3tools/contracts/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as CheckoutCloner from "./CheckoutCloner.ts";
import {
  canCloneLfs,
  hydrateLfs,
  lfsObjectStamps,
  lfsObjectsUnchanged,
  lfsPaths,
  planLfsCheckout,
} from "./windowsCheckoutLfs.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { indexEntryStat, parseIndex, restatIndex, type IndexEntryStat } from "./gitIndexStat.ts";

const KEEP_PER_REPOSITORY = 3;
// Moving a cached checkout costs about 0.1 ms per changed file when a worktree is created, while
// replacing it means writing and later deleting a whole checkout, which slows the next clone.
const REBUILD_AFTER_CHANGED_FILES = 500;
const UNUSED_REPOSITORY_MS = 30 * 24 * 60 * 60 * 1000;
// Older leftovers came from a crash, not from work in progress. A full build of a huge repository
// can take minutes, and its staging folder's own mtime does not change while files land inside.
const ABANDONED_STAGING_MS = 24 * 60 * 60 * 1000;
const ABANDONED_TRASH_MS = 10 * 60 * 1000;
const STAT_BATCH = 512;
const TREE_ID = /^[0-9a-f]{40}$/;
// `<tree>-<fingerprint>`: checkouts of one tree under different settings never replace each other.
// Older versions must never treat a hydrated LFS snapshot as a filter-free checkout.
const ENTRY_NAME = /^([0-9a-f]{40})-([0-9a-f]{16})(-lfs)?$/;
const GIT_FALSE = new Set(["false", "no", "off", "0"]);
const MAX_LIST_BYTES = 256 * 1024 * 1024;
// 2.42 names its system attributes file, which the fingerprint needs; `git hook run` is from 2.36.
const MIN_GIT = [2, 42] as const;
// Settings that change what a checkout writes. Read in the new worktree, so conditional includes apply.
const CHECKOUT_CONFIG =
  "^(core\\.(autocrlf|eol|symlinks|safecrlf|checkroundtripencoding|precomposeunicode|ignorecase|filemode|attributesfile|sparsecheckout)|filter\\.|lfs\\.|extensions\\.)";
// Keeps cache indexes in the one format the stat rewriter reads.
const CACHE_INDEX_CONFIG = [
  "index.version=2",
  "index.skipHash=false",
  "core.splitIndex=false",
  "core.untrackedCache=false",
  "core.fsmonitor=false",
  "core.sparseCheckout=false",
  // Private builds must not run the repository's hooks.
  "core.hooksPath=/dev/null",
  "submodule.recurse=false",
].flatMap((setting) => ["-c", setting]);

/** Runs the hook as `git worktree add` would. Needs Git 2.36. */
export const runPostCheckoutHook = Effect.fn("runPostCheckoutHook")(function* (
  execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
  input: { readonly cwd: string; readonly worktreePath: string; readonly commit: string },
) {
  const nullOid = "0".repeat(input.commit.length);
  const hook = yield* execute({
    operation: "GitVcsDriver.createWorktree.postCheckout",
    cwd: input.worktreePath,
    args: ["hook", "run", "--ignore-missing", "post-checkout", "--", nullOid, input.commit, "1"],
    env: { LANGUAGE: "C" },
    allowNonZeroExit: true,
    // Hooks may print without bound.
    appendTruncationMarker: true,
    timeoutMs: null,
  });
  if (hook.exitCode === 0) return;
  return yield* new GitCommandError({
    operation: "GitVcsDriver.createWorktree",
    command: "git worktree add",
    cwd: input.cwd,
    detail: "git worktree add failed: the post-checkout hook failed",
    exitCode: hook.exitCode,
    stderrLength: hook.stderr.length,
  });
});

// A Windows worktree can be removed with different casing while a cache build or index
// refresh still has it open. Only fold the task key, keeping Git's original path intact.
export function worktreeTaskKey(path: Path.Path, worktreePath: string): string {
  const resolved = path.resolve(worktreePath);
  return path.sep === "\\" ? resolved.toLowerCase() : resolved;
}

// How a case- and normalization-insensitive volume such as default APFS compares names.
const foldCase = (file: string) => file.normalize("NFC").toLowerCase();

// `check-attr --all -z` output: any `filter` attribute counts, as `unset` can also name a driver.
function namesFilter(output: string): boolean {
  const fields = output.split("\0");
  for (let index = 1; index < fields.length; index += 3) {
    if (fields[index] === "filter") return true;
  }
  return false;
}

/** Every folder that holds one of `paths`, including the root as "". */
function parentDirectories(paths: Iterable<string>): Set<string> {
  const directories = new Set([""]);
  for (const entryPath of paths) {
    for (let slash = entryPath.lastIndexOf("/"); slash > 0;) {
      const directory = entryPath.slice(0, slash);
      if (directories.has(directory)) break;
      directories.add(directory);
      slash = directory.lastIndexOf("/");
    }
  }
  return directories;
}

class WorktreeCheckoutCacheError extends Schema.TaggedError<WorktreeCheckoutCacheError>()(
  "WorktreeCheckoutCacheError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

class WorktreeVacateError extends Schema.TaggedError<WorktreeVacateError>()("WorktreeVacateError", {
  worktreePath: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Could not remove the empty worktree directory.";
  }
}

interface CacheEntry {
  readonly directory: string;
  readonly tree: string;
  readonly fingerprint: string;
  readonly lfs: boolean;
  readonly mtimeMs: number;
}

/** A clone of one cached checkout beside it, with an index that matches the cloned files. */
interface StagedCheckout {
  readonly entry: CacheEntry;
  readonly directory: string;
  readonly files: string;
  readonly index: Uint8Array;
  readonly paths: ReadonlyArray<string>;
  readonly stats: ReadonlyArray<IndexEntryStat | undefined>;
}

/** A clone started before the worktree's commit is known; null when there is none to use. */
export type PreparedCheckout = Effect.Effect<StagedCheckout | null>;

/**
 * Clones a private, Git-written checkout with copy-on-write, then rewrites the index's stat
 * data so Git trusts the clones without re-reading them. An older cached checkout is moved to the
 * requested tree with `read-tree -m -u`. Undefined where the platform cannot clone a folder.
 */
export const makeWorktreeCheckoutCache = Effect.fn("WorktreeCheckoutCache.make")(function* (input: {
  readonly cacheDir: string;
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
}) {
  const cloner = yield* CheckoutCloner.CheckoutCloner;
  if (cloner === undefined) return undefined;
  const { clone } = cloner;
  const windows = yield* HostProcess.isWindows;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const builds = yield* Semaphore.make(1);
  const pendingBuilds = yield* FiberMap.make<string>();
  // Bumped by `clear`, so a build that started before it does not publish its result.
  let generation = 0;
  const { cacheDir, execute } = input;

  const completeStdout = (result: GitVcsDriver.ExecuteGitResult) =>
    result.exitCode === 0 && !result.stdoutTruncated ? result.stdout : null;

  const git = (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    env?: NodeJS.ProcessEnv,
    stdin?: string,
  ) =>
    execute({
      operation: `WorktreeCheckoutCache.git.${operation}`,
      cwd,
      args,
      allowNonZeroExit: true,
      timeoutMs: null,
      maxOutputBytes: MAX_LIST_BYTES,
      ...(env ? { env } : {}),
      ...(stdin === undefined ? {} : { stdin }),
    }).pipe(
      Effect.map(completeStdout),
      Effect.orElseSucceed(() => null),
    );

  const available = yield* Effect.cached(
    Effect.gen(function* () {
      if (!(yield* cloner.supported)) return false;
      const stdout = yield* git("version", homeDirectory, ["version"]);
      const match = stdout?.match(/git version (\d+)\.(\d+)/);
      if (!match) return false;
      const [major, minor] = [Number(match[1]), Number(match[2])];
      return major > MIN_GIT[0] || (major === MIN_GIT[0] && minor >= MIN_GIT[1]);
    }),
  );

  const describe = Effect.fn("WorktreeCheckoutCache.describe")(function* (
    cwd: string,
    rev: string,
  ) {
    const stdout = yield* git("describe", cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
      "--show-object-format",
      "--git-path",
      "hooks/post-index-change",
      `${rev}^{commit}`,
      `${rev}^{tree}`,
    ]);
    const [commonDir, objectFormat, indexHook, commit, tree] = stdout?.trim().split("\n") ?? [];
    if (
      !commonDir ||
      objectFormat !== "sha1" ||
      !indexHook ||
      !commit ||
      !tree ||
      !TREE_ID.test(tree)
    ) {
      return null;
    }
    const realCommonDir = yield* fileSystem
      .realPath(commonDir)
      .pipe(Effect.orElseSucceed(() => commonDir));
    const repositoryKey = NodeCrypto.createHash("sha256")
      .update(realCommonDir)
      .digest("hex")
      .slice(0, 16);
    return {
      commonDir,
      commit,
      tree,
      // The Windows null device has no child paths. Statting one fails with EINVAL.
      hasIndexHook:
        windows && indexHook === "//./NUL/post-index-change"
          ? Effect.succeed(false)
          : fileSystem.exists(path.resolve(cwd, indexHook)),
      bucket: path.join(cacheDir, repositoryKey),
    };
  });

  // Empty when `GIT_ATTR_NOSYSTEM` turns the system attributes file off.
  const systemAttributePaths = yield* Effect.cached(
    git("systemAttributes", homeDirectory, ["var", "GIT_ATTR_SYSTEM"]).pipe(
      Effect.map((stdout) => (stdout?.trim() ? [stdout.trim()] : [])),
    ),
  );

  // Null for setups the cache cannot reproduce, such as sparse checkouts.
  const fingerprint = Effect.fn("WorktreeCheckoutCache.fingerprint")(function* (
    cwd: string,
    commonDir: string,
  ) {
    const environment = yield* HostProcess.Environment;
    const config =
      (yield* git("fingerprint", cwd, ["config", "--null", "--get-regexp", CHECKOUT_CONFIG], {
        // `git config` alone honors this and would hide the repository's own filters.
        GIT_CONFIG: undefined,
      })) ?? "";
    const pairs = config
      .split("\0")
      .filter(Boolean)
      .map((pair) => {
        const newline = pair.indexOf("\n");
        return newline < 0
          ? ([pair, ""] as const)
          : ([pair.slice(0, newline), pair.slice(newline + 1)] as const);
      });
    const sparse = pairs.findLast(([key]) => key === "core.sparsecheckout")?.[1];
    if (sparse !== undefined && !GIT_FALSE.has(sparse.toLowerCase())) return null;
    const fileMode = pairs.findLast(([key]) => key === "core.filemode")?.[1];
    if (windows && fileMode !== undefined && !GIT_FALSE.has(fileMode.toLowerCase())) return null;
    const attributesFile = pairs
      .findLast(([key]) => key === "core.attributesfile")?.[1]
      ?.replace(/^~(?=$|\/)/, homeDirectory);
    // Git reads a relative path from each checkout, which differs between the cache and the worktree.
    if (attributesFile !== undefined && !path.isAbsolute(attributesFile)) return null;
    const attributePaths = [
      ...(yield* systemAttributePaths),
      path.join(commonDir, "info", "attributes"),
      attributesFile ??
        path.join(
          environment.XDG_CONFIG_HOME || path.join(homeDirectory, ".config"),
          "git",
          "attributes",
        ),
    ];
    const attributes = yield* Effect.forEach(attributePaths, (file) =>
      fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => "")),
    );
    const hash = NodeCrypto.createHash("sha256").update(config);
    for (const contents of attributes) hash.update("\0").update(contents);
    const key = hash.digest("hex").slice(0, 16);
    const lfs = windows && canCloneLfs(pairs, environment);
    return {
      key,
      lfs,
      matches: (entry: CacheEntry) => entry.fingerprint === key && (!entry.lfs || lfs),
    };
  });

  const listEntries = Effect.fn("WorktreeCheckoutCache.listEntries")(function* (bucket: string) {
    const names = yield* fileSystem.readDirectory(bucket).pipe(Effect.orElseSucceed(() => []));
    const entries = yield* Effect.forEach(
      names.flatMap((name) => {
        const match = ENTRY_NAME.exec(name);
        return match ? [{ name, tree: match[1]!, fingerprint: match[2]!, lfs: !!match[3] }] : [];
      }),
      ({ name, tree, fingerprint: entryFingerprint, lfs }) => {
        const directory = path.join(bucket, name);
        return fileSystem.stat(directory).pipe(
          Effect.map((info): CacheEntry => ({
            directory,
            tree,
            fingerprint: entryFingerprint,
            lfs,
            mtimeMs: Option.match(info.mtime, {
              onNone: () => 0,
              onSome: (date) => date.getTime(),
            }),
          })),
          Effect.option,
        );
      },
      { concurrency: 8 },
    );
    return entries
      .flatMap((entry) => (entry._tag === "Some" ? [entry.value] : []))
      .toSorted((left, right) => right.mtimeMs - left.mtimeMs);
  });

  const touch = (target: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        Effect.tryPromise({
          try: () => NodeFSP.utimes(target, now / 1000, now / 1000),
          catch: (cause) =>
            new WorktreeCheckoutCacheError({ detail: `could not touch ${target}: ${cause}` }),
        }),
      ),
      Effect.ignore,
    );

  // Untraced: one stat per tracked file, already covered by the caller's span.
  const statEntries = Effect.fnUntraced(function* (root: string, paths: ReadonlyArray<string>) {
    return yield* Effect.tryPromise({
      try: async () => {
        const stats: Array<IndexEntryStat | undefined> = [];
        for (let start = 0; start < paths.length; start += STAT_BATCH) {
          // oxlint-disable-next-line effecttsgo/promise-all-in-effect -- one stat per tracked file; a fiber each is too slow here
          const batch = await Promise.all(
            paths.slice(start, start + STAT_BATCH).map((entryPath) =>
              NodeFSP.lstat(`${root}/${entryPath}`, { bigint: true }).then(
                (stat) => indexEntryStat(stat, windows),
                (error) => {
                  if (error?.code === "ENOENT") return undefined;
                  throw error;
                },
              ),
            ),
          );
          stats.push(...batch);
        }
        return stats;
      },
      catch: (cause) =>
        new WorktreeCheckoutCacheError({ detail: `could not stat ${root}: ${cause}` }),
    });
  });

  /**
   * The index at `source` with stat data from the files under `root`, and what it read. Null when
   * the index or the files cannot be trusted.
   */
  const restate = Effect.fn("WorktreeCheckoutCache.restate")(function* (input: {
    readonly source: string;
    readonly root: string;
    readonly verify: boolean;
  }) {
    const parsed = parseIndex(yield* fileSystem.readFile(input.source));
    if (parsed === null) return null;
    const paths = parsed.entries.map((entry) => entry.path);
    const stats = yield* statEntries(input.root, paths);
    const index = restatIndex(parsed, stats, { verify: input.verify, windows });
    return index === null ? null : { index, paths, stats };
  });

  const writeIndex = (target: string, index: Uint8Array) => {
    const temporary = `${target}.t3-${NodeCrypto.randomUUID()}`;
    return Effect.uninterruptible(
      fileSystem
        .writeFile(temporary, index)
        .pipe(Effect.andThen(fileSystem.rename(temporary, target))),
    );
  };

  // Untraced: one stat per folder, already covered by the caller's span.
  const directoryTimes = Effect.fnUntraced(function* (
    root: string,
    directories: ReadonlyArray<string>,
  ) {
    return yield* Effect.tryPromise({
      try: () =>
        // oxlint-disable-next-line effecttsgo/promise-all-in-effect -- one stat per tracked file; a fiber each is too slow here
        Promise.all(
          directories.map((directory) =>
            NodeFSP.lstat(directory === "" ? root : `${root}/${directory}`, { bigint: true }).then(
              (stat) => String(stat.mtimeNs),
              () => "missing",
            ),
          ),
        ),
      catch: (cause) =>
        new WorktreeCheckoutCacheError({ detail: `could not stat folders in ${root}: ${cause}` }),
    });
  });

  // Adding or removing a file changes its folder's mtime, so this catches files the index lacks.
  const recordDirectories = Effect.fn("WorktreeCheckoutCache.recordDirectories")(function* (
    entryDirectory: string,
    recorded: {
      readonly paths: ReadonlyArray<string>;
      readonly stats: ReadonlyArray<IndexEntryStat | undefined>;
    },
  ) {
    const directories = parentDirectories(recorded.paths);
    for (const [index, entryPath] of recorded.paths.entries()) {
      if (recorded.stats[index]?.kind === "directory") directories.add(entryPath);
    }
    // Folders whose names differ only in case share one spelling on disk, which depends on history.
    const folded = new Set([...directories].map((directory) => foldCase(directory)));
    if (folded.size !== directories.size) {
      return yield* new WorktreeCheckoutCacheError({ detail: "folder names differ only in case" });
    }
    const list = [...directories];
    // Backdated, so any later change moves the time even on a filesystem with a coarse clock.
    const root = path.join(entryDirectory, "files");
    yield* Effect.tryPromise({
      try: () =>
        // oxlint-disable-next-line effecttsgo/promise-all-in-effect -- one stat per tracked file; a fiber each is too slow here
        Promise.all(
          list.map((directory) =>
            NodeFSP.utimes(directory === "" ? root : `${root}/${directory}`, 1_000_000, 1_000_000),
          ),
        ),
      catch: (cause) =>
        new WorktreeCheckoutCacheError({ detail: `could not backdate cached folders: ${cause}` }),
    });
    const times = yield* directoryTimes(root, list);
    yield* fileSystem.writeFileString(
      path.join(entryDirectory, "directories"),
      list.map((directory, index) => `${times[index]}\0${directory}\0`).join(""),
    );
  });

  const directoriesUnchanged = Effect.fn("WorktreeCheckoutCache.directoriesUnchanged")(
    function* (entry: CacheEntry) {
      const recorded = (yield* fileSystem.readFileString(path.join(entry.directory, "directories")))
        .split("\0")
        .slice(0, -1);
      const times = recorded.filter((_, index) => index % 2 === 0);
      const directories = recorded.filter((_, index) => index % 2 === 1);
      const current = yield* directoryTimes(path.join(entry.directory, "files"), directories);
      return directories.length > 0 && current.every((time, index) => time === times[index]);
    },
    (effect) => Effect.orElseSucceed(effect, () => false),
  );

  const changedPaths = Effect.fn("WorktreeCheckoutCache.changedPaths")(function* (
    cwd: string,
    from: string,
    to: string,
  ) {
    const stdout = yield* git("changes", cwd, [
      "diff-tree",
      "-r",
      "-z",
      "--name-status",
      "--no-renames",
      from,
      to,
    ]);
    if (stdout === null) return null;
    const fields = stdout.split("\0");
    const added: Array<string> = [];
    const deleted: Array<string> = [];
    // Added or changed: what `read-tree -m -u` writes itself.
    const written: Array<string> = [];
    let count = 0;
    let attributes = false;
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const [status, file] = [fields[index]!, fields[index + 1]!];
      count++;
      // `read-tree -m -u` leaves unchanged files alone, even when their attributes changed.
      if (file === ".gitattributes" || file.endsWith("/.gitattributes")) attributes = true;
      if (status === "A") added.push(file);
      if (status === "D") deleted.push(file);
      else written.push(file);
    }
    return { count, attributes, added, deleted, written };
  });

  // Null delegates all filtering to Git. The sole exception is a verified local LFS object.
  const checkoutPlan = Effect.fn("WorktreeCheckoutCache.checkoutPlan")(function* (
    cwd: string,
    bucket: string,
    tree: string,
    allowLfs: boolean,
  ) {
    // An index of the tree lets `check-attr` read its `.gitattributes` on any Git version.
    const index = path.join(bucket, `.attributes-${NodeCrypto.randomUUID()}`);
    const env = { GIT_INDEX_FILE: index };
    const run = (args: ReadonlyArray<string>, stdin?: string) =>
      execute({
        operation: "WorktreeCheckoutCache.git.filters",
        cwd,
        args,
        env,
        allowNonZeroExit: true,
        maxOutputBytes: MAX_LIST_BYTES,
        ...(stdin === undefined ? {} : { stdin }),
      }).pipe(Effect.map(completeStdout));
    return yield* Effect.gen(function* () {
      if ((yield* run([...CACHE_INDEX_CONFIG, "read-tree", tree])) === null) return null;
      let files = yield* run([
        "ls-files",
        "-z",
        ...(windows ? ["--format=%(objectmode) %(path)"] : []),
      ]);
      if (files === null) return null;
      if (windows) {
        // Reject native links before read-tree writes an entire checkout the cloner cannot use.
        if (
          /(^|\0)120000 /u.test(files) &&
          (yield* run(["config", "--bool", "core.symlinks"]))?.trim() !== "false"
        )
          return null;
        files = files.replace(/(^|\0)[0-7]{6} /gu, "$1");
      }
      const output = yield* run(["check-attr", "--cached", "--all", "-z", "--stdin"], files);
      if (output === null) return null;
      if (!namesFilter(output)) return { lfs: null };
      if (!allowLfs || /(^|\0)\.lfsconfig\0/iu.test(files)) return null;
      const paths = lfsPaths(output);
      if (!paths) return null;
      const lfs = planLfsCheckout(yield* fileSystem.readFile(index), paths);
      if (!lfs) return null;
      // An LFS pattern can also match a full-size file committed without Git LFS.
      const sizes = yield* run(
        ["cat-file", "--batch-check=%(objectsize)"],
        lfs.pointers.map(({ blob }) => blob + "\n").join(""),
      );
      const lengths = sizes?.trim().split("\n").map(Number);
      if (
        lengths?.length !== lfs.pointers.length ||
        !lengths.every((size) => size >= 0 && size < 1024) ||
        !lengths.some((size) => size > 0)
      )
        return null;
      return { lfs };
    }).pipe(
      Effect.orElseSucceed(() => null),
      Effect.ensuring(fileSystem.remove(index).pipe(Effect.ignore)),
    );
  });

  // Attributes come from the cloned `.gitattributes` files, which the move leaves unchanged.
  const writesWithFilter = Effect.fn("WorktreeCheckoutCache.writesWithFilter")(function* (
    cwd: string,
    files: ReadonlyArray<string>,
  ) {
    if (files.length === 0) return false;
    const output = yield* execute({
      operation: "WorktreeCheckoutCache.git.filters",
      cwd,
      args: ["check-attr", "--all", "-z", "--stdin"],
      stdin: files.map((file) => `${file}\0`).join(""),
      allowNonZeroExit: true,
      maxOutputBytes: MAX_LIST_BYTES,
    }).pipe(
      Effect.map(completeStdout),
      Effect.orElseSucceed(() => null),
    );
    return output === null || namesFilter(output);
  });

  // Scanners can briefly hold a file open just after checkout. Retry only the rename,
  // never a registration or a checkout hook that may already have taken effect.
  const renameDirectory = (from: string, to: string) => {
    const rename = fileSystem.rename(from, to);
    if (!windows) return rename;
    return rename.pipe(
      Effect.retry({
        times: 3,
        schedule: Schedule.spaced("30 millis"),
        while: ({ reason }) => reason._tag === "Busy" || reason._tag === "PermissionDenied",
      }),
    );
  };

  // Renamed first so nothing clones a half-deleted checkout; deleting a large one takes seconds.
  const discard = Effect.fn("WorktreeCheckoutCache.discard")(
    function* (target: string) {
      const trashed = `${target}.trash-${NodeCrypto.randomUUID()}`;
      yield* renameDirectory(target, trashed);
      yield* fileSystem.remove(trashed, { recursive: true });
    },
    // Uninterruptible: deleting is not resumable, and a half-deleted folder must not be left named.
    (effect) => Effect.ignore(Effect.uninterruptible(effect)),
  );

  // Started at once and uninterruptible, so closing the cache's scope waits for the files to go.
  const inBackground = (cleanup: Effect.Effect<void>) =>
    Effect.forkIn(Effect.uninterruptible(cleanup), scope, { startImmediately: true });

  const gitDirOf = Effect.fn("WorktreeCheckoutCache.gitDirOf")(function* (worktreePath: string) {
    const contents = (yield* fileSystem.readFileString(path.join(worktreePath, ".git"))).replace(
      /[\r\n]+$/u,
      "",
    );
    const prefix = "gitdir: ";
    if (!contents.startsWith(prefix) || contents.length === prefix.length) {
      return yield* new WorktreeCheckoutCacheError({
        detail: `${worktreePath} is not a linked worktree`,
      });
    }
    return path.resolve(worktreePath, contents.slice(prefix.length));
  });

  // A cached file changed after Git wrote it; never hand it out again.
  const reject = (entry: CacheEntry) =>
    Effect.logWarning("worktree checkout cache entry changed; discarding it", {
      directory: entry.directory,
    }).pipe(Effect.andThen(discard(entry.directory)), Effect.as(null));

  /** Clones `entry` into its bucket. Null, with the entry discarded, when it no longer matches. */
  const stage = Effect.fn("WorktreeCheckoutCache.stage")(function* (entry: CacheEntry) {
    if (!(yield* directoriesUnchanged(entry))) return yield* reject(entry);
    const directory = path.join(
      path.dirname(entry.directory),
      `.staging-${NodeCrypto.randomUUID()}`,
    );
    const files = path.join(directory, "files");
    return yield* Effect.gen(function* () {
      yield* fileSystem.makeDirectory(directory);
      // An interrupted clone keeps running in the kernel, so wait for it before deleting anything.
      yield* Effect.uninterruptible(clone(path.join(entry.directory, "files"), files));
      // Checked again: a file added during the clone would otherwise come along unnoticed.
      if (!(yield* directoriesUnchanged(entry))) return yield* reject(entry);
      const restated = yield* restate({
        source: path.join(entry.directory, "index"),
        root: files,
        verify: true,
      });
      return restated === null
        ? yield* reject(entry)
        : ({ entry, directory, files, ...restated } satisfies StagedCheckout);
    }).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && exit.value !== null ? Effect.void : discard(directory),
      ),
    );
  });

  /** The first of `entries` that can move to `tree`, one already at `tree` before the others. */
  const closestEntry = Effect.fn("WorktreeCheckoutCache.closestEntry")(function* (
    cwd: string,
    entries: ReadonlyArray<CacheEntry>,
    tree: string,
  ) {
    const exact = entries.find((entry) => entry.tree === tree);
    if (exact !== undefined) return { entry: exact, changes: null };
    for (const entry of entries) {
      // Hydrated snapshots are valid only for the exact tree whose pointers were checked.
      if (entry.lfs) continue;
      const changes = yield* changedPaths(cwd, entry.tree, tree);
      if (changes !== null && !changes.attributes) return { entry, changes };
    }
    return null;
  });

  /**
   * Starts cloning the cached checkout nearest `refName` in the background, for a caller that is
   * still fetching the commit its worktree starts from. Closing the scope deletes an unused clone.
   */
  const prepare = Effect.fn("WorktreeCheckoutCache.prepare")(function* (
    cwd: string,
    refName: string,
  ) {
    const staged = Effect.gen(function* () {
      if (!(yield* available)) return null;
      const expected = yield* describe(cwd, refName);
      if (expected === null) return null;
      const entries = yield* listEntries(expected.bucket);
      if (entries.length === 0) return null;
      const cwdFingerprint = yield* fingerprint(cwd, expected.commonDir);
      if (!cwdFingerprint) return null;
      const compatible = entries.filter(cwdFingerprint.matches);
      const closest = yield* closestEntry(cwd, compatible, expected.tree);
      return closest === null ? null : yield* stage(closest.entry);
    }).pipe(Effect.orElseSucceed(() => null));
    // Forked into the cache's scope, so a caller that fails or is cancelled never waits for it.
    const fiber = yield* Effect.acquireRelease(Effect.forkIn(staged, scope), (fiber) =>
      Fiber.join(fiber).pipe(
        Effect.flatMap((checkout) =>
          checkout === null ? Effect.void : discard(checkout.directory),
        ),
        inBackground,
      ),
    );
    return Fiber.join(fiber) satisfies PreparedCheckout;
  });

  // Replaces the folder Git registered in one rename, which keeps every file's stat data as
  // staged; renaming the files one by one would change it.
  const place = Effect.fn("WorktreeCheckoutCache.place")(function* (
    staged: StagedCheckout,
    worktreePath: string,
  ) {
    const index = path.join(yield* gitDirOf(worktreePath), "index");
    const gitFile = path.join(worktreePath, ".git");
    const stagedGitFile = path.join(staged.files, ".git");
    // Git can unregister a missing worktree, but refuses an existing folder without
    // its .git file. Restore the file only if the original directory is still there.
    const restoreGitFile = () =>
      fileSystem
        .rename(stagedGitFile, gitFile)
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("could not restore the worktree .git file", { worktreePath, cause }),
          ),
        );
    const move = renameDirectory(staged.files, worktreePath);
    // Windows cannot rename over an existing directory, even an empty one.
    const replace = windows
      ? Effect.tryPromise({
          try: () => NodeFSP.rmdir(worktreePath),
          catch: (cause) => new WorktreeVacateError({ worktreePath, cause }),
        }).pipe(Effect.onError(restoreGitFile), Effect.andThen(move))
      : move.pipe(Effect.onError(restoreGitFile));
    yield* fileSystem
      .rename(gitFile, stagedGitFile)
      .pipe(
        Effect.andThen(replace),
        Effect.andThen(writeIndex(index, staged.index)),
        Effect.uninterruptible,
      );
  });

  /**
   * Creates the worktree from the cache. Null means nothing was created and the caller should
   * run `git worktree add`; any partial worktree has been removed again. `wroteFiles` is false
   * when every file is a clone, whose stat data the index already holds.
   */
  const create = Effect.fn("WorktreeCheckoutCache.create")(function* (input: {
    readonly cwd: string;
    readonly worktreePath: string;
    readonly refName: string;
    readonly checkoutWorkers: string;
    readonly pruneWorktrees: GitVcsDriver.GitVcsDriver["Service"]["pruneWorktrees"];
    readonly lockReason?: string | undefined;
    readonly prepared?: PreparedCheckout | undefined;
  }) {
    if (!(yield* available)) return null;
    const worktreePath = path.resolve(input.cwd, input.worktreePath);
    const requested = yield* describe(input.cwd, input.refName);
    if (requested === null) return null;
    const entries = yield* listEntries(requested.bucket);
    // Avoid registering and rolling back a worktree when no snapshot can match this tree.
    if (!entries.some((entry) => !entry.lfs || entry.tree === requested.tree)) return null;
    // A clone only works within one volume.
    const parent = path.dirname(worktreePath);
    yield* fileSystem.makeDirectory(parent, { recursive: true }).pipe(Effect.ignore);
    const [bucketInfo, parentInfo] = yield* Effect.all([
      fileSystem.stat(requested.bucket),
      fileSystem.stat(parent),
    ]).pipe(Effect.orElseSucceed(() => [null, null] as const));
    if (bucketInfo === null || parentInfo === null || bucketInfo.dev !== parentInfo.dev) {
      return null;
    }

    const populate = Effect.gen(function* () {
      // What Git checked out, which can differ from `requested` when a tag shares the branch name.
      const target = yield* describe(worktreePath, "HEAD");
      if (target === null || (yield* target.hasIndexHook)) return null;
      const worktreeFingerprint = yield* fingerprint(worktreePath, target.commonDir);
      if (worktreeFingerprint === null) return null;
      const prepared = input.prepared === undefined ? null : yield* input.prepared;
      const isPrepared = (entry: CacheEntry) => entry.directory === prepared?.entry.directory;
      const compatible = entries.filter(worktreeFingerprint.matches);
      const closest = yield* closestEntry(
        worktreePath,
        [...compatible.filter(isPrepared), ...compatible.filter((entry) => !isPrepared(entry))],
        target.tree,
      );
      if (closest === null) return null;
      const { entry: base, changes } = closest;
      yield* Effect.all([touch(base.directory), touch(requested.bucket)], { discard: true });
      const staged = isPrepared(base)
        ? prepared
        : yield* Effect.acquireRelease(
            stage(base),
            (own) => (own === null ? Effect.void : inBackground(discard(own.directory))),
            { interruptible: true },
          );
      if (staged === null) return null;
      // A concurrent prune may have removed an object while the clone was being prepared.
      if (base.lfs) {
        const unchanged = yield* Effect.promise((signal) =>
          lfsObjectsUnchanged(target.commonDir, base.directory, signal).catch(() => false),
        );
        if (!unchanged) return yield* reject(base);
      }
      yield* place(staged, worktreePath);
      // A tracked hooks folder only exists once the files do; Git would have run this hook.
      if (yield* target.hasIndexHook) return null;
      if (changes === null) return { commit: target.commit, wroteFiles: false };
      if (changes.added.length > 0) {
        // On a case-insensitive volume an added path can land on a file the cached tree kept.
        const deleted = new Set(changes.deleted);
        const kept = staged.paths.filter((file) => !deleted.has(file));
        const names = new Set(kept.map((file) => foldCase(file)));
        // A new folder whose name differs only in case would keep the cached spelling.
        const keptFolders = parentDirectories(kept);
        for (const [index, file] of staged.paths.entries()) {
          if (staged.stats[index]?.kind === "directory" && !deleted.has(file))
            keptFolders.add(file);
        }
        const spellings = new Map(
          [...keptFolders].map((directory) => [foldCase(directory), directory]),
        );
        for (const file of changes.added) {
          if (names.has(foldCase(file))) return null;
          names.add(foldCase(file));
          for (const directory of parentDirectories([file])) {
            const existing = spellings.get(foldCase(directory));
            if (existing !== undefined && existing !== directory) return null;
            spellings.set(foldCase(directory), directory);
          }
        }
      }
      // A smudge filter run here would see the cached index, not the one Git builds from scratch.
      if (yield* writesWithFilter(worktreePath, changes.written)) return null;
      // Hooks off: a hook the move adds runs with Git's checkout environment there, so its
      // presence afterwards means the caller falls back to that checkout.
      const moved = yield* git("update", worktreePath, [
        "-c",
        `checkout.workers=${input.checkoutWorkers}`,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "submodule.recurse=false",
        "read-tree",
        "-m",
        "-u",
        base.tree,
        target.tree,
      ]);
      if (moved === null || (yield* target.hasIndexHook)) return null;
      return { commit: target.commit, wroteFiles: true };
    }).pipe(Effect.scoped);
    const rollback = (
      input.lockReason
        ? git("unlockRollback", input.cwd, ["worktree", "unlock", "--", worktreePath])
        : Effect.void
    ).pipe(
      Effect.andThen(
        git("rollback", input.cwd, ["worktree", "remove", "--force", "--", worktreePath]),
      ),
      Effect.flatMap((removed) => {
        if (removed !== null) return Effect.void;
        // If both rmdir and restoring .git failed, Git refuses to remove the empty
        // directory. Forget only this registration, never other worktrees on offline drives.
        return Effect.logWarning("could not remove a partially created worktree", {
          worktreePath,
        }).pipe(
          Effect.andThen(input.pruneWorktrees({ cwd: input.cwd, path: worktreePath })),
          Effect.ignore({ log: true }),
        );
      }),
    );
    // Registration and the rollback that undoes it can't be separated by an interruption.
    const target = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const registered = yield* git("register", input.cwd, [
          "worktree",
          "add",
          "--no-checkout",
          ...(input.lockReason ? ["--lock", "--reason", input.lockReason] : []),
          "--",
          worktreePath,
          input.refName,
        ]);
        if (registered === null) return null;
        return yield* restore(populate).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("worktree checkout cache failed; using git worktree add", {
              cause,
            }).pipe(Effect.as(null)),
          ),
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) && exit.value !== null ? Effect.void : rollback,
          ),
        );
      }),
    );
    if (target === null) return null;

    // `git worktree add --no-checkout` skips this hook; a normal add runs it.
    yield* runPostCheckoutHook(execute, { cwd: input.cwd, worktreePath, commit: target.commit });
    return { wroteFiles: target.wroteFiles };
  });

  const removeIfAbandoned = Effect.fn("WorktreeCheckoutCache.removeIfAbandoned")(
    function* (target: string, maxAgeMs: number) {
      const info = yield* fileSystem.stat(target);
      const modified = Option.getOrUndefined(info.mtime)?.getTime() ?? 0;
      if ((yield* Clock.currentTimeMillis) - modified > maxAgeMs) {
        yield* fileSystem.remove(target, { recursive: true });
      }
    },
    (effect) => Effect.ignore(effect),
  );

  /** Caches the tree checked out in `worktreePath`, unless a cached checkout is already close to it. */
  const build = Effect.fn("WorktreeCheckoutCache.build")(function* (
    worktreePath: string,
    // From before the worktree was checked out, so a `clear` during the checkout also counts.
    generationAtStart: number,
    checkoutWorkers: string,
  ) {
    if (!(yield* available)) return;
    // A Dev Drive is commonly separate from the server's home. Avoid building a
    // private checkout that could never be moved to the target volume.
    if (windows) {
      const root = (yield* fileSystem.exists(cacheDir)) ? cacheDir : path.dirname(cacheDir);
      if ((yield* fileSystem.stat(root)).dev !== (yield* fileSystem.stat(worktreePath)).dev) {
        return;
      }
    }
    const target = yield* describe(worktreePath, "HEAD");
    if (target === null) return;
    const entryFingerprint = yield* fingerprint(worktreePath, target.commonDir);
    if (entryFingerprint === null) return;
    yield* fileSystem.makeDirectory(target.bucket, { recursive: true });
    const entries = yield* listEntries(target.bucket);
    const compatible = entries.filter(entryFingerprint.matches);
    if (compatible.some((entry) => entry.tree === target.tree)) return;
    // Skip when a cached checkout is close enough to move forward cheaply.
    let base: CacheEntry | undefined;
    for (const entry of compatible) {
      if (entry.lfs) continue;
      const changes = yield* changedPaths(worktreePath, entry.tree, target.tree);
      if (changes === null || changes.attributes) continue;
      if (changes.count < REBUILD_AFTER_CHANGED_FILES) {
        // A pre-existing LFS rule can first match when a new asset is added. A plain
        // snapshot cannot advance through that filter, so let the full plan decide.
        if (!entryFingerprint.lfs || !(yield* writesWithFilter(worktreePath, changes.added)))
          return;
        continue;
      }
      base ??= entry;
    }
    const plan = yield* checkoutPlan(
      worktreePath,
      target.bucket,
      target.tree,
      entryFingerprint.lfs,
    );
    if (!plan) return;
    const entryName = `${target.tree}-${entryFingerprint.key}${plan.lfs ? "-lfs" : ""}`;

    for (const name of yield* fileSystem.readDirectory(target.bucket)) {
      if (!ENTRY_NAME.test(name)) {
        const leftover = path.join(target.bucket, name);
        yield* removeIfAbandoned(
          leftover,
          name.includes(".trash-") ? ABANDONED_TRASH_MS : ABANDONED_STAGING_MS,
        );
      }
    }
    const staging = path.join(target.bucket, `.staging-${NodeCrypto.randomUUID()}`);
    const stagingFiles = path.join(staging, "files");
    const stagingIndex = path.join(staging, "index");
    yield* fileSystem.makeDirectory(staging);
    const withIndex = (args: ReadonlyArray<string>, stdin?: string) =>
      git(
        "build",
        worktreePath,
        [
          ...CACHE_INDEX_CONFIG,
          ...(plan.lfs
            ? [
                "-c",
                "filter.lfs.process=",
                "-c",
                "filter.lfs.smudge=",
                "-c",
                "filter.lfs.required=false",
              ]
            : []),
          "-c",
          `checkout.workers=${checkoutWorkers}`,
          `--work-tree=${stagingFiles}`,
          ...args,
        ],
        {
          GIT_INDEX_FILE: stagingIndex,
        },
        stdin,
      );

    const published = yield* Effect.gen(function* () {
      let built = false;
      if (!plan.lfs && base !== undefined && (yield* directoriesUnchanged(base))) {
        const from = base;
        built = yield* Effect.gen(function* () {
          yield* Effect.uninterruptible(clone(path.join(from.directory, "files"), stagingFiles));
          if (!(yield* directoriesUnchanged(from))) return false;
          const restated = yield* restate({
            source: path.join(from.directory, "index"),
            root: stagingFiles,
            verify: true,
          });
          if (restated === null) return false;
          yield* writeIndex(stagingIndex, restated.index);
          return (yield* withIndex(["read-tree", "-m", "-u", from.tree, target.tree])) !== null;
        }).pipe(Effect.orElseSucceed(() => false));
        if (!built) {
          yield* fileSystem.remove(stagingFiles, { recursive: true }).pipe(Effect.ignore);
          yield* fileSystem.remove(stagingIndex).pipe(Effect.ignore);
        }
      }
      const lfs = plan.lfs;
      if (lfs) {
        // Write only the pointer blobs until all local objects have passed verification.
        yield* fileSystem.makeDirectory(stagingFiles);
        yield* fileSystem.writeFile(stagingIndex, lfs.index);
        const writePaths = (paths: ReadonlyArray<string>) =>
          withIndex(["checkout-index", "-z", "--stdin"], paths.join("\0") + "\0");
        if ((yield* writePaths(lfs.pointers.map(({ path }) => path))) === null) return false;
        // A new commit rarely changes every asset, so hash only objects no snapshot has verified.
        const verified = yield* Effect.forEach(
          entries.filter((entry) => entry.lfs),
          (entry) =>
            Effect.promise((signal) => lfsObjectStamps(entry.directory, signal).catch(() => [])),
        );
        // Drain an interrupted CopyFile before discarding its private staging directory.
        const hydrated = yield* Effect.callback<boolean>((resume, signal) => {
          const work = hydrateLfs(
            target.commonDir,
            staging,
            lfs.pointers,
            new Set(verified.flat()),
            signal,
          ).catch(() => false);
          void work.then((success) => resume(Effect.succeed(success)));
          return Effect.promise(() => work);
        });
        if (!hydrated) return false;
        if (lfs.remaining.length && (yield* writePaths(lfs.remaining)) === null) return false;
      } else if (!built) {
        yield* fileSystem.makeDirectory(stagingFiles);
        if ((yield* withIndex(["read-tree", "--reset", "-u", target.tree])) === null) {
          return yield* new WorktreeCheckoutCacheError({ detail: "git read-tree failed" });
        }
      }
      // Record the files' own stat data; Git leaves racily written entries for a later re-read.
      const recorded = yield* restate({
        source: stagingIndex,
        root: stagingFiles,
        verify: false,
      });
      if (recorded === null) {
        return yield* new WorktreeCheckoutCacheError({
          detail: "the cache index has an unsupported format or colliding paths",
        });
      }
      yield* writeIndex(stagingIndex, recorded.index);
      yield* recordDirectories(staging, recorded);
      if (generation !== generationAtStart) {
        return yield* new WorktreeCheckoutCacheError({ detail: "the cache was cleared" });
      }
      yield* Effect.uninterruptible(renameDirectory(staging, path.join(target.bucket, entryName)));
      return true;
    }).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && exit.value ? Effect.void : discard(staging),
      ),
    );
    if (!published) return;

    yield* touch(target.bucket);
    yield* Effect.forEach(
      (yield* listEntries(target.bucket)).slice(KEEP_PER_REPOSITORY),
      (entry) => discard(entry.directory),
      { discard: true },
    );
    const now = yield* Clock.currentTimeMillis;
    for (const name of yield* fileSystem.readDirectory(cacheDir)) {
      const bucket = path.join(cacheDir, name);
      if (bucket === target.bucket) continue;
      if (name.includes(".trash-")) {
        yield* removeIfAbandoned(bucket, ABANDONED_TRASH_MS);
        continue;
      }
      const info = yield* fileSystem.stat(bucket).pipe(Effect.option);
      const used = info.pipe(
        Option.flatMap((value) => value.mtime),
        Option.map((date) => date.getTime()),
      );
      if (Option.isSome(used) && now - used.value > UNUSED_REPOSITORY_MS) {
        yield* discard(bucket);
      }
    }
  });

  /** Caches the worktree's checkout in the background, so the next worktree can clone it. */
  const schedule = (worktreePath: string, generationAtStart: number, checkoutWorkers: string) =>
    build(worktreePath, generationAtStart, checkoutWorkers).pipe(
      builds.withPermits(1),
      Effect.ignoreCause({ log: true }),
      FiberMap.run(pendingBuilds, worktreeTaskKey(path, worktreePath), {
        onlyIfMissing: true,
        startImmediately: false,
      }),
      Effect.asVoid,
    );

  const cancelBuild = (worktreePath: string) =>
    FiberMap.remove(pendingBuilds, worktreeTaskKey(path, worktreePath));

  /** Deletes every cached checkout in the background; builds already running are dropped. */
  const clear = Effect.suspend(() => {
    generation++;
    return fileSystem.exists(cacheDir);
  }).pipe(
    Effect.flatMap((exists) =>
      exists
        ? discard(cacheDir).pipe(builds.withPermits(1), Effect.forkIn(scope), Effect.asVoid)
        : Effect.void,
    ),
    Effect.ignore,
  );

  /** Pass to `schedule` from before a checkout starts. */
  const currentGeneration = Effect.sync(() => generation);

  return { prepare, create, build, schedule, cancelBuild, clear, currentGeneration };
});
