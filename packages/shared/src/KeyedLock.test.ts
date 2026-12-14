import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";

import * as KeyedLock from "./KeyedLock.ts";

describe("KeyedLock", () => {
  it.effect("runs one holder of a key at a time, waiters in the order they queued", () =>
    Effect.gen(function* () {
      const lock = yield* KeyedLock.make<string>();
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const record = (event: string) => Ref.update(events, (current) => [...current, event]);
      const firstEntered = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();

      const first = yield* lock
        .withLock(
          "key",
          record("first:start").pipe(
            Effect.andThen(Deferred.succeed(firstEntered, undefined)),
            Effect.andThen(Deferred.await(releaseFirst)),
            Effect.andThen(record("first:end")),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(firstEntered);
      const second = yield* lock.withLock("key", record("second")).pipe(Effect.forkChild);
      const third = yield* lock.withLock("key", record("third")).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      assert.deepStrictEqual(yield* Ref.get(events), ["first:start"]);

      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Fiber.joinAll([first, second, third]);
      assert.deepStrictEqual(yield* Ref.get(events), [
        "first:start",
        "first:end",
        "second",
        "third",
      ]);
    }),
  );

  it.effect("runs holders of different keys concurrently", () =>
    Effect.gen(function* () {
      const lock = yield* KeyedLock.make<string>();
      const entered = yield* Queue.unbounded<string>();
      const release = yield* Deferred.make<void>();
      const hold = (key: string) =>
        lock.withLock(key, Queue.offer(entered, key).pipe(Effect.andThen(Deferred.await(release))));

      const holders = yield* Effect.forEach(["a", "b"], hold, { concurrency: "unbounded" }).pipe(
        Effect.forkChild,
      );
      const both = new Set([yield* Queue.take(entered), yield* Queue.take(entered)]);
      assert.deepStrictEqual(both, new Set(["a", "b"]));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holders);
    }),
  );

  it.effect("keeps no lock for a key once its holders and waiters are gone", () =>
    Effect.gen(function* () {
      const lock = yield* KeyedLock.make<string>();
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();

      const holder = yield* lock
        .withLock(
          "key",
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      const abandoned = yield* lock.withLock("key", Effect.void).pipe(Effect.forkChild);
      const waiting = yield* lock.withLock("key", Effect.void).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      assert.deepStrictEqual(yield* lock.activeKeys, ["key"]);

      yield* Fiber.interrupt(abandoned);
      assert.deepStrictEqual(yield* lock.activeKeys, ["key"]);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.joinAll([holder, waiting]);
      assert.strictEqual(
        yield* lock.withLock("other", Effect.fail("boom")).pipe(Effect.flip),
        "boom",
      );

      assert.deepStrictEqual(yield* lock.activeKeys, []);
    }),
  );

  it.effect("runner keeps each key's effects in run order and never holds up another key", () =>
    Effect.gen(function* () {
      const runner = yield* KeyedLock.makeRunner<string>();
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const record = (event: string) => Ref.update(events, (current) => [...current, event]);
      const release = yield* Deferred.make<void>();
      const otherRan = yield* Deferred.make<void>();
      const busyRan = yield* Deferred.make<void>();

      yield* runner.run("busy", Effect.andThen(Deferred.await(release), record("busy:1")));
      yield* runner.run("busy", record("busy:2"));
      yield* runner.run(
        "busy",
        Effect.andThen(record("busy:3"), Deferred.succeed(busyRan, undefined)).pipe(Effect.asVoid),
      );
      yield* runner.run(
        "other",
        Effect.andThen(record("other"), Deferred.succeed(otherRan, undefined)).pipe(Effect.asVoid),
      );
      yield* Deferred.await(otherRan);
      assert.deepStrictEqual(yield* Ref.get(events), ["other"]);

      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(busyRan);
      assert.deepStrictEqual(yield* Ref.get(events), ["other", "busy:1", "busy:2", "busy:3"]);
    }),
  );

  it.effect("runs the effect in the caller's scope", () =>
    Effect.gen(function* () {
      const lock = yield* KeyedLock.make<string>();
      const finalized = yield* Ref.make(false);
      const callerScope = yield* Scope.make();

      yield* lock
        .withLock(
          "key",
          Effect.addFinalizer(() => Ref.set(finalized, true)),
        )
        .pipe(Scope.provide(callerScope));
      assert.isFalse(yield* Ref.get(finalized));
      yield* Scope.close(callerScope, Exit.void);
      assert.isTrue(yield* Ref.get(finalized));
    }),
  );

  describe("makePriority", () => {
    const holdKey = (lock: KeyedLock.PriorityKeyedLock<string>) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const holder = yield* lock
          .withLock(
            "key",
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        return { holder, release: Deferred.succeed(release, undefined) };
      });

    it.effect("lets a foreground waiter pass queued background work, never the holder", () =>
      Effect.gen(function* () {
        const lock = yield* KeyedLock.makePriority<string>();
        const events = yield* Ref.make<ReadonlyArray<string>>([]);
        const record = (event: string) => Ref.update(events, (current) => [...current, event]);
        const { holder, release } = yield* holdKey(lock);

        const syncs = yield* Effect.forEach(["sync:1", "sync:2", "sync:3"], (event) =>
          lock.withBackgroundLock("key", record(event)).pipe(Effect.forkChild),
        );
        yield* Effect.yieldNow;
        assert.isUndefined(yield* lock.tryWithLock("key", record("busy").pipe(Effect.as(true))));
        assert.isTrue(yield* lock.tryWithLock("sibling", Effect.succeed(true)));
        const user = yield* lock.withLock("key", record("user")).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        assert.deepStrictEqual(yield* Ref.get(events), []);

        yield* release;
        yield* Fiber.joinAll([holder, user, ...syncs]);
        assert.deepStrictEqual(yield* Ref.get(events), ["user", "sync:1", "sync:2", "sync:3"]);
        assert.deepStrictEqual(yield* lock.activeKeys, []);
      }),
    );

    it.effect("keeps background work in the order it queued", () =>
      Effect.gen(function* () {
        const lock = yield* KeyedLock.makePriority<string>();
        const events = yield* Ref.make<ReadonlyArray<string>>([]);
        const record = (event: string) => Ref.update(events, (current) => [...current, event]);
        const { holder, release } = yield* holdKey(lock);

        const first = yield* lock
          .withBackgroundLock("key", record("child:1"))
          .pipe(Effect.forkChild);
        const user = yield* lock.withLock("key", record("user")).pipe(Effect.forkChild);
        const second = yield* lock
          .withBackgroundLock("key", record("child:2"))
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;

        yield* release;
        yield* Fiber.joinAll([holder, first, user, second]);
        assert.deepStrictEqual(yield* Ref.get(events), ["user", "child:1", "child:2"]);
      }),
    );

    it.effect("drains background work while foreground work keeps arriving", () =>
      Effect.gen(function* () {
        const lock = yield* KeyedLock.makePriority<string>();
        const events = yield* Ref.make<ReadonlyArray<string>>([]);
        const record = (event: string) => Ref.update(events, (current) => [...current, event]);
        const { holder, release } = yield* holdKey(lock);
        const lastUser = yield* Deferred.make<void>();

        const syncs = yield* Effect.forEach(["sync:1", "sync:2"], (event) =>
          lock.withBackgroundLock("key", record(event)).pipe(Effect.forkChild),
        );
        // Each user command queues another before it releases, so foreground never runs dry.
        const user = (index: number): Effect.Effect<void> =>
          lock.withLock(
            "key",
            record(`user:${index}`).pipe(
              Effect.andThen(
                index < 20
                  ? user(index + 1).pipe(Effect.forkDetach, Effect.asVoid)
                  : Deferred.succeed(lastUser, undefined),
              ),
              Effect.andThen(Effect.yieldNow),
            ),
          );
        yield* user(1).pipe(Effect.forkChild);
        yield* Effect.yieldNow;

        yield* release;
        yield* Fiber.joinAll([holder, ...syncs]);
        yield* Deferred.await(lastUser);
        // Background gets a turn after every eight foreground ones.
        const users = (from: number, to: number) =>
          Array.from({ length: to - from + 1 }, (_, offset) => `user:${from + offset}`);
        assert.deepStrictEqual(yield* Ref.get(events), [
          ...users(1, 8),
          "sync:1",
          ...users(9, 16),
          "sync:2",
          ...users(17, 20),
        ]);
      }),
    );

    it.effect("hands the lock on when a waiter is interrupted", () =>
      Effect.gen(function* () {
        const lock = yield* KeyedLock.makePriority<string>();
        const events = yield* Ref.make<ReadonlyArray<string>>([]);
        const record = (event: string) => Ref.update(events, (current) => [...current, event]);
        const { holder, release } = yield* holdKey(lock);

        const abandoned = yield* lock.withLock("key", record("abandoned")).pipe(Effect.forkChild);
        const sync = yield* lock.withBackgroundLock("key", record("sync")).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(abandoned);

        yield* release;
        yield* Fiber.joinAll([holder, sync]);
        assert.deepStrictEqual(yield* Ref.get(events), ["sync"]);
        assert.deepStrictEqual(yield* lock.activeKeys, []);
      }),
    );
  });
});
