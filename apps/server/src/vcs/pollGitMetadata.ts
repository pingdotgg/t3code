import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";

// On macOS closing an fs.watch directory handle can block the entire server in
// uv__fsevents_close. Only sample the files that can invalidate this subscription.
export function pollGitMetadata(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  directory: string,
  entry: ".git" | "HEAD" | "tables.list",
  onReady: () => void,
  // Reftable repositories keep a placeholder HEAD whose target path runs through a regular file.
  followSymbolicRef = entry === "HEAD",
) {
  return Stream.suspend(() => {
    const statStamp = (file: string) =>
      fs.stat(file).pipe(
        Effect.map(
          (info) =>
            `${info.ino.valueOrUndefined}:${info.mtime.valueOrUndefined?.getTime()}:${info.size}`,
        ),
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
      );

    // A soft reset or ref move can unlink HEAD.lock between ticks without changing
    // HEAD or index; sampling the symbolic ref target also covers reflog-disabled repos.
    const baseStamps = (
      entry === "HEAD" ? ["HEAD", "index", "ORIG_HEAD", "logs/HEAD"] : [entry]
    ).map((name) => statStamp(path.join(directory, name)));

    let cachedHeadStamp: string | null | undefined;
    let cachedCommonDir: string | undefined;
    let cachedRefPaths: ReadonlyArray<string> = [];

    const resolveSymbolicRefPaths = Effect.gen(function* () {
      const rawHead = yield* fs
        .readFileString(path.join(directory, "HEAD"))
        .pipe(Effect.orElseSucceed(() => ""));
      const trimmed = rawHead.trim();
      if (!trimmed.startsWith("ref:")) return [];
      const target = trimmed.slice(4).trim();
      if (target.length === 0 || path.isAbsolute(target)) return [];
      if (cachedCommonDir === undefined) {
        const common = yield* fs
          .readFileString(path.join(directory, "commondir"))
          .pipe(Effect.orElseSucceed(() => ""));
        cachedCommonDir = common.trim() ? path.resolve(directory, common.trim()) : directory;
      }
      const resolvedTarget = path.resolve(cachedCommonDir, target);
      const relativeTarget = path.relative(cachedCommonDir, resolvedTarget);
      if (
        relativeTarget === "" ||
        relativeTarget.startsWith("..") ||
        path.isAbsolute(relativeTarget)
      ) {
        return [];
      }
      return [resolvedTarget, path.join(cachedCommonDir, "packed-refs")];
    });

    const sample = Effect.gen(function* () {
      const values = yield* Effect.all(baseStamps);
      if (values[0] === null && !(yield* fs.exists(directory))) return null;
      if (followSymbolicRef) {
        const headStamp = values[0] ?? null;
        if (headStamp !== cachedHeadStamp) {
          cachedHeadStamp = headStamp;
          cachedRefPaths = headStamp === null ? [] : yield* resolveSymbolicRefPaths;
        }
        if (cachedRefPaths.length > 0) {
          const refValues = yield* Effect.forEach(cachedRefPaths, statStamp);
          return [...values, ...refValues].join("|");
        }
      }
      return values.join("|");
    });

    return Stream.tick("1 second").pipe(
      Stream.mapEffect(() => sample),
      Stream.changes,
      Stream.zipWithIndex,
      // Establish a baseline before the initial branch read so a checkout cannot be missed.
      Stream.mapEffect(([stamp, index]) => {
        if (index === 0) {
          if (stamp === null) {
            return Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "FileSystem",
                method: "watch",
                pathOrDescriptor: directory,
              }),
            );
          }
          onReady();
        }
        return Effect.succeed(stamp);
      }),
      Stream.takeWhile((stamp) => stamp !== null),
      Stream.drop(1),
      Stream.map((): FileSystem.WatchEvent => ({ _tag: "Update", path: entry })),
    );
  });
}
