import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { PullRequestOperationError } from "@t2code/contracts/pullRequest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as TestClock from "effect/testing/TestClock";
import * as PullRequestReadCache from "./PullRequestReadCache.ts";

const cacheLayer = (directory: string) =>
  PullRequestReadCache.make.pipe(Effect.provide(KeyValueStore.layerFileSystem(directory)));

/** An in-memory cache whose store lets a test hold a write or removal at its boundary. */
const cacheWithStore = (
  wrap: (inner: KeyValueStore.KeyValueStore) => Partial<KeyValueStore.KeyValueStore>,
) =>
  Effect.gen(function* () {
    const inner = yield* KeyValueStore.KeyValueStore;
    return yield* PullRequestReadCache.make.pipe(
      Effect.provideService(KeyValueStore.KeyValueStore, { ...inner, ...wrap(inner) }),
    );
  }).pipe(Effect.provide(KeyValueStore.layerMemory));

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("PR filesystem cache", (it) => {
  it.effect("clears in-flight reads before a new service can reuse them", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pr-cache-" });
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-01T00:00:00Z")));
      const cache = yield* cacheLayer(directory);
      yield* cache.get("old", Effect.succeed("old"), ["pr"]);
      yield* cache.invalidate("pr");
      const [stale, revisions] = (yield* fs.readDirectory(directory)).toSorted();
      assert.strictEqual(revisions, "revisions");
      yield* cache.get("fresh", Effect.succeed("fresh"));
      const fresh = (yield* fs.readDirectory(directory)).find(
        (name) => name !== stale && name !== revisions,
      );
      const unrelated = "unrelated.json";
      yield* fs.writeFileString(`${directory}/${unrelated}`, "{}");
      const prefixed = "pr-v2-backup.json";
      yield* fs.writeFileString(`${directory}/${prefixed}`, "{}");
      const justExpired = Duration.sum(
        PullRequestReadCache.ENTRY_FILE_MAX_AGE,
        Duration.seconds(1),
      );
      yield* ageFiles(directory, [stale!, revisions!, unrelated, prefixed], justExpired);
      yield* ageFiles(directory, [fresh!], PullRequestReadCache.ENTRY_FILE_MAX_AGE);

      yield* PullRequestReadCache.pruneExpiredEntryFiles(directory);

      assert.deepStrictEqual(
        (yield* fs.readDirectory(directory)).toSorted(),
        [fresh!, revisions!, unrelated, prefixed].toSorted(),
      );
    }),
  );

  it.effect("sweeps the cache directory every hour once the layer is built", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { providerStatusCacheDir } = yield* ServerConfig.ServerConfig;
      const directory = `${providerStatusCacheDir}/pull-requests`;
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-01T00:00:00Z")));
      yield* (yield* cacheLayer(directory)).get("summary", Effect.succeed("cached"));
      const [entry] = yield* fs.readDirectory(directory);
      yield* ageFiles(
        directory,
        [entry!],
        Duration.subtract(PullRequestReadCache.ENTRY_FILE_MAX_AGE, Duration.minutes(90)),
      );
      const operations = yield* Queue.unbounded<string>();
      const observedFs = FileSystem.FileSystem.of({
        ...fs,
        stat: (path) => fs.stat(path).pipe(Effect.tap(() => Queue.offer(operations, "stat"))),
        remove: (path, options) =>
          fs.remove(path, options).pipe(Effect.tap(() => Queue.offer(operations, "remove"))),
      });
      yield* Layer.build(
        PullRequestReadCache.layer.pipe(
          Layer.provide(Layer.succeed(FileSystem.FileSystem, observedFs)),
        ),
      );
      assert.strictEqual(yield* Queue.take(operations), "stat");
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(yield* Queue.take(operations), "stat");
      assert.deepStrictEqual(yield* fs.readDirectory(directory), [entry]);
      yield* TestClock.adjust("1 hour");
      assert.deepStrictEqual(yield* Queue.takeN(operations, 2), ["stat", "remove"]);
      assert.deepStrictEqual(yield* fs.readDirectory(directory), []);
    }).pipe(
      Effect.scoped,
      Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t2-pr-cache-layer-" })),
    ),
  );

  it.effect("reuses files after restart and respects the original expiry", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pr-cache-" });
      let reads = 0;
      const lookup = Effect.sync(() => String(++reads));
      const first = yield* cacheLayer(directory);
      const key = "long/repository/key".repeat(100);
      assert.strictEqual(yield* first.get(key, lookup), "1");
      yield* TestClock.adjust("59 seconds");
      const restarted = yield* cacheLayer(directory);
      assert.strictEqual(yield* restarted.get(key, lookup), "1");
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* restarted.get(key, lookup), "2");
      assert.strictEqual(reads, 2);
      assert.strictEqual((yield* fs.readDirectory(directory)).length, 1);
    }),
  );

  it.effect("clears in-flight reads before a new service can reuse them", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pr-cache-" });
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const cache = yield* cacheLayer(directory);
      const read = yield* cache
        .get(
          "summary",
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as("old"),
          ),
          ["pr"],
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const invalidate = yield* cache
        .invalidate("pr")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(read);
      yield* Fiber.join(invalidate);
      const restarted = yield* cacheLayer(directory);
      assert.strictEqual(yield* restarted.get("summary", Effect.succeed("new"), ["pr"]), "new");
    }),
  );

  it.effect("invalidates only the changed scope across restarts and coalesces its next reads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pr-cache-" });
      let reads = 0;
      const lookup = Effect.sync(() => String(++reads));
      const cache = yield* cacheLayer(directory);
      yield* cache.get("first", lookup, ["project", "pr-1"]);
      yield* cache.get("second", lookup, ["project", "pr-2"]);
      yield* cache.get("third", lookup, ["other-project", "pr-3"]);
      yield* cache.invalidate("pr-1");
      const restarted = yield* cacheLayer(directory);
      const answers = yield* Effect.all(
        Array.from({ length: 10 }, () => restarted.get("first", lookup, ["project", "pr-1"])),
        { concurrency: 10 },
      );
      assert.deepStrictEqual(answers, Array(10).fill("4"));
      assert.strictEqual(yield* restarted.get("second", lookup, ["project", "pr-2"]), "2");
      yield* restarted.invalidate("project");
      const again = yield* cacheLayer(directory);
      assert.strictEqual(yield* again.get("second", lookup, ["project", "pr-2"]), "5");
      assert.strictEqual(yield* again.get("third", lookup, ["other-project", "pr-3"]), "3");
      assert.strictEqual(reads, 5);
      const files = (yield* fs.readDirectory(directory)).length;
      for (let index = 0; index < 3; index++) {
        yield* again.invalidate("pr-1");
        yield* again.get("first", lookup, ["project", "pr-1"]);
      }
      assert.strictEqual((yield* fs.readDirectory(directory)).length, files);
    }),
  );

  it.effect("does not persist failed GitHub reads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pr-cache-" });
      const cache = yield* cacheLayer(directory);
      const error = new PullRequestOperationError({ operation: "summary", detail: "unavailable" });
      yield* cache.get("summary", Effect.fail(error)).pipe(Effect.flip);
      const restarted = yield* cacheLayer(directory);
      assert.strictEqual(yield* restarted.get("summary", Effect.succeed("recovered")), "recovered");
    }),
  );

  // A write to a PR invalidates its scope first, so a slow background read of the
  // same PR must not hold the write back, nor leave its now-stale answer behind.
  it.effect("invalidates a PR without waiting for its in-flight read", () =>
    Effect.gen(function* () {
      const cache = yield* PullRequestReadCache.make;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const read = yield* cache
        .get(
          "summary",
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as("old"),
          ),
          ["pr"],
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const invalidating = yield* cache
        .invalidate("pr")
        .pipe(Effect.timeoutOption("2 seconds"), Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("2 seconds");
      const invalidated = yield* Fiber.join(invalidating);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(read);
      assert.isTrue(invalidated._tag === "Some", "invalidate waited for the in-flight read");
      assert.strictEqual(yield* cache.get("summary", Effect.succeed("new"), ["pr"]), "new");
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
  );

  it.effect("drops a read that predates an invalidation once the scope revision expires", () =>
    Effect.gen(function* () {
      const cache = yield* PullRequestReadCache.make;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const read = yield* cache
        .get(
          "summary",
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as("old"),
          ),
          ["pr"],
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* cache.invalidate("pr");
      assert.strictEqual(yield* cache.get("summary", Effect.succeed("new"), ["pr"]), "new");
      yield* TestClock.adjust("2 seconds");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(read);
      yield* TestClock.adjust("59 seconds");
      assert.strictEqual(yield* cache.get("summary", Effect.succeed("newer"), ["pr"]), "newer");
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
  );

  it.effect("does not let a later read join a lookup that predates an expired invalidation", () =>
    Effect.gen(function* () {
      const cache = yield* PullRequestReadCache.make;
      const started = yield* Deferred.make<void>();
      const sweep = yield* cache
        .get(
          "summary",
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.sleep("65 seconds")),
            Effect.as("old"),
          ),
          ["pr"],
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* cache.invalidate("pr");
      yield* TestClock.adjust("61 seconds");
      const later = yield* cache
        .get("summary", Effect.succeed("new"), ["pr"])
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("4 seconds");
      yield* Fiber.join(sweep);
      assert.strictEqual(yield* Fiber.join(later), "new");
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
  );

  it.effect("does not serve a stale read that lands while a refresh reloads", () =>
    Effect.gen(function* () {
      const removed = yield* Deferred.make<void>();
      const reload = yield* Deferred.make<void>();
      let holdRemove = false;
      const cache = yield* cacheWithStore((inner) => ({
        remove: (key) =>
          inner
            .remove(key)
            .pipe(
              Effect.andThen(
                holdRemove
                  ? Deferred.succeed(removed, undefined).pipe(
                      Effect.andThen(Deferred.await(reload)),
                    )
                  : Effect.void,
              ),
            ),
      }));
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const sweep = yield* cache
        .get(
          "summary",
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as("old"),
          ),
          ["pr"],
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* cache.invalidate("pr");
      assert.strictEqual(
        yield* cache.get("summary", Effect.succeed("intermediate"), ["pr"]),
        "intermediate",
      );
      yield* cache.invalidate("pr");
      holdRemove = true;
      const fresh = yield* cache
        .get("summary", Effect.succeed("new"), ["pr"])
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(removed);
      holdRemove = false;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(sweep);
      yield* Deferred.succeed(reload, undefined);
      assert.strictEqual(yield* Fiber.join(fresh), "new");
    }),
  );

  it.effect("rejects a read that starts while its invalidation is being written", () =>
    Effect.gen(function* () {
      const writing = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      let published = false;
      const cache = yield* cacheWithStore((inner) => ({
        set: (key, value) =>
          key === "revisions"
            ? Deferred.succeed(writing, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.andThen(inner.set(key, value)),
                Effect.andThen(
                  Effect.sync(() => {
                    published = true;
                  }),
                ),
              )
            : inner.set(key, value),
      }));
      const answer = Effect.sync(() => (published ? "new" : "old"));
      const invalidating = yield* cache.invalidate("pr").pipe(Effect.forkChild);
      yield* Deferred.await(writing);
      yield* TestClock.adjust("20 millis");
      const read = yield* cache
        .get("summary", answer, ["pr"])
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(invalidating);
      yield* Fiber.join(read);
      yield* TestClock.adjust("59990 millis");
      assert.strictEqual(yield* cache.get("summary", answer, ["pr"]), "new");
    }),
  );

  it.effect("cancels abandoned reads without blocking invalidation", () =>
    Effect.gen(function* () {
      const cache = yield* PullRequestReadCache.make;
      const started = yield* Deferred.make<void>();
      const read = yield* cache
        .get("summary", Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)), [
          "pr",
        ])
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(read);
      yield* cache.invalidate("pr");
      assert.strictEqual(yield* cache.get("summary", Effect.succeed("fresh"), ["pr"]), "fresh");
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
  );
});
