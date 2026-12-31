import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scheduler from "effect/Scheduler";

import {
  createEnvironmentQueryStore,
  hashQueryKey,
  queryCachePath,
} from "./environmentQueryStore.ts";

describe("createEnvironmentQueryStore", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");

  it.effect("serves memory hits immediately and survives cold reloads from disk", () =>
    Effect.gen(function* () {
      const files = new Map<string, string>();
      let reads = 0;
      const backend = {
        readFile: async (path: string) => {
          reads += 1;
          return files.get(path);
        },
        writeFile: async (path: string, contents: string) => {
          files.set(path, contents);
        },
        removeFiles: async (directory: string) => {
          for (const path of files.keys()) {
            if (path.startsWith(`${directory}/`)) files.delete(path);
          }
        },
      };

      const first = createEnvironmentQueryStore(backend);
      yield* first.store.save(envA, '["pull-requests","list"]', '{"entries":[1]}');
      const memoryHit = yield* first.store.load(envA, '["pull-requests","list"]');
      expect(memoryHit).toEqual(Option.some('{"entries":[1]}'));
      expect(reads).toBe(0);

      // Simulate a cold restart with a fresh in-memory cache over the same disk files.
      const reopened = createEnvironmentQueryStore(backend);
      const diskHit = yield* reopened.store.load(envA, '["pull-requests","list"]');
      expect(diskHit).toEqual(Option.some('{"entries":[1]}'));
      expect(reads).toBe(1);
    }),
  );

  it.effect("clears only the target environment and ignores corrupt or mismatched files", () =>
    Effect.gen(function* () {
      const files = new Map<string, string>();
      const queryStore = createEnvironmentQueryStore({
        readFile: async (path) => files.get(path),
        writeFile: async (path, contents) => {
          files.set(path, contents);
        },
        removeFiles: async (directory) => {
          for (const path of files.keys()) {
            if (path.startsWith(`${directory}/`)) files.delete(path);
          }
        },
      });

      yield* queryStore.store.save(envA, "key-1", "payload-a");
      yield* queryStore.store.save(envB, "key-1", "payload-b");

      yield* Effect.promise(() => queryStore.clearEnvironment(envA));

      expect(yield* queryStore.store.load(envA, "key-1")).toEqual(Option.none());
      expect(yield* queryStore.store.load(envB, "key-1")).toEqual(Option.some("payload-b"));

      // Corrupt disk payload returns None safely.
      const key = "corrupt-key";
      files.set(`${encodeURIComponent(envA)}/queries/${hashQueryKey(key)}.json`, "{bad json");
      expect(yield* queryStore.store.load(envA, key)).toEqual(Option.none());

      // Mismatched envelope key returns None safely (protects against hash collisions).
      files.set(
        `${encodeURIComponent(envA)}/queries/${hashQueryKey(key)}.json`,
        JSON.stringify({ key: "different-key", payload: "wrong" }),
      );
      expect(yield* queryStore.store.load(envA, key)).toEqual(Option.none());
    }),
  );

  it.effect("does not resurrect a disk payload after the environment is cleared", () =>
    Effect.gen(function* () {
      const readStarted = Promise.withResolvers<void>();
      const releaseRead = Promise.withResolvers<string | undefined>();
      const queryStore = createEnvironmentQueryStore({
        readFile: async () => {
          readStarted.resolve();
          return releaseRead.promise;
        },
        writeFile: async () => {},
        removeFiles: async () => {},
      });

      const loading = yield* Effect.forkChild(queryStore.store.load(envA, "key"));
      yield* Effect.promise(() => readStarted.promise);
      const clearing = queryStore.clearEnvironment(envA);
      releaseRead.resolve(JSON.stringify({ key: "key", payload: "stale" }));

      expect(yield* Fiber.join(loading)).toEqual(Option.none());
      yield* Effect.promise(() => clearing);
    }),
  );

  it.effect("waits for query files to be removed before loading during a clear", () =>
    Effect.gen(function* () {
      const removeStarted = Promise.withResolvers<void>();
      const releaseRemove = Promise.withResolvers<void>();
      const loadEntered = Promise.withResolvers<void>();
      let readCalls = 0;
      let loadSettled = false;
      const key = "key";
      const path = queryCachePath(envA, key);
      const files = new Map([[path, JSON.stringify({ key, payload: "stale" })]]);
      const queryStore = createEnvironmentQueryStore({
        readFile: async (file) => {
          readCalls += 1;
          return files.get(file);
        },
        writeFile: async (file, contents) => {
          files.set(file, contents);
        },
        removeFiles: async (directory) => {
          removeStarted.resolve();
          await releaseRemove.promise;
          for (const file of files.keys()) {
            if (file.startsWith(`${directory}/`)) files.delete(file);
          }
        },
      });

      const clearing = queryStore.clearEnvironment(envA);
      yield* Effect.promise(() => removeStarted.promise);
      const loading = yield* Effect.forkChild(
        Effect.suspend(() => {
          loadEntered.resolve();
          return queryStore.store.load(envA, key);
        }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              loadSettled = true;
            }),
          ),
        ),
      );
      yield* Effect.promise(() => loadEntered.promise);
      yield* Effect.yieldNow;
      yield* Effect.promise(() => Promise.resolve());
      expect(loadSettled).toBe(false);
      expect(readCalls).toBe(0);

      releaseRemove.resolve();
      yield* Effect.promise(() => clearing);
      expect(yield* Fiber.join(loading)).toEqual(Option.none());
      expect(loadSettled).toBe(true);
      expect(readCalls).toBe(0);
      expect(files.has(path)).toBe(false);
    }),
  );

  it.effect("drains in-flight query writes before removing query and parent directories", () =>
    Effect.gen(function* () {
      const writeStarted = Promise.withResolvers<void>();
      const releaseWrite = Promise.withResolvers<void>();
      const events: Array<string> = [];
      const key = "key";
      const path = queryCachePath(envA, key);
      const files = new Map<string, string>();
      const queryStore = createEnvironmentQueryStore({
        readFile: async (file) => files.get(file),
        writeFile: async (file, contents) => {
          events.push("write:start");
          writeStarted.resolve();
          await releaseWrite.promise;
          files.set(file, contents);
          events.push("write:end");
        },
        removeFiles: async (directory) => {
          events.push(`remove:${directory}`);
          for (const file of files.keys()) {
            if (file.startsWith(`${directory}/`)) files.delete(file);
          }
        },
      });

      const saving = yield* Effect.forkChild(queryStore.store.save(envA, key, "stale"));
      yield* Effect.promise(() => writeStarted.promise);
      const clearing = queryStore.clearEnvironment(envA, async () => {
        events.push("remove:parent");
      });
      releaseWrite.resolve();

      yield* Fiber.join(saving);
      yield* Effect.promise(() => clearing);
      expect(files.has(path)).toBe(false);
      expect(events).toEqual([
        "write:start",
        "write:end",
        `remove:${encodeURIComponent(envA)}/queries`,
        "remove:parent",
      ]);
    }),
  );

  it.effect(
    "queues fresh saves behind an active clear including parent removal while dropping pre-clear saves",
    () =>
      Effect.gen(function* () {
        const releaseIdle = Promise.withResolvers<void>();
        const preClearIdleEntered = Promise.withResolvers<void>();
        const parentRemoveStarted = Promise.withResolvers<void>();
        const releaseParentRemove = Promise.withResolvers<void>();
        const freshSaveEntered = Promise.withResolvers<void>();
        let blockIdle = true;
        const files = new Map<string, string>();
        const events: Array<string> = [];
        const preClearKey = "pre-clear";
        const freshKey = "fresh";

        const queryStore = createEnvironmentQueryStore({
          readFile: async (file) => files.get(file),
          writeFile: async (file, contents) => {
            events.push(`write:${file}`);
            files.set(file, contents);
          },
          removeFiles: async (directory) => {
            events.push(`remove:${directory}`);
            for (const file of files.keys()) {
              if (file.startsWith(`${directory}/`)) files.delete(file);
            }
          },
          waitUntilIdle: Effect.suspend(() => {
            if (!blockIdle) return Effect.void;
            preClearIdleEntered.resolve();
            return Effect.promise(() => releaseIdle.promise);
          }),
        });

        // Start a pre-clear save that pauses in waitUntilIdle.
        const preClearSave = yield* Effect.forkChild(
          queryStore.store.save(envA, preClearKey, "stale"),
        );
        yield* Effect.promise(() => preClearIdleEntered.promise);
        blockIdle = false;

        // Start a clear with a parent-directory removal callback that blocks.
        const clearing = queryStore.clearEnvironment(envA, async () => {
          events.push("remove:parent:start");
          parentRemoveStarted.resolve();
          await releaseParentRemove.promise;
          for (const file of files.keys()) {
            if (file.startsWith(`${encodeURIComponent(envA)}/`)) files.delete(file);
          }
          events.push("remove:parent:end");
        });
        yield* Effect.promise(() => parentRemoveStarted.promise);

        // Release pre-clear save and enqueue a fresh save while parent removal is still active.
        releaseIdle.resolve();
        yield* Fiber.join(preClearSave);

        const freshSave = yield* Effect.forkChild(
          Effect.suspend(() => {
            freshSaveEntered.resolve();
            return queryStore.store.save(envA, freshKey, "new-after-clear");
          }),
        );
        yield* Effect.promise(() => freshSaveEntered.promise);
        yield* Effect.yieldNow;
        yield* Effect.promise(() => Promise.resolve());

        // Fresh save must stay queued until parent removal completes.
        expect(files.has(queryCachePath(envA, freshKey))).toBe(false);
        expect(files.has(queryCachePath(envA, preClearKey))).toBe(false);

        releaseParentRemove.resolve();
        yield* Effect.promise(() => clearing);
        yield* Fiber.join(freshSave);

        expect(files.has(queryCachePath(envA, preClearKey))).toBe(false);
        expect(files.get(queryCachePath(envA, freshKey))).toBe(
          JSON.stringify({ key: freshKey, payload: "new-after-clear" }),
        );
        expect(yield* queryStore.store.load(envA, freshKey)).toEqual(
          Option.some("new-after-clear"),
        );
        expect(events).toEqual([
          `remove:${encodeURIComponent(envA)}/queries`,
          "remove:parent:start",
          "remove:parent:end",
          `write:${queryCachePath(envA, freshKey)}`,
        ]);
      }),
  );

  it.effect("does not let a disk load overwrite a concurrent save", () =>
    Effect.gen(function* () {
      const readStarted = Promise.withResolvers<void>();
      const releaseRead = Promise.withResolvers<string | undefined>();
      const writeStarted = Promise.withResolvers<void>();
      const key = "key";
      const path = queryCachePath(envA, key);
      const files = new Map([[path, JSON.stringify({ key, payload: "old" })]]);
      const queryStore = createEnvironmentQueryStore({
        readFile: async () => {
          readStarted.resolve();
          return releaseRead.promise;
        },
        writeFile: async (file, contents) => {
          files.set(file, contents);
          writeStarted.resolve();
        },
        removeFiles: async () => {},
      });

      const loading = yield* Effect.forkChild(queryStore.store.load(envA, key));
      yield* Effect.promise(() => readStarted.promise);
      const saving = yield* Effect.forkChild(queryStore.store.save(envA, key, "new"));
      yield* Effect.promise(() => writeStarted.promise);
      releaseRead.resolve(JSON.stringify({ key, payload: "old" }));

      expect(yield* Fiber.join(loading)).toEqual(Option.some("new"));
      yield* Fiber.join(saving);
      expect(files.get(path)).toBe(JSON.stringify({ key, payload: "new" }));
    }),
  );

  it.effect(
    "persists queued saves even after LRU eviction beyond maxEntries and blocks stale disk reads after save+eviction",
    () =>
      Effect.gen(function* () {
        const firstWriteStarted = Promise.withResolvers<void>();
        const releaseFirstWrite = Promise.withResolvers<void>();
        const files = new Map<string, string>();
        let blockedFirst = false;

        const queryStore = createEnvironmentQueryStore({
          readFile: async (file) => files.get(file),
          writeFile: async (file, contents) => {
            if (!blockedFirst) {
              blockedFirst = true;
              firstWriteStarted.resolve();
              await releaseFirstWrite.promise;
            }
            files.set(file, contents);
          },
          removeFiles: async () => {},
        });

        // Queue 405 saves (> default 400-entry LRU) so key-0 is evicted from memory while queued.
        const firstSave = yield* Effect.forkChild(queryStore.store.save(envA, "key-0", "value-0"));
        yield* Effect.promise(() => firstWriteStarted.promise);

        const restSaves: Array<Fiber.Fiber<void>> = [];
        for (let i = 1; i <= 404; i++) {
          restSaves.push(
            yield* Effect.forkChild(queryStore.store.save(envA, `key-${i}`, `value-${i}`)),
          );
        }

        // Wait for queued saves to enter the write queue, then release the first write.
        yield* Effect.yieldNow;
        releaseFirstWrite.resolve();
        yield* Fiber.join(firstSave);
        for (const fiber of restSaves) {
          yield* Fiber.join(fiber);
        }

        // Even though key-0 was evicted from the 400-entry memory LRU while queued, it still persisted to disk.
        expect(files.get(queryCachePath(envA, "key-0"))).toBe(
          JSON.stringify({ key: "key-0", payload: "value-0" }),
        );
        expect(files.size).toBe(405);

        // Now verify an in-flight load racing with save + LRU eviction never resurrects stale disk data.
        const staleReadStarted = Promise.withResolvers<void>();
        const releaseStaleRead = Promise.withResolvers<string | undefined>();
        const raceFiles = new Map<string, string>([
          [queryCachePath(envA, "target"), JSON.stringify({ key: "target", payload: "old" })],
        ]);
        let interceptFirstRead = true;

        const raceStore = createEnvironmentQueryStore({
          maxEntries: 2,
          readFile: async (file) => {
            if (interceptFirstRead) {
              interceptFirstRead = false;
              staleReadStarted.resolve();
              return releaseStaleRead.promise;
            }
            return raceFiles.get(file);
          },
          writeFile: async (file, contents) => {
            raceFiles.set(file, contents);
          },
          removeFiles: async () => {},
        });

        const staleLoad = yield* Effect.forkChild(raceStore.store.load(envA, "target"));
        yield* Effect.promise(() => staleReadStarted.promise);

        // Save newer value for "target", then evict it from the 2-entry memory LRU.
        yield* raceStore.store.save(envA, "target", "new");
        yield* raceStore.store.save(envA, "evict-1", "e1");
        yield* raceStore.store.save(envA, "evict-2", "e2");

        // Now the stale read completes; it must not return or re-cache "old".
        releaseStaleRead.resolve(JSON.stringify({ key: "target", payload: "old" }));
        expect(yield* Fiber.join(staleLoad)).toEqual(Option.none());

        // Subsequent load reads the fresh "new" value from disk.
        expect(yield* raceStore.store.load(envA, "target")).toEqual(Option.some("new"));
      }),
  );

  it.effect(
    "never dies on writeFile rejection, failed clear, or interrupted save during waitUntilIdle",
    () =>
      Effect.gen(function* () {
        // 1. writeFile rejection never dies save.
        const failingWriteStore = createEnvironmentQueryStore({
          readFile: async () => undefined,
          writeFile: async () => {
            throw new Error("ENOSPC");
          },
          removeFiles: async () => {},
        });
        const saveExit = yield* Effect.exit(failingWriteStore.store.save(envA, "k", "payload"));
        expect(Exit.isSuccess(saveExit)).toBe(true);

        // 2. Failed clear still runs afterRemove, rejects caller, and never dies concurrent load.
        const removeStarted = Promise.withResolvers<void>();
        const releaseRemove = Promise.withResolvers<void>();
        const loadEntered = Promise.withResolvers<void>();
        let afterRemoveRan = false;
        const failingClearStore = createEnvironmentQueryStore({
          readFile: async () => JSON.stringify({ key: "k", payload: "stale" }),
          writeFile: async () => {},
          removeFiles: async () => {
            removeStarted.resolve();
            await releaseRemove.promise;
            throw new Error("EACCES");
          },
        });
        const clearPromise = failingClearStore.clearEnvironment(envA, async () => {
          afterRemoveRan = true;
        });
        yield* Effect.promise(() => removeStarted.promise);
        const concurrentLoad = yield* Effect.forkChild(
          Effect.suspend(() => {
            loadEntered.resolve();
            return failingClearStore.store.load(envA, "k");
          }),
        );
        yield* Effect.promise(() => loadEntered.promise);
        yield* Effect.yieldNow;
        releaseRemove.resolve();

        const clearExit = yield* Effect.exit(
          Effect.tryPromise({
            try: () => clearPromise,
            catch: (error) => (error instanceof Error ? error.message : String(error)),
          }),
        );
        expect(clearExit).toEqual(Exit.fail("EACCES"));
        expect(afterRemoveRan).toBe(true);

        const loadExit = yield* Effect.exit(Fiber.join(concurrentLoad));
        expect(loadExit).toEqual(Exit.succeed(Option.none()));

        // 3. Interrupting a save fiber during waitUntilIdle cleans up pendingSaves.
        const idleEntered = Promise.withResolvers<void>();
        const files = new Map<string, string>([
          [
            queryCachePath(envA, "target"),
            JSON.stringify({ key: "target", payload: "disk-value" }),
          ],
        ]);
        let waitOnce = true;
        const interruptStore = createEnvironmentQueryStore({
          maxEntries: 1,
          readFile: async (file) => files.get(file),
          writeFile: async (file, contents) => {
            files.set(file, contents);
          },
          removeFiles: async () => {},
          waitUntilIdle: Effect.suspend(() => {
            if (!waitOnce) return Effect.void;
            waitOnce = false;
            idleEntered.resolve();
            return Effect.never;
          }),
        });

        const interruptedSave = yield* Effect.forkChild(
          interruptStore.store.save(envA, "target", "interrupted-value"),
        );
        yield* Effect.promise(() => idleEntered.promise);
        yield* Fiber.interrupt(interruptedSave);

        // Evict "target" from the 1-entry memory LRU; if pendingSaves leaked, load would still return "interrupted-value".
        yield* interruptStore.store.save(envA, "other", "other-value");
        expect(yield* interruptStore.store.load(envA, "target")).toEqual(Option.some("disk-value"));
      }),
  );

  it.effect(
    "atomically registers save seq/generation with pendingSaves even when the scheduler yields",
    () =>
      Effect.gen(function* () {
        const BlockIdle = Context.Reference<boolean>("t3/environmentQueryStore.test/BlockIdle", {
          defaultValue: () => false,
        });

        // 1a. A yielded pre-clear save must never clobber a post-clear save's pendingSaves entry,
        //     drop the post-clear save from disk, or overwrite "post-clear" once its outer save
        //     body has started before clearEnvironment (yields >= 4 under MaxOpsBeforeYield = 1).
        for (let yields = 0; yields <= 8; yields++) {
          const files = new Map<string, string>();
          const idleEntered = Promise.withResolvers<void>();
          const releaseIdle = Promise.withResolvers<void>();

          const queryStore = createEnvironmentQueryStore({
            readFile: async (file) => files.get(file),
            writeFile: async (file, contents) => {
              files.set(file, contents);
            },
            removeFiles: async (directory) => {
              for (const file of files.keys()) {
                if (file.startsWith(`${directory}/`)) files.delete(file);
              }
            },
            waitUntilIdle: Effect.gen(function* () {
              if (!(yield* BlockIdle)) return;
              idleEntered.resolve();
              yield* Effect.promise(() => releaseIdle.promise);
            }),
          });

          const preClearSave = yield* Effect.forkChild(
            queryStore.store
              .save(envA, "key", "pre-clear")
              .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
          );
          for (let i = 0; i < yields; i++) {
            yield* Effect.yieldNow;
          }

          yield* Effect.promise(() => queryStore.clearEnvironment(envA));
          const postClearSave = yield* Effect.forkChild(
            queryStore.store
              .save(envA, "key", "post-clear")
              .pipe(Effect.provideService(BlockIdle, true)),
          );
          yield* Effect.promise(() => idleEntered.promise);

          yield* Fiber.join(preClearSave);
          releaseIdle.resolve();
          yield* Fiber.join(postClearSave);

          const inMemory = yield* queryStore.store.load(envA, "key");
          const reopened = createEnvironmentQueryStore({
            readFile: async (file) => files.get(file),
            writeFile: async () => {},
            removeFiles: async () => {},
          });
          const onDisk = yield* reopened.store.load(envA, "key");
          expect(Option.isSome(onDisk)).toBe(true);
          expect(inMemory).toEqual(onDisk);
          if (yields >= 4) {
            expect(inMemory).toEqual(Option.some("post-clear"));
            expect(onDisk).toEqual(Option.some("post-clear"));
          }
        }

        // 1b. With no later save, a pre-clear save whose outer body already started before
        //     clearEnvironment must never resurrect its stale payload to memory or disk.
        for (let yields = 0; yields <= 8; yields++) {
          const files = new Map<string, string>();
          const queryStore = createEnvironmentQueryStore({
            readFile: async (file) => files.get(file),
            writeFile: async (file, contents) => {
              files.set(file, contents);
            },
            removeFiles: async (directory) => {
              for (const file of files.keys()) {
                if (file.startsWith(`${directory}/`)) files.delete(file);
              }
            },
          });

          const preClearSave = yield* Effect.forkChild(
            queryStore.store
              .save(envA, "key", "pre-clear")
              .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
          );
          for (let i = 0; i < yields; i++) {
            yield* Effect.yieldNow;
          }

          yield* Effect.promise(() => queryStore.clearEnvironment(envA));
          yield* Fiber.join(preClearSave);

          const inMemory = yield* queryStore.store.load(envA, "key");
          const reopened = createEnvironmentQueryStore({
            readFile: async (file) => files.get(file),
            writeFile: async () => {},
            removeFiles: async () => {},
          });
          const onDisk = yield* reopened.store.load(envA, "key");
          expect(inMemory).toEqual(onDisk);
          if (yields >= 4) {
            expect(inMemory).toEqual(Option.none());
            expect(onDisk).toEqual(Option.none());
          }
        }

        // 2. A concurrent load + LRU eviction racing with a yielded save must never observe
        //    nextSaveSeq incremented before pendingSaves is populated and resurrect stale disk data.
        for (let yields = 0; yields <= 6; yields++) {
          const path = queryCachePath(envA, "target");
          const files = new Map<string, string>([
            [path, JSON.stringify({ key: "target", payload: "old" })],
          ]);
          const releaseRead = Promise.withResolvers<string | undefined>();
          let interceptFirstRead = true;

          const raceStore = createEnvironmentQueryStore({
            maxEntries: 2,
            readFile: async (file) => {
              if (interceptFirstRead) {
                interceptFirstRead = false;
                return releaseRead.promise;
              }
              return files.get(file);
            },
            writeFile: async (file, contents) => {
              files.set(file, contents);
            },
            removeFiles: async () => {},
          });

          const saving = yield* Effect.forkChild(
            raceStore.store
              .save(envA, "target", "new")
              .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
          );
          for (let i = 0; i < yields; i++) {
            yield* Effect.yieldNow;
          }

          const loading = yield* Effect.forkChild(raceStore.store.load(envA, "target"));
          yield* Effect.yieldNow;

          yield* Fiber.join(saving);
          yield* raceStore.store.save(envA, "evict-1", "e1");
          yield* raceStore.store.save(envA, "evict-2", "e2");

          releaseRead.resolve(JSON.stringify({ key: "target", payload: "old" }));
          const loadResult = yield* Fiber.join(loading);
          interceptFirstRead = false;
          expect(loadResult).not.toEqual(Option.some("old"));
          expect(yield* raceStore.store.load(envA, "target")).toEqual(Option.some("new"));
        }
      }),
  );
});
