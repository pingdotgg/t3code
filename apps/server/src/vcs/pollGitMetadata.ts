import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

// Matches Git's SYMREF_MAXDEPTH so symbolic-ref chains terminate cleanly.
const MAX_SYMBOLIC_REF_DEPTH = 5;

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

    const readOptionalFile = (file: string) =>
      fs.readFileString(file).pipe(
        Effect.result,
        Effect.map((result) => {
          if (Result.isSuccess(result)) return { ok: true as const, content: result.success };
          return result.failure.reason._tag === "NotFound"
            ? { ok: true as const, content: null }
            : { ok: false as const, content: null };
        }),
      );

    // A soft reset or ref move can unlink HEAD.lock between ticks without changing
    // HEAD or index; sampling the symbolic ref target also covers reflog-disabled repos.
    const baseStamps = (
      entry === "HEAD" ? ["HEAD", "index", "ORIG_HEAD", "logs/HEAD"] : [entry]
    ).map((name) => statStamp(path.join(directory, name)));

    let cachedHeadStamp: string | null | undefined;
    let cachedCommonDir: string | undefined;
    let cachedRefPaths: ReadonlyArray<string> = [];
    // Intermediate symbolic refs (everything before the final target) so retargeting an alias refreshes the chain.
    let cachedIntermediateCount = 0;
    let cachedIntermediateStamps: string | undefined;

    const resolveSymbolicRefPaths = Effect.gen(function* () {
      let commonDir = cachedCommonDir;
      const visited: Array<string> = [];
      const seen = new Set<string>();
      let currentFile = path.join(directory, "HEAD");

      for (let depth = 0; depth < MAX_SYMBOLIC_REF_DEPTH; depth++) {
        const read = yield* readOptionalFile(currentFile);
        if (!read.ok) return { ok: false as const, paths: [] as ReadonlyArray<string>, hops: 0 };
        if (read.content === null) break;
        const trimmed = read.content.trim();
        if (!trimmed.startsWith("ref:")) break;
        const target = trimmed.slice(4).trim();
        if (target.length === 0 || path.isAbsolute(target)) break;

        if (commonDir === undefined) {
          const commonRead = yield* readOptionalFile(path.join(directory, "commondir"));
          if (!commonRead.ok) {
            return { ok: false as const, paths: [] as ReadonlyArray<string>, hops: 0 };
          }
          commonDir = commonRead.content?.trim()
            ? path.resolve(directory, commonRead.content.trim())
            : directory;
        }

        const resolvedTarget = path.resolve(commonDir, target);
        const relativeTarget = path.relative(commonDir, resolvedTarget);
        if (
          relativeTarget === "" ||
          relativeTarget.startsWith("..") ||
          path.isAbsolute(relativeTarget) ||
          seen.has(resolvedTarget)
        ) {
          break;
        }
        seen.add(resolvedTarget);
        visited.push(resolvedTarget);
        currentFile = resolvedTarget;
      }

      if (commonDir !== undefined) cachedCommonDir = commonDir;
      const paths =
        visited.length > 0 && commonDir !== undefined
          ? [...visited, path.join(commonDir, "packed-refs")]
          : [];
      return { ok: true as const, paths, hops: Math.max(0, visited.length - 1) };
    });

    const sample = Effect.gen(function* () {
      const values = yield* Effect.all(baseStamps);
      if (values[0] === null && !(yield* fs.exists(directory))) return null;
      if (followSymbolicRef) {
        const headStamp = values[0] ?? null;
        let refValues =
          cachedRefPaths.length > 0 ? yield* Effect.forEach(cachedRefPaths, statStamp) : [];
        const intermediateStamps =
          cachedIntermediateCount > 0
            ? refValues.slice(0, cachedIntermediateCount).join("|")
            : undefined;
        const chainChanged =
          headStamp !== cachedHeadStamp ||
          (cachedIntermediateCount > 0 && intermediateStamps !== cachedIntermediateStamps);

        if (chainChanged) {
          if (headStamp === null) {
            cachedHeadStamp = null;
            cachedRefPaths = [];
            cachedIntermediateCount = 0;
            cachedIntermediateStamps = undefined;
            refValues = [];
          } else {
            const resolved = yield* resolveSymbolicRefPaths;
            if (resolved.ok) {
              cachedHeadStamp = headStamp;
              cachedRefPaths = resolved.paths;
              cachedIntermediateCount = resolved.hops;
              refValues =
                cachedRefPaths.length > 0 ? yield* Effect.forEach(cachedRefPaths, statStamp) : [];
              cachedIntermediateStamps =
                cachedIntermediateCount > 0
                  ? refValues.slice(0, cachedIntermediateCount).join("|")
                  : undefined;
            }
          }
        }
        if (refValues.length > 0) {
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
          return Effect.sync(onReady).pipe(Effect.as(stamp));
        }
        return Effect.succeed(stamp);
      }),
      // When HEAD's git directory is removed after baseline, emit one final update before ending.
      (stamps) =>
        entry === "HEAD"
          ? Stream.takeUntil(stamps, (stamp) => stamp === null)
          : Stream.takeWhile(stamps, (stamp) => stamp !== null),
      Stream.drop(1),
      Stream.map((): FileSystem.WatchEvent => ({ _tag: "Update", path: entry })),
    );
  });
}
