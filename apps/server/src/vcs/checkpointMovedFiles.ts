// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's file info has no nanoseconds.
import * as NodeFSP from "node:fs/promises";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import { unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";

import type { VcsError } from "@t3tools/contracts/vcs";

/**
 * Which files on disk a checkpoint recorded, wherever a turn moved them: a tree has only names, an
 * index each file's identity. Captures link theirs here, beside the worktree's own. A restore that
 * needs them, or the limit below, replaces the links with a log of the files that left their path.
 */
const DIRECTORY = "t3-moved-files";
const LOG = "log";
const SNAPSHOT_PATTERN = /^index\.(\d+)\.([0-9a-f]+)$/;
// Each link keeps an index of about 120 bytes per file on disk. Fewer would start Git more often.
const MAX_SNAPSHOTS = 16;
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const operation = "GitVcsDriver.checkpoints.movedFiles";

type StreamLines = (
  operation: string,
  cwd: string,
  args: ReadonlyArray<string>,
  onLine: (line: string) => void,
  env?: NodeJS.ProcessEnv,
) => Effect.Effect<unknown, VcsError>;

export const make = (
  streamLines: StreamLines,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  hostPlatform: NodeJS.Platform,
) => {
  const mutex = Semaphore.makeUnsafe(1);
  let lastAt = 0;
  const quoted = ["-c", "core.quotePath=true"];
  const locate = (indexPath: string) => path.join(path.dirname(indexPath), DIRECTORY);

  // As an index names a file: 32-bit numbers, and on Windows only the creation time, as ctime.
  const identify = (file: string) =>
    Effect.promise(() =>
      NodeFSP.lstat(file, { bigint: true }).then(
        ({ dev, ino, birthtimeNs }) => ({
          id:
            hostPlatform === "win32"
              ? `${birthtimeNs}`
              : `${BigInt.asUintN(32, dev)}:${BigInt.asUintN(32, ino)}`,
          birthtimeNs,
        }),
        () => null,
      ),
    );

  const readSnapshots = (directory: string) =>
    fileSystem.readDirectory(directory).pipe(
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
      Effect.map((entries) =>
        entries
          .flatMap((name) => {
            const [, at, oid] = SNAPSHOT_PATTERN.exec(name) ?? [];
            return at === undefined || oid === undefined ? [] : [{ name, at: Number(at), oid }];
          })
          .toSorted((left, right) => left.at - right.at),
      ),
    );

  /** Links an index that matches `oid`, a tree or commit. The link costs no copy. */
  const remember = Effect.fn("GitVcsDriver.checkpoints.rememberFiles")(
    function* (input: {
      readonly indexPath: string;
      readonly source: string;
      readonly oid: string;
    }) {
      const directory = locate(input.indexPath);
      // Strictly rising, since the names order the snapshots.
      const at = (lastAt = Math.max(yield* Clock.currentTimeMillis, lastAt + 1));
      const link = fileSystem.link(input.source, path.join(directory, `index.${at}.${input.oid}`));
      yield* link.pipe(
        Effect.catchReason("PlatformError", "NotFound", () =>
          fileSystem.makeDirectory(directory, { recursive: true }).pipe(Effect.andThen(link)),
        ),
      );
    },
    (effect) => Effect.ignore(effect),
  );

  /** Logs what moved between two snapshots: files gone from their path, and older ones under a new. */
  const logMoves = Effect.fnUntraced(function* (
    cwd: string,
    directory: string,
    from: { readonly name: string; readonly at: number; readonly oid: string },
    to: string,
  ) {
    const gone = new Set<string>();
    const added: string[] = [];
    yield* streamLines(
      operation,
      cwd,
      [
        ...quoted,
        "-c",
        "diff.relative=false",
        "diff-tree",
        "-r",
        "--no-renames",
        "--name-status",
        "--diff-filter=AD",
        from.oid,
        to,
      ],
      (line) => {
        if (line.startsWith("D\t")) gone.add(line.slice(2));
        if (line.startsWith("A\t")) added.push(line.slice(2));
      },
    );
    const moved = new Set<string>();
    if (added.length > 0) {
      let topLevel = "";
      yield* streamLines(operation, cwd, ["rev-parse", "--show-toplevel"], (line) => {
        topLevel ||= line;
      });
      yield* Effect.forEach(
        added,
        (entry) =>
          identify(path.join(topLevel, unquoteGitPatchPath(entry))).pipe(
            Effect.map((file) => {
              if (file !== null && file.birthtimeNs < BigInt(from.at) * 1_000_000n)
                moved.add(file.id);
            }),
          ),
        { concurrency: 32, discard: true },
      );
    }
    // Only a turn that moved or deleted a recorded file pays for reading the whole index.
    if (gone.size === 0 && moved.size === 0) return;
    const lines: string[] = [];
    let entry = "";
    let changedAt = "";
    yield* streamLines(
      operation,
      cwd,
      [...quoted, "ls-files", "--stage", "--debug", "--full-name", "--", ":/"],
      (line) => {
        const staged = /^\d+ [0-9a-f]+ \d\t(.*)$/.exec(line);
        if (staged !== null) entry = staged[1]!;
        const ctime = /^ {2}ctime: (\d+):(\d+)$/.exec(line);
        if (ctime !== null) changedAt = `${BigInt(ctime[1]!) * 1_000_000_000n + BigInt(ctime[2]!)}`;
        const inode = /^ {2}dev: (\d+)\tino: (\d+)$/.exec(line);
        if (inode === null) return;
        const id = hostPlatform === "win32" ? changedAt : `${inode[1]}:${inode[2]}`;
        if (gone.has(entry) || moved.has(id)) lines.push(`${id}\t${changedAt}\t${entry}\n`);
      },
      { GIT_INDEX_FILE: path.join(directory, from.name) },
    );
    yield* fileSystem.writeFileString(path.join(directory, LOG), lines.join(""), { flag: "a" });
  });

  /** Replaces every snapshot but the newest with what moved after it. */
  const settle = Effect.fn(operation)(function* (cwd: string, indexPath: string) {
    const directory = locate(indexPath);
    const snapshots = yield* readSnapshots(directory);
    for (const [index, from] of snapshots.entries()) {
      const to = snapshots[index + 1];
      if (to === undefined) return;
      // An old commit can be gone from the repository; its snapshot would then stay forever.
      const log =
        from.oid === to.oid
          ? Effect.void
          : logMoves(cwd, directory, from, to.oid).pipe(Effect.ignore);
      // Interrupted between two, it goes on at the next capture.
      yield* log.pipe(
        Effect.andThen(fileSystem.remove(path.join(directory, from.name), { force: true })),
        Effect.ignore,
        Effect.uninterruptible,
      );
    }
  }, mutex.withPermits(1));

  /** Settles once the snapshots reach their limit, so an ordinary turn starts no Git for them. */
  const settleAtLimit = Effect.fnUntraced(
    function* (cwd: string, indexPath: string) {
      const directory = locate(indexPath);
      const snapshots = yield* readSnapshots(directory);
      const newest = snapshots.at(-1);
      if (newest === undefined || snapshots.length < 3) return;
      const { size } = yield* fileSystem.stat(path.join(directory, newest.name));
      if (
        snapshots.length >= MAX_SNAPSHOTS ||
        Number(size) * snapshots.length > MAX_SNAPSHOT_BYTES
      ) {
        yield* settle(cwd, indexPath);
      }
    },
    (effect) => Effect.ignore(effect),
  );

  /**
   * Whether a file is one that an index had under a name in `names`, quoted as Git does. Later
   * edits do not matter: the restore brings that name back.
   */
  const readRecorded = Effect.fnUntraced(function* (
    cwd: string,
    indexPath: string,
    names: ReadonlySet<string>,
  ) {
    yield* settle(cwd, indexPath);
    const log = yield* fileSystem
      .readFileString(path.join(locate(indexPath), LOG))
      .pipe(Effect.orElseSucceed(() => ""));
    const changedAt = new Map<string, bigint>();
    for (const line of log.split("\n")) {
      const [id = "", at = "", name = ""] = line.split("\t");
      if (!names.has(name)) continue;
      if (BigInt(at) > (changedAt.get(id) ?? -1n)) changedAt.set(id, BigInt(at));
    }
    return (file: string) =>
      identify(file).pipe(
        Effect.map((found) => {
          const at = found === null ? undefined : changedAt.get(found.id);
          if (found === null || at === undefined) return false;
          // An inode is used again after its file is gone. That file's entry is from before this
          // one was made. Some builds of Git keep whole seconds only.
          const madeAt =
            at % 1_000_000_000n === 0n
              ? found.birthtimeNs - (found.birthtimeNs % 1_000_000_000n)
              : found.birthtimeNs;
          return at >= madeAt;
        }),
      );
  });

  return { remember, settleAtLimit, readRecorded };
};
