import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { makeThreadProjectionFixture } from "../test-fixtures";
import { makeBrowserSavedThreadReaders } from "./savedThreadReaders";
import * as ConnectionStorage from "./storage";

describe("IndexedDB query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const first = EnvironmentId.make("query-first");
      yield* store.save(first, "pr", "cached");
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(EnvironmentId.make("query-second"), "pr")).toEqual(Option.none());
      yield* (yield* Persistence.EnvironmentCacheStore).clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

describe("IndexedDB thread cache", () => {
  it.effect("a background save fills a missing copy and replaces only an older one", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-background-save");
      const projection = makeThreadProjectionFixture();
      const sequenceAfter = (snapshotSequence: number, wanted = true) =>
        cache
          .saveThreadIfNewer(environmentId, { snapshotSequence, projection }, () => wanted)
          .pipe(
            Effect.andThen(cache.loadThread(environmentId, projection.thread.id)),
            Effect.map(Option.map((snapshot) => snapshot.snapshotSequence)),
          );
      expect(yield* sequenceAfter(11, false)).toEqual(Option.none());
      expect(yield* sequenceAfter(11)).toEqual(Option.some(11));
      yield* cache.saveThread(environmentId, { snapshotSequence: 12, projection });
      expect(yield* sequenceAfter(11)).toEqual(Option.some(12));
      expect(yield* sequenceAfter(13)).toEqual(Option.some(13));
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  it.effect("lists save times and lets no tab claim a thread that another tab reads", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const readers = yield* Persistence.SavedThreadReaders;
      const environmentId = EnvironmentId.make("thread-list");
      const projection = makeThreadProjectionFixture();
      const threadId = projection.thread.id;
      yield* TestClock.setTime(1_000);
      yield* cache.saveThread(environmentId, { snapshotSequence: 1, projection });
      yield* TestClock.setTime(2_000);
      yield* cache.saveThreadIfNewer(
        environmentId,
        { snapshotSequence: 2, projection },
        () => true,
      );
      expect(yield* cache.listThreads(environmentId)).toEqual([{ threadId, savedAt: 2_000 }]);

      const claim = (id: ThreadId) => Effect.scoped(readers.claim({ environmentId, threadId: id }));
      yield* readers.hold({ environmentId, threadId });
      expect(yield* claim(threadId)).toBe(false);
      expect(yield* claim(ThreadId.make("unread"))).toBe(true);

      yield* cache.removeThread(environmentId, threadId);
      expect(yield* cache.listThreads(environmentId)).toEqual([]);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  it.effect("a background save replaces a copy from before the server's backup was restored", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-restored-backup");
      const projection = makeThreadProjectionFixture();
      yield* cache.saveThread(environmentId, {
        snapshotSequence: 500,
        eventLogId: "log-before-restore",
        projection,
      });
      const restored = { snapshotSequence: 100, eventLogId: "log-restored", projection };
      yield* cache.saveThreadIfNewer(environmentId, restored, () => true);
      const saved = yield* cache.loadThread(environmentId, projection.thread.id);
      expect(Option.map(saved, (snapshot) => snapshot.snapshotSequence)).toEqual(Option.some(100));
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

describe("saved thread readers without Web Locks", () => {
  it.live("lets a tab claim only the threads that no other tab reads", () =>
    Effect.gen(function* () {
      const reading = makeBrowserSavedThreadReaders(null);
      const trimming = makeBrowserSavedThreadReaders(null);
      const ref = (id: string) => ({
        environmentId: EnvironmentId.make("plain-http"),
        threadId: ThreadId.make(id),
      });
      yield* reading.hold(ref("read"));
      const claims = ["read", "unread"].map((id) => Effect.scoped(trimming.claim(ref(id))));
      expect(yield* Effect.all(claims, { concurrency: "unbounded" })).toEqual([false, true]);
    }),
  );
});
