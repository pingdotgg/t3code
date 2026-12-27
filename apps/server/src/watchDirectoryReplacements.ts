// oxlint-disable effecttsgo/node-builtin-import -- parent watches need native filename filtering and path resolution.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as WatchWorker from "./process/WatchWorker.ts";

interface DirectoryWatchHandle {
  on(event: "error", listener: (error: unknown) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  /** For a watch that does not register at once: resolves when it has, rejects when it cannot. */
  readonly ready?: Promise<void>;
  close(): void | Promise<void>;
}

interface DirectoryWatchBackendService {
  readonly watch: (
    directory: string,
    listener: (event: string, filename: string | null) => void,
  ) => DirectoryWatchHandle;
  readonly statIdentity: (path: string) => Effect.Effect<string | null>;
  readonly realPath: (entry: string) => Effect.Effect<string, NodeJS.ErrnoException>;
}

const defaultStatIdentity = (path: string) =>
  Effect.promise(() =>
    NodeFS.promises.stat(path, { bigint: true }).then(
      (info) => `${info.dev}:${info.ino}:${info.birthtimeNs}`,
      () => null,
    ),
  );

// Node's JS realpath can collapse `..` before resolving a symlink in the preceding segment.
const defaultRealPath = (entry: string) =>
  Effect.callback<string, NodeJS.ErrnoException>((resume) => {
    NodeFS.realpath.native(entry, (error, resolved) => {
      resume(error ? Effect.fail(error) : Effect.succeed(resolved));
    });
  });

export const DirectoryWatchBackend = Context.Reference<DirectoryWatchBackendService>(
  "t3/watchDirectoryReplacements/DirectoryWatchBackend",
  {
    defaultValue: () => ({
      watch: (directory, listener) =>
        HostProcess.Platform.defaultValue() === "win32"
          ? WatchWorker.watch(directory, {}, listener)
          : NodeFS.watch(directory, listener),
      statIdentity: defaultStatIdentity,
      realPath: defaultRealPath,
    }),
  },
);

// Only a watch on the worker thread has something to wait for; the others must not lose a turn.
const settled = <E = never>(
  wait: () => void | Promise<void>,
  onError?: (cause: unknown) => E,
): Effect.Effect<void, E> =>
  Effect.suspend(() => {
    const pending = wait();
    if (!pending) return Effect.void;
    return onError
      ? Effect.tryPromise({ try: () => pending, catch: onError })
      : Effect.promise(() => pending);
  });

/** Buffer parent events before opening the child watch so a replacement cannot strand it. */
export const watchDirectoryReplacements = <R>(
  watchParent: (ready: Deferred.Deferred<void>) => Stream.Stream<unknown, unknown>,
  watchChild: Stream.Stream<void, never, R>,
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const replacements = yield* watchParent(ready).pipe(
        Stream.ignoreCause({ log: true }),
        Stream.ensuring(Deferred.succeed(ready, undefined)),
        Stream.toQueue({ capacity: 1, strategy: "sliding" }),
      );
      yield* Deferred.await(ready);

      return Stream.make(watchChild).pipe(
        Stream.concat(Stream.fromQueue(replacements).pipe(Stream.as(watchChild))),
        Stream.switchMap((events) => events),
      );
    }),
  );

/** Watch the parent for changes to the entry at `path`, which a watch on `path` itself misses. */
export const watchDirectoryEntry = (path: string, ready: Deferred.Deferred<void>) => {
  const directory = NodePath.dirname(path);
  const name = NodePath.basename(path);
  const watchError = (cause: unknown) =>
    PlatformError.systemError({
      _tag: "Unknown",
      module: "FileSystem",
      method: "watch",
      pathOrDescriptor: directory,
      cause,
    });
  return Stream.unwrap(
    Effect.gen(function* () {
      const backend = yield* DirectoryWatchBackend;
      // Windows reports changes to the folder for writes inside it. Collapse bursts while
      // a slow stat is in flight, but always report an event with no filename, or one that
      // arrives before the first identity: that stat may already describe the replacement.
      const changes = yield* Queue.sliding<void, PlatformError.PlatformError | Cause.Done>(1);
      let force = false;
      let watched: string | null | undefined;
      yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            const watcher = backend.watch(directory, (_, filename) => {
              if (filename !== null && filename !== name) return;
              if (filename === null || watched === undefined) force = true;
              Queue.offerUnsafe(changes, undefined);
            });
            watcher.on("error", (error) =>
              Queue.failCauseUnsafe(changes, Cause.fail(watchError(error))),
            );
            watcher.on("close", () => Queue.endUnsafe(changes));
            return watcher;
          },
          catch: watchError,
        }),
        (watcher) => settled(() => watcher.close()),
      ).pipe(Effect.tap((watcher) => settled(() => watcher.ready, watchError)));
      watched = yield* backend.statIdentity(path);
      yield* Deferred.succeed(ready, undefined);
      return Stream.fromQueue(changes).pipe(
        Stream.filterEffect(() =>
          Effect.gen(function* () {
            const forced = force;
            force = false;
            const current = yield* backend.statIdentity(path);
            const replaced = current !== watched;
            watched = current;
            return forced || replaced;
          }),
        ),
      );
    }),
  );
};

const realPath = (entry: string) =>
  Effect.flatMap(DirectoryWatchBackend, (backend) => backend.realPath(entry));

const resolveLinkedPath = Effect.fn("watchDirectoryReplacements.resolveLinkedPath")(function* (
  entry: string,
  link: string,
) {
  const path = yield* Path.Path;
  const resolved = yield* realPath(entry).pipe(Effect.option);
  if (Option.isSome(resolved)) return resolved.value;

  // A dangling link needs a watch on the directory where its target should appear.
  const rawTarget = path.isAbsolute(link) ? link : `${path.dirname(entry)}${path.sep}${link}`;
  const parent = yield* realPath(path.dirname(rawTarget)).pipe(Effect.option);
  if (Option.isNone(parent)) return entry;

  const unresolved = path.join(parent.value, path.basename(rawTarget));
  return yield* resolveSymlinkTarget(unresolved).pipe(Effect.orElseSucceed(() => unresolved));
});

/** Watch replacements of a configured directory and nearby ancestors of its symlink target. */
export const watchDirectoryPath = (
  directory: string,
  watchChild: Stream.Stream<void>,
  consumeMissingObservation: Effect.Effect<boolean>,
) => {
  const entry = NodePath.resolve(directory);
  return watchDirectoryReplacements(
    (ready) => watchDirectoryEntry(entry, ready),
    Stream.unwrap(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        let childEnded = false;
        const watchContents = Stream.suspend(() => {
          childEnded = false;
          return watchChild.pipe(
            Stream.onEnd(
              Effect.sync(() => {
                childEnded = true;
              }),
            ),
          );
        });

        const fileIdentity = (info: FileSystem.File.Info) =>
          `${info.dev}:${info.ino.valueOrUndefined}:${info.birthtime.valueOrUndefined?.getTime()}`;
        // One probe per second catches replacements the watches cannot see: a link target's
        // ancestors, or the entry becoming a link before macOS has armed the parent watch.
        // A missing entry probes as null and a link whose target is missing as "".
        const identity = fs.lstat(entry).pipe(
          Effect.flatMap((info) => {
            if (info.type !== "SymbolicLink") return Effect.succeed(`plain:${fileIdentity(info)}`);
            return fs.readLink(entry).pipe(
              Effect.flatMap((link) =>
                fs.stat(entry).pipe(
                  Effect.map((target) => `link:${fileIdentity(target)}:${link}`),
                  Effect.orElseSucceed(() => ""),
                ),
              ),
            );
          }),
          Effect.orElseSucceed(() => null),
        );
        // The identity of the tree the current watches were acquired on.
        let previous: string | null | undefined;
        return watchDirectoryReplacements(
          (ready) => {
            let retryDelay = 1;
            let nextRetry = 0;
            return Stream.tick("1 second").pipe(
              Stream.mapEffect(() => identity),
              Stream.zipWithIndex,
              Stream.mapEffect(([current, tick]) =>
                Effect.gen(function* () {
                  // A catalog read can see the path missing even if both probes see the same inode.
                  const sawMissing = Boolean(current) && (yield* consumeMissingObservation);
                  const replaced = previous !== undefined && current !== previous;
                  const firstProbe = previous === undefined;
                  previous = current;

                  if (replaced || sawMissing || !childEnded) {
                    retryDelay = 1;
                    nextRetry = tick + 1;
                  }
                  if (firstProbe) return false;
                  if (replaced || sawMissing) return true;
                  if (!childEnded || !current || tick < nextRetry) return false;

                  // A stable inode can stay unwatchable due to permissions or OS watch limits.
                  retryDelay = Math.min(60, retryDelay * 2);
                  nextRetry = tick + retryDelay;
                  return true;
                }),
              ),
              Stream.tap(() => Deferred.succeed(ready, undefined)),
              Stream.filter((rebuild) => rebuild),
            );
          },
          Stream.unwrap(
            // Probe before resolving so a tree swapped in between reads as a replacement.
            identity.pipe(
              Effect.tap((acquired) =>
                Effect.sync(() => {
                  previous = acquired;
                }),
              ),
              Effect.andThen(fs.readLink(entry).pipe(Effect.option)),
              Effect.flatMap((link) =>
                Option.isSome(link) ? resolveLinkedPath(entry, link.value) : Effect.succeed(entry),
              ),
              Effect.map((target) => {
                if (target === entry || target === NodePath.dirname(target)) return watchContents;
                return watchDirectoryReplacements(
                  (ready) => watchDirectoryEntry(NodePath.dirname(target), ready),
                  watchDirectoryReplacements(
                    (ready) => watchDirectoryEntry(target, ready),
                    watchContents,
                  ),
                );
              }),
            ),
          ),
        );
      }),
    ),
  );
};
