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
    const git = (args: readonly string[], index?: string) =>
      execute({
        operation,
        cwd,
        args: index ? [...privateIndexConfig, "-c", "core.hooksPath=/dev/null", ...args] : args,
        ...(index === undefined ? {} : { env: { GIT_INDEX_FILE: index } }),
      });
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
    const publish = (created: string | undefined) =>
      withIndexLock(
        fs,
        index,
        Effect.gen(function* () {
          const head = (yield* git(["rev-parse", "--verify", "HEAD"])).stdout.trim();
          let pendingTree: string | undefined;
          if (created === undefined) {
            // Hook output can truncate the commit summary. Publish only if HEAD has the pending tree.
            const tree = (yield* git(["rev-parse", `${head}^{tree}`])).stdout.trim();
            pendingTree = (yield* git(["write-tree"], pending)).stdout.trim();
            if (pendingTree !== tree) return true;
          } else if (created !== head) return true;
          // A tree comparison alone would miss conflict stages and index flags.
          const currentHash = (yield* fs.exists(index)) ? yield* fingerprint(index) : undefined;
          if (currentHash !== originalHash) {
            if (currentHash === undefined) return true;
            // A two-tree merge carries disjoint staged changes forward and refuses overlapping ones.
            const base = (yield* git(["write-tree"], original)).stdout.trim();
            pendingTree ??= (yield* git(["write-tree"], pending)).stdout.trim();
            yield* copyIndexFile(fs, index, pending);
            yield* git(["read-tree", "-i", "-m", base, pendingTree], pending);
          }
          yield* fs.rename(pending, index).pipe(Effect.uninterruptible);
          return false;
        }),
      ).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("committed, but could not sync the Git index", { cause }).pipe(
            Effect.as(true),
          ),
        ),
      );
    return { env: { GIT_INDEX_FILE: pending }, publish };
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
