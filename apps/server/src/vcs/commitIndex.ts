import { GitCommandError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import type * as GitVcsDriver from "./GitVcsDriver.ts";

export const privateIndexConfig = [
  "-c",
  "core.splitIndex=false",
  "-c",
  "splitIndex.sharedIndexExpire=never",
] as const;

// Keep Git's racy-clean check conservative for files last written in the index's own second.
export const copyIndexFile = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  from: string,
  to: string,
) {
  const { mtime } = yield* fs.stat(from);
  yield* fs.copyFile(from, to);
  const time = Option.match(mtime, {
    onNone: () => 0,
    onSome: (at) => Math.max(0, Math.floor(at.getTime() / 1000)),
  });
  yield* fs.utimes(to, time, time);
});

export const withIndexLock = <A, E, R>(
  fs: FileSystem.FileSystem,
  index: string,
  use: Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    fs.writeFile(`${index}.lock`, new Uint8Array(), { flag: "wx" }),
    () => use,
    () => fs.remove(`${index}.lock`).pipe(Effect.ignore({ log: "Debug" })),
  );

// Commit-all runs hooks against a private index. A rejected commit has nothing to roll back,
// and another git add can succeed while a hook runs.
export const prepareCommitAllIndex = Effect.fn("GitVcsDriver.commit.prepareIndex")(
  function* (
    cwd: string,
    execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
    fs: FileSystem.FileSystem,
    path: Path.Path,
  ) {
    const operation = "GitVcsDriver.commit.prepareIndex";
    const git = (
      args: readonly string[],
      index?: string,
      options?: { readonly stdin?: string; readonly maxOutputBytes?: number },
    ) =>
      execute({
        operation,
        cwd,
        args: index ? [...privateIndexConfig, ...args] : args,
        ...(index === undefined ? {} : { env: { GIT_INDEX_FILE: index } }),
        ...options,
      });
    // Each path maps to its NUL-terminated `ls-files --stage` records, one per conflict stage.
    const readEntries = (file: string) =>
      git(["ls-files", "--stage", "-z", "--full-name", "--", ":(top)"], file, {
        maxOutputBytes: Number.POSITIVE_INFINITY,
      }).pipe(
        Effect.map(({ stdout }) => {
          const entries = new Map<string, string>();
          for (const record of stdout.split("\0")) {
            const tab = record.indexOf("\t");
            if (tab < 0) continue;
            const file = record.slice(tab + 1);
            entries.set(file, `${entries.get(file) ?? ""}${record}\0`);
          }
          return entries;
        }),
      );
    const location = (yield* git(["rev-parse", "--git-path", "index"])).stdout.replace(/\n$/, "");
    const link = path.resolve(yield* fs.realPath(cwd), location);
    const index = yield* fs.realPath(link).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(link),
      ),
    );
    const directory = yield* fs.makeTempDirectoryScoped({
      directory: path.dirname(index),
      prefix: "t3code-commit-index-",
    });
    const original = path.join(directory, "original");
    const pending = path.join(directory, "index");
    const fingerprint = (file: string) =>
      git(["hash-object", "--no-filters", "--", file]).pipe(
        Effect.map(({ stdout }) => stdout.trim()),
      );
    const originalHash = yield* withIndexLock(
      fs,
      index,
      Effect.gen(function* () {
        if (!(yield* fs.exists(index))) return undefined;
        yield* copyIndexFile(fs, index, original);
        const hash = yield* fingerprint(original);
        // Another writer can expire a split index's shared base while the commit hooks run.
        yield* git(["update-index", "--no-split-index"], original);
        return hash;
      }),
    );
    if (originalHash !== undefined) yield* copyIndexFile(fs, original, pending);
    // Carry paths another writer staged while the hooks ran; their version wins over ours.
    const carryConcurrentStaging = Effect.gen(function* () {
      // A tree comparison alone would miss conflict stages and index flags.
      const currentHash = (yield* fs.exists(index)) ? yield* fingerprint(index) : undefined;
      if (currentHash === undefined || currentHash === originalHash) return false;
      // Compare entries, not trees: write-tree fails on conflict stages and drops
      // intent-to-add entries.
      const before = yield* readEntries(original);
      const after = yield* readEntries(pending);
      const current = yield* readEntries(index);
      let skipped = false;
      let carried = "";
      for (const file of new Set([...before.keys(), ...current.keys()])) {
        const theirs = current.get(file);
        const ours = after.get(file);
        if (theirs === before.get(file) || theirs === ours) continue;
        // Output is decoded as UTF-8; a path that did not survive cannot be written back.
        if (file.includes("\uFFFD")) {
          skipped = true;
          continue;
        }
        // Mode 0 removes every stage of the path; its object id is ignored.
        if (ours !== undefined) carried += `0 ${ours.split(" ")[1]}\t${file}\0`;
        if (theirs !== undefined) carried += theirs;
      }
      if (carried.length > 0) {
        yield* git(["update-index", "-z", "--add", "--index-info"], pending, { stdin: carried });
      }
      return skipped;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("committed, but could not keep concurrent staging", { cause }).pipe(
          Effect.as(true),
        ),
      ),
    );
    // Like git commit, always leave the committed index in place; otherwise it undoes the commit.
    const publish = withIndexLock(
      fs,
      index,
      Effect.gen(function* () {
        const carryFailed = yield* carryConcurrentStaging;
        yield* fs.rename(pending, index).pipe(Effect.uninterruptible);
        return carryFailed;
      }),
    ).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("committed, but could not sync the Git index", { cause }).pipe(
          Effect.as(true),
        ),
      ),
    );
    const readHead = git(["rev-parse", "--verify", "--quiet", "HEAD"]).pipe(
      Effect.map(({ stdout }) => stdout.trim()),
      Effect.orElseSucceed(() => ""),
    );
    // git commit can fail after recording the commit, e.g. when a post-commit hook times out.
    // Publish only when HEAD moved to the private index's tree.
    const publishIfCommitted = Effect.fn("GitVcsDriver.commit.publishIfCommitted")(
      function* (headBefore: string) {
        const head = yield* readHead;
        if (head === headBefore) return;
        const tree = (yield* git(["rev-parse", `${head}^{tree}`])).stdout.trim();
        const pendingTree = (yield* git(["write-tree"], pending)).stdout.trim();
        if (tree === pendingTree) yield* publish;
      },
      (effect) => Effect.ignore(effect),
    );
    return { env: { GIT_INDEX_FILE: pending }, readHead, publish, publishIfCommitted };
  },
  (effect, cwd) =>
    effect.pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new GitCommandError({
            operation: "GitVcsDriver.commit.prepareIndex",
            command: "git commit",
            cwd,
            detail: "Could not prepare the Git index for the commit.",
            cause,
          }),
      }),
    ),
);
