// oxlint-disable effecttsgo/node-builtin-import -- Git index stat data needs bigint lstat, which FileSystem lacks.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import { GitCommandError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as CheckoutCloner from "./CheckoutCloner.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { NO_FSMONITOR_ARGS } from "./VcsProcess.ts";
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
const ENTRY_NAME = /^([0-9a-f]{40})-([0-9a-f]{16})$/;
const GIT_FALSE = new Set(["false", "no", "off", "0"]);
const MAX_LIST_BYTES = 256 * 1024 * 1024;
const NULL_OID = "0".repeat(40);
// 2.42 names its system attributes file, which the fingerprint needs; `git hook run` is from 2.36.
const MIN_GIT = [2, 42] as const;
// Beside the worktree folders of a volume the cache folder is not on.
const VOLUME_CACHE = ".t3-checkout-cache";
// In the cache folder: those other caches, so clearing finds them.
const ROOTS_FILE = "roots";
// In each of those other caches: `owner-<hash of the cache folder>`, naming the server that made it.
const OWNER_PREFIX = "owner-";
// Settings that change what a checkout writes. Read in the new worktree, so conditional includes apply.
const CHECKOUT_CONFIG =
  "^(core\\.(autocrlf|eol|symlinks|safecrlf|checkroundtripencoding|precomposeunicode|ignorecase|filemode|attributesfile|sparsecheckout)|filter\\.|lfs\\.|extensions\\.)";
// Keeps cache indexes in the one format the stat rewriter reads.
const CACHE_INDEX_CONFIG = [
  "index.version=2",
  "index.skipHash=false",
  "core.splitIndex=false",
  "core.untrackedCache=false",
  "core.sparseCheckout=false",
  // Private builds must not run the repository's hooks.
  "core.hooksPath=/dev/null",
  "submodule.recurse=false",
].flatMap((setting) => ["-c", setting]);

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

interface CacheEntry {
  readonly directory: string;
  readonly tree: string;
  readonly fingerprint: string;
  readonly mtimeMs: number;
}

/**
 * Clones a private, Git-written checkout copy-on-write, then rewrites the index's stat data so Git
 * trusts the clones without re-reading them. An older cached checkout is moved to the requested
 * tree with `read-tree -m -u`. Undefined where the platform cannot clone a folder.
 */
export const makeWorktreeCheckoutCache = Effect.fn("WorktreeCheckoutCache.make")(function* (input: {
  readonly cacheDir: string;
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
}) {
  const volumeOf = yield* CheckoutCloner.CheckoutCloner;
  if (volumeOf === undefined) return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const builds = yield* Semaphore.make(1);
  const pendingBuilds = new Set<string>();
  // Bumped by `clear`, so a build that started before it does not publish its result.
  let generation = 0;
  let claimedPrimaryRoot: string | null = null;
  const { cacheDir } = input;
  const execute: typeof input.execute = (command) =>
    input.execute({ ...command, args: [...NO_FSMONITOR_ARGS, ...command.args] });
  const ownerMarker = `${OWNER_PREFIX}${NodeCrypto.createHash("sha256")
    .update(path.resolve(cacheDir))
    .digest("hex")
    .slice(0, 16)}`;

  const completeStdout = (result: GitVcsDriver.ExecuteGitResult) =>
    result.exitCode === 0 && !result.stdoutTruncated ? result.stdout : null;

  const git = (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    env?: NodeJS.ProcessEnv,
  ) =>
    execute({
      operation: `WorktreeCheckoutCache.git.${operation}`,
      cwd,
      args,
      allowNonZeroExit: true,
      timeoutMs: null,
      maxOutputBytes: MAX_LIST_BYTES,
      ...(env ? { env } : {}),
    }).pipe(
      Effect.map(completeStdout),
      Effect.orElseSucceed(() => null),
    );

  const gitSupported = yield* Effect.cached(
    git("version", homeDirectory, ["version"]).pipe(
      Effect.map((stdout) => {
        const match = stdout?.match(/git version (\d+)\.(\d+)/);
        if (!match) return false;
        const [major, minor] = [Number(match[1]), Number(match[2])];
        return major > MIN_GIT[0] || (major === MIN_GIT[0] && minor >= MIN_GIT[1]);
      }),
    ),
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
    return { commonDir, commit, tree, indexHook: path.resolve(cwd, indexHook), repositoryKey };
  });

  // Still the folder this server made: a real folder at its recorded real path, with its marker.
  const ownsRoot = (root: string) =>
    Effect.all([
      fileSystem.lstat(root),
      fileSystem.realPath(root),
      fileSystem.lstat(path.join(root, ownerMarker)),
      fileSystem.readFileString(path.join(root, ownerMarker)),
    ]).pipe(
      Effect.map(
        ([info, real, marker, markerText]) =>
          info.type === "Directory" &&
          real === root &&
          marker.type === "File" &&
          markerText.trim() === root,
      ),
      Effect.orElseSucceed(() => false),
    );

  const readRootsFrom = (primaryReal: string) =>
    fileSystem.readFileString(path.join(primaryReal, ROOTS_FILE)).pipe(
      Effect.map((contents) => contents.split("\0").filter(Boolean)),
      Effect.orElseSucceed((): Array<string> => []),
    );

  const rememberRoot = Effect.fn("WorktreeCheckoutCache.rememberRoot")(function* (
    primaryReal: string,
    root: string,
  ) {
    const roots = yield* readRootsFrom(primaryReal);
    if (roots.includes(root)) return;
    yield* fileSystem.writeFileString(
      path.join(primaryReal, ROOTS_FILE),
      [...roots, root].map((r) => `${r}\0`).join(""),
    );
  });

  const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
  const REPO_BUCKET_NAME = new RegExp(`^[0-9a-f]{16}(?:\\.trash-${UUID})?$`);
  const STAGING_ENTRY_NAME = new RegExp(`^\\.staging-${UUID}(?:\\.trash-${UUID})?$`);
  const TRASHED_CACHE_ENTRY_NAME = new RegExp(`^[0-9a-f]{40}-[0-9a-f]{16}\\.trash-${UUID}$`);
  const ATTRIBUTES_TEMP_FILE = new RegExp(`^\\.attributes-${UUID}(?:\\.lock)?$`);

  /**
   * Recognizes a primary cache created before owner markers existed: a real directory at its
   * canonical path holding only 16-hex repository bucket directories (or trashed buckets) whose
   * contents match the exact cache entry, staging, trash, and `.attributes-<uuid>` layout.
   */
  const isLegacyPrimaryCache = Effect.fnUntraced(
    function* (root: string) {
      const [info, real] = yield* Effect.all([fileSystem.lstat(root), fileSystem.realPath(root)]);
      if (info.type !== "Directory" || real !== root) return false;
      const top = yield* fileSystem.readDirectory(root);
      if (top.length === 0) return false;
      for (const name of top) {
        if (!REPO_BUCKET_NAME.test(name)) return false;
        const bucketPath = path.join(root, name);
        if ((yield* fileSystem.lstat(bucketPath)).type !== "Directory") return false;
        for (const child of yield* fileSystem.readDirectory(bucketPath)) {
          const childPath = path.join(bucketPath, child);
          const childInfo = yield* fileSystem.lstat(childPath);
          if (ATTRIBUTES_TEMP_FILE.test(child)) {
            if (childInfo.type !== "File") return false;
            continue;
          }
          if (childInfo.type !== "Directory") return false;
          if (STAGING_ENTRY_NAME.test(child) || TRASHED_CACHE_ENTRY_NAME.test(child)) continue;
          if (!ENTRY_NAME.test(child)) return false;
          const [filesInfo, indexInfo] = yield* Effect.all([
            fileSystem.lstat(path.join(childPath, "files")),
            fileSystem.lstat(path.join(childPath, "index")),
          ]);
          if (filesInfo.type !== "Directory" || indexInfo.type !== "File") return false;
        }
      }
      return true;
    },
    Effect.orElseSucceed(() => false),
  );

  const ownsPrimaryRoot = (root: string) =>
    ownsRoot(root).pipe(
      Effect.flatMap((owned) => (owned ? Effect.succeed(true) : isLegacyPrimaryCache(root))),
    );

  const existingOwnedPrimaryRoot = Effect.gen(function* () {
    const candidate =
      claimedPrimaryRoot ??
      (yield* fileSystem.realPath(cacheDir).pipe(Effect.orElseSucceed(() => null)));
    if (candidate === null) return null;
    if (!(yield* ownsPrimaryRoot(candidate))) return null;
    return candidate;
  });

  /**
   * Claims the primary cache directory at its canonical real path. Uses non-recursive mkdir so a
   * concurrent creator cannot sneak an unverified directory past ownership checks, and adopts
   * empty or legacy pre-marker primary caches without stamping unrelated directories.
   */
  const ensurePrimaryRoot = Effect.fn("WorktreeCheckoutCache.ensurePrimaryRoot")(function* () {
    yield* fileSystem.makeDirectory(path.dirname(cacheDir), { recursive: true });
    const createdFresh = yield* fileSystem.makeDirectory(cacheDir).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    const info = yield* fileSystem.lstat(cacheDir).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "Directory") return null;
    const real = yield* fileSystem.realPath(cacheDir);
    if (claimedPrimaryRoot !== null && real !== claimedPrimaryRoot) return null;
    if (createdFresh) {
      const realInfo = yield* fileSystem.lstat(real);
      if (realInfo.type !== "Directory") return null;
      yield* fileSystem.writeFileString(path.join(real, ownerMarker), `${real}\n`);
      claimedPrimaryRoot = real;
      return real;
    }
    if (yield* ownsRoot(real)) {
      claimedPrimaryRoot = real;
      return real;
    }
    const entries = yield* fileSystem.readDirectory(real);
    if (entries.length > 0 && !(yield* isLegacyPrimaryCache(real))) return null;
    yield* fileSystem.writeFileString(path.join(real, ownerMarker), `${real}\n`);
    claimedPrimaryRoot = real;
    return real;
  });

  /**
   * Where checkouts are cached for the worktree: on the device of the folder that holds it, as a
   * clone stays on one device. Validates device and ownership before mutating any candidate.
   */
  const resolveCacheRoot = Effect.fn("WorktreeCheckoutCache.resolveCacheRoot")(function* (
    worktreePath: string,
    mode: "read" | "write",
  ) {
    const parent = yield* fileSystem.realPath(path.dirname(worktreePath));
    const parentInfo = yield* fileSystem.stat(parent);
    const primaryReal =
      mode === "write" ? yield* ensurePrimaryRoot() : yield* existingOwnedPrimaryRoot;
    if (primaryReal !== null) {
      const primaryInfo = yield* fileSystem.stat(primaryReal).pipe(Effect.option);
      if (Option.isSome(primaryInfo) && primaryInfo.value.dev === parentInfo.dev) {
        return primaryReal;
      }
    }
    const above = path.dirname(parent);
    const aboveInfo = yield* fileSystem.stat(above);
    // A folder that is a Btrfs subvolume or a mount point is on another device than its parent.
    const candidate = path.join(aboveInfo.dev === parentInfo.dev ? above : parent, VOLUME_CACHE);
    const existing = yield* fileSystem.lstat(candidate).pipe(Effect.option);
    if (Option.isSome(existing)) {
      if (existing.value.type !== "Directory") return null;
      const existingStat = yield* fileSystem.stat(candidate);
      if (existingStat.dev !== parentInfo.dev) return null;
      if (!(yield* ownsRoot(candidate))) return null;
      if (mode === "write" && primaryReal !== null) {
        yield* rememberRoot(primaryReal, candidate);
      }
      return candidate;
    }
    if (mode === "read" || primaryReal === null) return null;
    yield* fileSystem.makeDirectory(candidate);
    const created = yield* fileSystem.lstat(candidate);
    const createdStat = yield* fileSystem.stat(candidate);
    const realCandidate = yield* fileSystem.realPath(candidate);
    if (
      created.type !== "Directory" ||
      createdStat.dev !== parentInfo.dev ||
      realCandidate !== candidate
    ) {
      return null;
    }
    yield* fileSystem.writeFileString(path.join(candidate, ownerMarker), `${candidate}\n`);
    yield* rememberRoot(primaryReal, candidate);
    return candidate;
  });

  // The volume's own removal, which drops a Btrfs subvolume at once.
  const removeTree = (target: string) =>
    volumeOf(path.dirname(target)).pipe(
      Effect.flatMap((volume) =>
        volume === undefined
          ? fileSystem.remove(target, { recursive: true })
          : volume.removeDirectory(target),
      ),
    );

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
    const config =
      (yield* git("fingerprint", cwd, ["config", "--null", "--get-regexp", CHECKOUT_CONFIG])) ?? "";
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
    return hash.digest("hex").slice(0, 16);
  });

  const listEntries = Effect.fn("WorktreeCheckoutCache.listEntries")(function* (bucket: string) {
    const names = yield* fileSystem.readDirectory(bucket).pipe(Effect.orElseSucceed(() => []));
    const entries = yield* Effect.forEach(
      names.flatMap((name) => {
        const match = ENTRY_NAME.exec(name);
        return match ? [{ name, tree: match[1]!, fingerprint: match[2]! }] : [];
      }),
      ({ name, tree, fingerprint: entryFingerprint }) => {
        const directory = path.join(bucket, name);
        return fileSystem.stat(directory).pipe(
          Effect.map((info): CacheEntry => ({
            directory,
            tree,
            fingerprint: entryFingerprint,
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
                indexEntryStat,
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
   * Git reads a file again when its mtime is not older than the index, to the second, so the files
   * from the newest second move one second back: older than any index written from now on.
   */
  const backdateNewest = Effect.fnUntraced(function* (
    root: string,
    paths: ReadonlyArray<string>,
    stats: ReadonlyArray<IndexEntryStat | undefined>,
  ) {
    let newest = 0;
    for (const stat of stats) {
      if (stat !== undefined && stat.kind !== "directory") {
        newest = Math.max(newest, stat.mtimeSeconds);
      }
    }
    const recent = paths.filter(
      (_, index) => stats[index]?.kind !== "directory" && stats[index]?.mtimeSeconds === newest,
    );
    if (recent.length === 0) return stats;
    yield* Effect.forEach(
      recent,
      (entryPath) =>
        Effect.tryPromise({
          try: () => NodeFSP.lutimes(`${root}/${entryPath}`, newest - 1, newest - 1),
          catch: (cause) =>
            new WorktreeCheckoutCacheError({ detail: `could not backdate cached files: ${cause}` }),
        }),
      { concurrency: 8, discard: true },
    );
    // Changing the mtime changed the ctime, which the index records too.
    return yield* statEntries(root, paths);
  });

  /**
   * Writes `target` from the index at `source` with stat data from the files under `root`, and
   * returns what it read. "verify" trusts files only while they still match the index; "seal"
   * records the files' own stat data, as the cache's last word on them. Null when the index or
   * the files cannot be trusted.
   */
  const restate = Effect.fn("WorktreeCheckoutCache.restate")(function* (input: {
    readonly source: string;
    readonly target: string;
    readonly root: string;
    readonly mode: "verify" | "seal";
  }) {
    const parsed = parseIndex(yield* fileSystem.readFile(input.source));
    if (parsed === null) return null;
    const paths = parsed.entries.map((entry) => entry.path);
    const read = yield* statEntries(input.root, paths);
    const stats = input.mode === "seal" ? yield* backdateNewest(input.root, paths, read) : read;
    const restated = restatIndex(parsed, stats, { verify: input.mode === "verify" });
    if (restated === null) return null;
    const temporary = `${input.target}.t3-${NodeCrypto.randomUUID()}`;
    yield* Effect.uninterruptible(
      fileSystem
        .writeFile(temporary, restated)
        .pipe(Effect.andThen(fileSystem.rename(temporary, input.target))),
    );
    return { paths, stats };
  });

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

  // A smudge filter's output can depend on the environment and the network, as with Git LFS.
  const usesFilter = Effect.fn("WorktreeCheckoutCache.usesFilter")(function* (
    cwd: string,
    bucket: string,
    tree: string,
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
      if ((yield* run([...CACHE_INDEX_CONFIG, "read-tree", tree])) === null) return true;
      const files = yield* run(["ls-files", "-z"]);
      if (files === null) return true;
      const output = yield* run(["check-attr", "--cached", "--all", "-z", "--stdin"], files);
      return output === null || namesFilter(output);
    }).pipe(
      Effect.orElseSucceed(() => true),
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

  // Renamed first so nothing clones a half-deleted checkout; deleting a large one takes seconds.
  const discard = Effect.fn("WorktreeCheckoutCache.discard")(
    function* (target: string) {
      const trashed = `${target}.trash-${NodeCrypto.randomUUID()}`;
      yield* fileSystem.rename(target, trashed);
      yield* removeTree(trashed);
    },
    // Uninterruptible: deleting is not resumable, and a half-deleted folder must not be left named.
    (effect) => Effect.ignore(Effect.uninterruptible(effect)),
  );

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

  /**
   * Fills a worktree that holds only Git's `.git` file with one clone of `files`: the clone gets
   * the `.git` file, then replaces the worktree folder. On failure the worktree is as it was.
   */
  const cloneWhole = Effect.fn("WorktreeCheckoutCache.cloneWhole")(function* (
    volume: CheckoutCloner.VolumeCloner,
    files: string,
    worktreePath: string,
  ) {
    const copy = `${worktreePath}.cow-${NodeCrypto.randomUUID()}`;
    const gitFile = path.join(worktreePath, ".git");
    const gitFileContents = yield* fileSystem.readFile(gitFile);
    const removeCopy = volume.removeDirectory(copy).pipe(Effect.ignore);
    yield* volume.clone(files, copy).pipe(Effect.onError(() => removeCopy));
    // Written rather than moved: Btrfs renames nothing across subvolumes, and the clone is one.
    yield* fileSystem.writeFile(path.join(copy, ".git"), gitFileContents).pipe(
      Effect.andThen(fileSystem.remove(gitFile)),
      // A folder can be renamed over an empty one.
      Effect.andThen(fileSystem.rename(copy, worktreePath)),
      Effect.onError(() =>
        fileSystem
          .writeFile(gitFile, gitFileContents)
          .pipe(Effect.ignore, Effect.andThen(removeCopy)),
      ),
      Effect.uninterruptible,
    );
  });

  /**
   * Creates the worktree from the cache. False means nothing was created and the caller should
   * run `git worktree add`; any partial worktree has been removed again.
   */
  const create = Effect.fn("WorktreeCheckoutCache.create")(function* (input: {
    readonly cwd: string;
    readonly worktreePath: string;
    readonly refName: string;
    readonly checkoutWorkers: string;
    readonly lockReason?: string | undefined;
  }) {
    if (!(yield* gitSupported)) return false;
    const worktreePath = path.resolve(input.cwd, input.worktreePath);
    const requested = yield* describe(input.cwd, input.refName);
    if (requested === null) return false;
    const parent = path.dirname(worktreePath);
    yield* fileSystem.makeDirectory(parent, { recursive: true }).pipe(Effect.ignore);
    const root = yield* resolveCacheRoot(worktreePath, "read").pipe(
      Effect.orElseSucceed(() => null),
    );
    if (root === null) return false;
    const bucket = path.join(root, requested.repositoryKey);
    const entries = yield* listEntries(bucket);
    if (entries.length === 0) return false;
    const [bucketInfo, parentInfo] = yield* Effect.all([
      fileSystem.stat(bucket),
      fileSystem.stat(parent),
    ]).pipe(Effect.orElseSucceed(() => [null, null] as const));
    if (bucketInfo === null || parentInfo === null || bucketInfo.dev !== parentInfo.dev) {
      return false;
    }
    const volume = yield* volumeOf(parent);
    if (volume === undefined) return false;

    const populate = Effect.gen(function* () {
      // What Git checked out, which can differ from `requested` when a tag shares the branch name.
      const target = yield* describe(worktreePath, "HEAD");
      if (target === null || (yield* fileSystem.exists(target.indexHook))) return null;
      const worktreeFingerprint = yield* fingerprint(worktreePath, target.commonDir);
      if (worktreeFingerprint === null) return null;
      const compatible = entries.filter((entry) => entry.fingerprint === worktreeFingerprint);
      let base = compatible.find((entry) => entry.tree === target.tree);
      let changes: Effect.Success<ReturnType<typeof changedPaths>> = null;
      for (const entry of base === undefined ? compatible : []) {
        changes = yield* changedPaths(worktreePath, entry.tree, target.tree);
        if (changes !== null && !changes.attributes) {
          base = entry;
          break;
        }
      }
      if (base === undefined) return null;
      // A cached file changed after Git wrote it; never hand it out again.
      const reject = (entry: CacheEntry) =>
        Effect.logWarning("worktree checkout cache entry changed; discarding it", {
          directory: entry.directory,
        }).pipe(Effect.andThen(discard(entry.directory)), Effect.as(null));
      if (!(yield* directoriesUnchanged(base))) return yield* reject(base);
      yield* Effect.all([touch(base.directory), touch(bucket)], { discard: true });

      const files = path.join(base.directory, "files");
      if (volume.snapshots) yield* cloneWhole(volume, files, worktreePath);
      else {
        // The worktree folder already holds Git's `.git` file, so its entries are cloned one by one.
        yield* Effect.forEach(
          yield* fileSystem.readDirectory(files),
          (name) => volume.clone(path.join(files, name), path.join(worktreePath, name)),
          { discard: true },
        );
      }
      // Checked again: a file added during the clone would otherwise come along unnoticed.
      if (!(yield* directoriesUnchanged(base))) return yield* reject(base);
      // A tracked hooks folder only exists once the files do; Git would have run this hook.
      if (yield* fileSystem.exists(target.indexHook)) return null;
      const restated = yield* restate({
        source: path.join(base.directory, "index"),
        target: path.join(yield* gitDirOf(worktreePath), "index"),
        root: worktreePath,
        mode: "verify",
      });
      if (restated === null) return yield* reject(base);
      if (base.tree === target.tree || changes === null) return target;
      // On a case-insensitive volume an added path can land on a file the cached tree kept.
      const deleted = new Set(changes.deleted);
      const kept = restated.paths.filter((file) => !deleted.has(file));
      const names = new Set(kept.map((file) => foldCase(file)));
      // A new folder whose name differs only in case would keep the cached spelling.
      const keptFolders = parentDirectories(kept);
      for (const [index, file] of restated.paths.entries()) {
        if (restated.stats[index]?.kind === "directory" && !deleted.has(file))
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
      if (moved === null || (yield* fileSystem.exists(target.indexHook))) return null;
      return target;
    });
    const rollback = Effect.gen(function* () {
      const unlocked =
        !input.lockReason ||
        (yield* git("unlockRollback", input.cwd, ["worktree", "unlock", "--", worktreePath])) !==
          null;
      if (unlocked) {
        yield* CheckoutCloner.removeSubvolume(worktreePath).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        );
      }
      const removed = yield* git("rollback", input.cwd, [
        "worktree",
        "remove",
        "--force",
        "--",
        worktreePath,
      ]);
      if (removed === null) {
        yield* Effect.logWarning("could not remove a partially created worktree", { worktreePath });
      }
    });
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
    if (target === null) return false;

    // `git worktree add --no-checkout` skips this hook; a normal add runs it.
    const hook = yield* execute({
      operation: "GitVcsDriver.createWorktree.postCheckout",
      cwd: worktreePath,
      args: [
        "hook",
        "run",
        "--ignore-missing",
        "post-checkout",
        "--",
        NULL_OID,
        target.commit,
        "1",
      ],
      env: { LANGUAGE: "C" },
      allowNonZeroExit: true,
      timeoutMs: null,
    });
    if (hook.exitCode !== 0) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.createWorktree",
        command: "git worktree add",
        cwd: input.cwd,
        detail: "git worktree add failed: the post-checkout hook failed",
        exitCode: hook.exitCode,
        stderrLength: hook.stderr.length,
      });
    }
    return true;
  });

  const removeIfAbandoned = Effect.fn("WorktreeCheckoutCache.removeIfAbandoned")(
    function* (target: string, maxAgeMs: number) {
      const info = yield* fileSystem.stat(target);
      const modified = Option.getOrUndefined(info.mtime)?.getTime() ?? 0;
      if ((yield* Clock.currentTimeMillis) - modified > maxAgeMs) {
        yield* removeTree(target);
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
    if (!(yield* gitSupported)) return;
    const volume = yield* volumeOf(path.dirname(worktreePath));
    if (volume === undefined) return;
    const target = yield* describe(worktreePath, "HEAD");
    if (target === null) return;
    const entryFingerprint = yield* fingerprint(worktreePath, target.commonDir);
    if (entryFingerprint === null) return;
    const entryName = `${target.tree}-${entryFingerprint}`;
    const root = yield* resolveCacheRoot(worktreePath, "write");
    if (root === null) return;
    const bucket = path.join(root, target.repositoryKey);
    yield* fileSystem.makeDirectory(bucket, { recursive: true });
    const [bucketInfo, parentInfo] = yield* Effect.all([
      fileSystem.stat(bucket),
      fileSystem.stat(path.dirname(worktreePath)),
    ]);
    if (bucketInfo.dev !== parentInfo.dev) return;
    const entries = yield* listEntries(bucket);
    const compatible = entries.filter((entry) => entry.fingerprint === entryFingerprint);
    if (compatible.some((entry) => entry.tree === target.tree)) return;
    // Skip when a cached checkout is close enough to move forward cheaply.
    let base: CacheEntry | undefined;
    for (const entry of compatible) {
      const changes = yield* changedPaths(worktreePath, entry.tree, target.tree);
      if (changes === null || changes.attributes) continue;
      if (changes.count < REBUILD_AFTER_CHANGED_FILES) return;
      base ??= entry;
    }
    if (yield* usesFilter(worktreePath, bucket, target.tree)) return;

    for (const name of yield* fileSystem.readDirectory(bucket)) {
      if (!ENTRY_NAME.test(name)) {
        const leftover = path.join(bucket, name);
        yield* removeIfAbandoned(
          leftover,
          name.includes(".trash-") ? ABANDONED_TRASH_MS : ABANDONED_STAGING_MS,
        );
      }
    }
    const staging = path.join(bucket, `.staging-${NodeCrypto.randomUUID()}`);
    const stagingFiles = path.join(staging, "files");
    const stagingIndex = path.join(staging, "index");
    yield* fileSystem.makeDirectory(staging);
    const withIndex = (args: ReadonlyArray<string>) =>
      git(
        "build",
        worktreePath,
        [
          ...CACHE_INDEX_CONFIG,
          "-c",
          `checkout.workers=${checkoutWorkers}`,
          `--work-tree=${stagingFiles}`,
          ...args,
        ],
        {
          GIT_INDEX_FILE: stagingIndex,
        },
      );

    yield* Effect.gen(function* () {
      let built = false;
      if (base !== undefined && (yield* directoriesUnchanged(base))) {
        const from = base;
        built = yield* Effect.gen(function* () {
          yield* Effect.uninterruptible(
            volume.clone(path.join(from.directory, "files"), stagingFiles),
          );
          if (!(yield* directoriesUnchanged(from))) return false;
          const restated = yield* restate({
            source: path.join(from.directory, "index"),
            target: stagingIndex,
            root: stagingFiles,
            mode: "verify",
          });
          if (restated === null) return false;
          return (yield* withIndex(["read-tree", "-m", "-u", from.tree, target.tree])) !== null;
        }).pipe(Effect.orElseSucceed(() => false));
        if (!built) {
          yield* volume.removeDirectory(stagingFiles).pipe(Effect.ignore);
          yield* fileSystem.remove(stagingIndex).pipe(Effect.ignore);
        }
      }
      if (!built) {
        yield* volume.makeDirectory(stagingFiles);
        if ((yield* withIndex(["read-tree", "--reset", "-u", target.tree])) === null) {
          return yield* new WorktreeCheckoutCacheError({ detail: "git read-tree failed" });
        }
      }
      // Record the files' own stat data; Git leaves racily written entries for a later re-read.
      const recorded = yield* restate({
        source: stagingIndex,
        target: stagingIndex,
        root: stagingFiles,
        mode: "seal",
      });
      if (recorded === null) {
        return yield* new WorktreeCheckoutCacheError({
          detail: "the cache index has an unsupported format or colliding paths",
        });
      }
      yield* recordDirectories(staging, recorded);
      if (generation !== generationAtStart) {
        return yield* new WorktreeCheckoutCacheError({ detail: "the cache was cleared" });
      }
      yield* Effect.uninterruptible(fileSystem.rename(staging, path.join(bucket, entryName)));
    }).pipe(Effect.onError(() => discard(staging)));

    yield* touch(bucket);
    yield* Effect.forEach(
      (yield* listEntries(bucket)).slice(KEEP_PER_REPOSITORY),
      (entry) => discard(entry.directory),
      { discard: true },
    );
    const now = yield* Clock.currentTimeMillis;
    for (const name of yield* fileSystem.readDirectory(root)) {
      const other = path.join(root, name);
      if (other === bucket || name === ROOTS_FILE || name.startsWith(OWNER_PREFIX)) continue;
      if (name.includes(".trash-")) {
        yield* removeIfAbandoned(other, ABANDONED_TRASH_MS);
        continue;
      }
      const info = yield* fileSystem.stat(other).pipe(Effect.option);
      const used = info.pipe(
        Option.flatMap((value) => value.mtime),
        Option.map((date) => date.getTime()),
      );
      if (Option.isSome(used) && now - used.value > UNUSED_REPOSITORY_MS) {
        yield* discard(other);
      }
    }
  });

  /** Caches the worktree's checkout in the background, so the next worktree can clone it. */
  const schedule = (worktreePath: string, generationAtStart: number, checkoutWorkers: string) =>
    Effect.suspend(() => {
      if (pendingBuilds.has(worktreePath)) return Effect.void;
      pendingBuilds.add(worktreePath);
      return build(worktreePath, generationAtStart, checkoutWorkers).pipe(
        builds.withPermits(1),
        Effect.ignoreCause({ log: true }),
        Effect.ensuring(Effect.sync(() => pendingBuilds.delete(worktreePath))),
        Effect.forkIn(scope),
        Effect.asVoid,
      );
    });

  /** Deletes every cached checkout in the background; builds already running are dropped. */
  const clear = Effect.suspend(() => {
    generation++;
    return Effect.gen(function* () {
      const primaryReal = yield* existingOwnedPrimaryRoot;
      if (primaryReal !== null) {
        const roots = yield* readRootsFrom(primaryReal);
        yield* Effect.forEach(
          roots,
          (root) =>
            ownsRoot(root).pipe(Effect.flatMap((owned) => (owned ? discard(root) : Effect.void))),
          { discard: true },
        );
        if (yield* ownsPrimaryRoot(primaryReal)) {
          yield* discard(primaryReal);
        }
        if (claimedPrimaryRoot === primaryReal) claimedPrimaryRoot = null;
      }
    }).pipe(builds.withPermits(1), Effect.forkIn(scope), Effect.asVoid);
  });

  /** Pass to `schedule` from before a checkout starts. */
  const currentGeneration = Effect.sync(() => generation);

  return { create, build, schedule, clear, currentGeneration };
});
