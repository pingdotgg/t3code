import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makeDirectoryWatcher } from "./directoryWatcher.ts";

const collectChanges = Effect.fnUntraced(function* (options: {
  readonly debounce: Duration.Input;
  readonly accept?: (dir: string, fileName: string) => boolean;
}) {
  const watcher = yield* makeDirectoryWatcher({
    debounce: options.debounce,
    ...(options.accept === undefined ? {} : { accept: options.accept }),
  });
  const seen = yield* Queue.unbounded<void>();
  yield* Stream.runForEach(watcher.changes, () => Queue.offer(seen, undefined)).pipe(
    Effect.forkScoped({ startImmediately: true }),
  );
  return { watcher, seen };
});

const pending = <A>(queue: Queue.Queue<A>) => Queue.size(queue);

it.layer(NodeServices.layer)("directory watcher", (it) => {
  it.effect("emits one change after a wake's delay and none before", () =>
    Effect.gen(function* () {
      const { watcher, seen } = yield* collectChanges({ debounce: "10 millis" });
      yield* watcher.wakeAfter("run", "100 millis");

      yield* TestClock.adjust("99 millis");
      expect(yield* pending(seen)).toBe(0);

      yield* TestClock.adjust("11 millis");
      yield* Queue.take(seen);
      yield* TestClock.adjust("10 seconds");
      expect(yield* pending(seen)).toBe(0);
    }),
  );

  it.effect("replaces an earlier wake for the same key", () =>
    Effect.gen(function* () {
      const { watcher, seen } = yield* collectChanges({ debounce: "10 millis" });
      yield* watcher.wakeAfter("run", "100 millis");
      yield* TestClock.adjust("50 millis");
      yield* watcher.wakeAfter("run", "100 millis");

      yield* TestClock.adjust("70 millis");
      expect(yield* pending(seen)).toBe(0);

      yield* TestClock.adjust("50 millis");
      yield* Queue.take(seen);
      yield* TestClock.adjust("10 seconds");
      expect(yield* pending(seen)).toBe(0);
    }),
  );

  it.effect("keeps wakes for different keys apart", () =>
    Effect.gen(function* () {
      const { watcher, seen } = yield* collectChanges({ debounce: "10 millis" });
      yield* watcher.wakeAfter("one", "100 millis");
      yield* watcher.wakeAfter("two", "1 second");

      yield* TestClock.adjust("120 millis");
      yield* Queue.take(seen);

      yield* TestClock.adjust("2 seconds");
      yield* Queue.take(seen);
    }),
  );

  it.effect("does not fail for a directory that does not exist", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dir-watcher-" });
      const { watcher, seen } = yield* collectChanges({ debounce: "10 millis" });

      yield* watcher.watch(path.join(root, "missing"));
      expect(Option.isNone(yield* Queue.poll(seen))).toBe(true);
    }),
  );
});

// Real file-system events arrive on wall-clock time, so these cannot run on the TestClock.
it.live("emits for a file written in a watched directory", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dir-watcher-" });
    const { watcher, seen } = yield* collectChanges({ debounce: "1 millis" });

    yield* watcher.watch(root);
    yield* fs.writeFileString(path.join(root, "state.json"), "{}");
    yield* Queue.take(seen);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("starts watching a directory that was missing on an earlier call", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dir-watcher-" });
    const dir = path.join(root, "later");
    const { watcher, seen } = yield* collectChanges({ debounce: "1 millis" });

    yield* watcher.watch(dir);
    yield* fs.makeDirectory(dir);
    yield* watcher.watch(dir);
    yield* fs.writeFileString(path.join(dir, "state.json"), "{}");
    yield* Queue.take(seen);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("asks accept about each event's directory and file name", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dir-watcher-" });
    const asked = yield* Deferred.make<readonly [string, string]>();
    const { watcher, seen } = yield* collectChanges({
      debounce: "1 millis",
      accept: (dir, fileName) => {
        Deferred.doneUnsafe(asked, Effect.succeed([dir, fileName] as const));
        return fileName === "wanted.json";
      },
    });

    yield* watcher.watch(root);
    yield* fs.writeFileString(path.join(root, "wanted.json"), "{}");
    expect(yield* Deferred.await(asked)).toEqual([root, "wanted.json"]);
    yield* Queue.take(seen);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const recordWatches = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const opened = yield* Queue.unbounded<string>();
  const closed: string[] = [];
  const lifecycle: Array<readonly ["opened" | "closed", string]> = [];
  const fileSystem = FileSystem.FileSystem.of({
    ...fs,
    watch: (dir, options) =>
      fs
        .watch(dir, {
          ...options,
          onReady: () => {
            lifecycle.push(["opened", dir]);
            Queue.offerUnsafe(opened, dir);
            options?.onReady?.();
          },
        })
        .pipe(
          Stream.ensuring(
            Effect.sync(() => {
              lifecycle.push(["closed", dir]);
              closed.push(dir);
            }),
          ),
        ),
  });
  return { fileSystem, opened, closed, lifecycle };
});

it.live("follows missing segments and delivers only target file events to accept", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const parent = path.join(root, "later");
    const dir = path.join(parent, "review");
    const { fileSystem, opened, closed, lifecycle } = yield* recordWatches();
    const accepted: Array<readonly [string, string]> = [];
    const { watcher, seen } = yield* collectChanges({
      debounce: "1 millis",
      accept: (dir, name) => {
        accepted.push([dir, name]);
        return name === "wanted.json";
      },
    }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));

    yield* Effect.all([watcher.watchWhenPresent(dir), watcher.watchWhenPresent(dir)], {
      concurrency: "unbounded",
    });
    expect(yield* Queue.take(opened)).toBe(root);
    yield* fs.makeDirectory(path.join(root, "later-other"));
    yield* fs.writeFileString(parent, "not a directory");
    yield* fs.remove(parent);
    yield* fs.makeDirectory(parent);
    expect(yield* Queue.take(opened)).toBe(parent);
    expect(yield* pending(seen)).toBe(0);
    yield* fs.makeDirectory(dir);
    expect(yield* Queue.take(opened)).toBe(dir);
    yield* Queue.take(seen);
    expect(closed).toEqual([root, parent]);
    expect(lifecycle.slice(-2)).toEqual([
      ["opened", dir],
      ["closed", parent],
    ]);
    expect(accepted).toEqual([]);
    expect(yield* pending(opened)).toBe(0);
    expect(yield* pending(seen)).toBe(0);

    yield* watcher.watchWhenPresent(dir);
    yield* fs.writeFileString(path.join(dir, "wanted.json"), "{}");
    yield* Queue.take(seen);
    expect(accepted[0]).toEqual([dir, "wanted.json"]);
    expect(yield* pending(opened)).toBe(0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("finds a directory created before the ancestor watch is installed", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const dir = path.join(root, "during-registration");
    const { fileSystem, opened, closed } = yield* recordWatches();
    const { watcher, seen } = yield* collectChanges({ debounce: "1 millis" }).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        watch: (entry, options) =>
          entry === root
            ? Stream.unwrap(fs.makeDirectory(dir).pipe(Effect.as(fileSystem.watch(entry, options))))
            : fileSystem.watch(entry, options),
      }),
    );

    yield* watcher.watchWhenPresent(dir);
    expect(yield* Queue.take(opened)).toBe(root);
    expect(yield* Queue.take(opened)).toBe(dir);
    yield* Queue.take(seen);
    expect(closed).toEqual([root]);
    yield* fs.writeFileString(path.join(dir, "state.json"), "{}");
    yield* Queue.take(seen);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("ignores ancestor events whose name only shares the missing segment's prefix", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const dir = path.join(root, "review");
    const initialCheck = yield* Deferred.make<void>();
    const watchEnded = yield* Deferred.make<void>();
    let installed = false;
    let deliveredSibling = false;
    let checkedTargetAfterSibling = false;
    const { watcher, seen } = yield* collectChanges({ debounce: "1 millis" }).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        stat: (entry) => {
          if (entry === dir && deliveredSibling) checkedTargetAfterSibling = true;
          const stat = fs.stat(entry);
          if (entry === dir && installed && !deliveredSibling) {
            return stat.pipe(Effect.ensuring(Deferred.succeed(initialCheck, undefined)));
          }
          if (entry === root && deliveredSibling) {
            return stat.pipe(Effect.ensuring(Deferred.succeed(watchEnded, undefined)));
          }
          return stat;
        },
        watch: (entry, options) =>
          fs
            .watch(entry, {
              ...options,
              onReady: () => {
                installed = true;
                options?.onReady?.();
              },
            })
            .pipe(
              Stream.take(1),
              Stream.tap(() =>
                Effect.sync(() => {
                  deliveredSibling = true;
                }),
              ),
            ),
      }),
    );

    yield* watcher.watchWhenPresent(dir);
    yield* Deferred.await(initialCheck);
    yield* fs.makeDirectory(path.join(root, "review-other"));
    yield* Deferred.await(watchEnded);
    expect(checkedTargetAfterSibling).toBe(false);
    expect(yield* pending(seen)).toBe(0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("closes a pending ancestor watch with the scope", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fs.makeTempDirectoryScoped();
    const root = path.join(base, "nearest");
    yield* fs.makeDirectory(root);
    const { fileSystem, opened, closed } = yield* recordWatches();

    yield* Effect.gen(function* () {
      const { watcher } = yield* collectChanges({ debounce: "1 millis" });
      yield* watcher.watchWhenPresent(path.join(root, "still-missing"));
      expect(yield* Queue.take(opened)).toBe(root);
      expect(closed).toEqual([]);
    }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem), Effect.scoped);

    expect(closed).toEqual([root]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("moves up when the nearest ancestor disappears during registration", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const parent = path.join(root, "moving");
    const dir = path.join(parent, "review");
    yield* fs.makeDirectory(parent);
    const { fileSystem, opened } = yield* recordWatches();
    let removeParent = true;
    const { watcher, seen } = yield* collectChanges({ debounce: "1 millis" }).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        watch: (entry, options) => {
          const watch = fileSystem.watch(entry, options);
          if (entry !== parent || !removeParent) return watch;
          removeParent = false;
          return Stream.unwrap(fs.rename(parent, path.join(root, "moved")).pipe(Effect.as(watch)));
        },
      }),
    );

    yield* watcher.watchWhenPresent(dir);
    expect(yield* Queue.take(opened)).toBe(root);
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* Queue.take(seen);
    expect(yield* Queue.take(opened)).toBe(dir);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("watches an existing directory directly and applies accept to its file events", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const dir = path.join(root, "present");
    yield* fs.makeDirectory(dir);
    const { fileSystem, opened } = yield* recordWatches();
    const rejected = yield* Deferred.make<void>();
    const { watcher, seen } = yield* collectChanges({
      debounce: "1 millis",
      accept: (entry, name) => {
        expect(entry).toBe(dir);
        if (name === "wanted.json") return true;
        Deferred.doneUnsafe(rejected, Effect.void);
        return false;
      },
    }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));

    yield* watcher.watchWhenPresent(dir);
    expect(yield* Queue.take(opened)).toBe(dir);
    yield* fs.writeFileString(path.join(dir, "ignored.json"), "{}");
    yield* Deferred.await(rejected);
    expect(yield* pending(seen)).toBe(0);
    yield* fs.writeFileString(path.join(dir, "wanted.json"), "{}");
    yield* Queue.take(seen);
    expect(yield* pending(opened)).toBe(0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("skips invalid paths and can retry after ancestor registration fails", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const dir = path.join(root, "later");
    const { fileSystem, opened } = yield* recordWatches();
    const attempts: string[] = [];
    const { watcher, seen } = yield* collectChanges({ debounce: "1 millis" }).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        watch: (entry, options) => {
          attempts.push(entry);
          return attempts.length === 1
            ? Stream.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "watch",
                  pathOrDescriptor: entry,
                }),
              )
            : fileSystem.watch(entry, options);
        },
      }),
    );

    yield* watcher.watchWhenPresent("");
    yield* watcher.watchWhenPresent(path.join(root, "bad\0name"));
    expect(attempts).toEqual([]);
    yield* watcher.watchWhenPresent(dir);
    expect(attempts).toEqual([root]);
    expect(yield* pending(seen)).toBe(0);

    yield* watcher.watchWhenPresent(dir);
    expect(yield* Queue.take(opened)).toBe(root);
    yield* fs.makeDirectory(dir);
    yield* Queue.take(seen);
    expect(attempts).toEqual([root, root, dir]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("skips registration with watch until the caller retries an existing directory", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const dir = path.join(root, "later");
    const { fileSystem, opened } = yield* recordWatches();
    const { watcher, seen } = yield* collectChanges({ debounce: "1 millis" }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );

    yield* watcher.watch(dir);
    expect(yield* pending(opened)).toBe(0);
    yield* fs.makeDirectory(dir);
    expect(yield* pending(seen)).toBe(0);
    yield* watcher.watch(dir);
    expect(yield* Queue.take(opened)).toBe(dir);
    yield* fs.writeFileString(path.join(dir, "state.json"), "{}");
    yield* Queue.take(seen);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const takeUntil = Effect.fnUntraced(function* (queue: Queue.Queue<string>, target: string) {
  while ((yield* Queue.take(queue)) !== target) {
    // Intermediate watches on ancestors are expected while the path is rebuilt.
  }
});

it.live("finds the target after the watched ancestor is deleted and the path is recreated", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const ancestor = path.join(root, "ancestor");
    const dir = path.join(ancestor, "missing", "review");
    yield* fs.makeDirectory(ancestor);
    const { fileSystem, opened } = yield* recordWatches();
    const { watcher, seen } = yield* collectChanges({ debounce: "1 millis" }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );

    yield* watcher.watchWhenPresent(dir);
    expect(yield* Queue.take(opened)).toBe(ancestor);
    yield* fs.remove(ancestor, { recursive: true });
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* takeUntil(opened, dir).pipe(Effect.timeout("3 seconds"));
    yield* Queue.take(seen);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("finds the target when the ancestor is recreated before its removal event is handled", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const ancestor = path.join(root, "ancestor");
    const dir = path.join(ancestor, "missing", "review");
    yield* fs.makeDirectory(ancestor);
    const { fileSystem, opened } = yield* recordWatches();
    let recreated = false;
    const { watcher, seen } = yield* collectChanges({ debounce: "1 millis" }).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        watch: (entry, options) =>
          entry === ancestor
            ? fileSystem.watch(entry, options).pipe(
                Stream.tap(() =>
                  recreated
                    ? Effect.void
                    : Effect.suspend(() => {
                        recreated = true;
                        return fs.makeDirectory(dir, { recursive: true });
                      }),
                ),
              )
            : fileSystem.watch(entry, options),
      }),
    );

    yield* watcher.watchWhenPresent(dir);
    expect(yield* Queue.take(opened)).toBe(ancestor);
    yield* fs.remove(ancestor, { recursive: true });
    yield* takeUntil(opened, dir).pipe(Effect.timeout("3 seconds"));
    yield* Queue.take(seen);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("keeps waiting when a child is named like the watched ancestor", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const ancestor = path.join(root, "ancestor");
    const dir = path.join(ancestor, "missing", "review");
    yield* fs.makeDirectory(ancestor);
    const { fileSystem, opened } = yield* recordWatches();
    const { watcher, seen } = yield* collectChanges({ debounce: "1 millis" }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );

    yield* watcher.watchWhenPresent(dir);
    expect(yield* Queue.take(opened)).toBe(ancestor);
    yield* fs.makeDirectory(path.join(ancestor, "ancestor"));
    expect(yield* Queue.take(opened).pipe(Effect.timeout("3 seconds"))).toBe(ancestor);
    expect(yield* pending(seen)).toBe(0);
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* takeUntil(opened, dir).pipe(Effect.timeout("3 seconds"));
    yield* Queue.take(seen);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("starts one OS watch for concurrent watch calls on one directory", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const { fileSystem, opened } = yield* recordWatches();
    const { watcher } = yield* collectChanges({ debounce: "1 millis" }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );

    yield* Effect.all([watcher.watch(root), watcher.watch(root), watcher.watch(root)], {
      concurrency: "unbounded",
    });
    expect(yield* Queue.take(opened)).toBe(root);
    expect(yield* pending(opened)).toBe(0);
  }).pipe(Effect.provide(NodeServices.layer)),
);
