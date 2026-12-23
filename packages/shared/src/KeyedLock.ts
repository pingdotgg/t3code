import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { Quiescence } from "./Quiescence.ts";

export interface KeyedLock<Key> {
  readonly withLock: <A, E, R>(key: Key, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly activeKeys: Effect.Effect<ReadonlyArray<Key>>;
}

interface LockEntry {
  readonly semaphore: Semaphore.Semaphore;
  readonly users: number;
}

/**
 * Not reentrant: taking a key while already holding it deadlocks.
 */
export const makeUnsafe = <Key>(): KeyedLock<Key> => {
  const locks = new Map<Key, LockEntry>();

  const acquire = (key: Key) =>
    Effect.flatMap(Semaphore.make(1), (candidate) =>
      Effect.sync(() => {
        const existing = locks.get(key);
        const semaphore = existing?.semaphore ?? candidate;
        locks.set(key, { semaphore, users: (existing?.users ?? 0) + 1 });
        return semaphore;
      }),
    );

  const release = (key: Key) =>
    Effect.sync(() => {
      const existing = locks.get(key);
      if (existing === undefined) return;
      if (existing.users === 1) {
        locks.delete(key);
      } else {
        locks.set(key, { ...existing, users: existing.users - 1 });
      }
    });

  return {
    withLock: (key, effect) =>
      Effect.acquireUseRelease(
        acquire(key),
        (semaphore) => semaphore.withPermit(effect),
        () => release(key),
      ),
    activeKeys: Effect.sync(() => Array.from(locks.keys())),
  };
};

/** Not reentrant, like `makeUnsafe`. */
export const make = <Key>(): Effect.Effect<KeyedLock<Key>> => Effect.sync(() => makeUnsafe<Key>());

export interface KeyedRunner<Key> {
  /** Forks `effect` to run once every effect passed earlier for `key` has finished. */
  readonly run: <R>(
    key: Key,
    effect: Effect.Effect<void, never, R>,
  ) => Effect.Effect<void, never, R>;
}

/**
 * For a stream consumer whose handler waits on a per-key lock: a busy key delays only its own
 * later effects. The forked fiber starts immediately, so it queues on the key's FIFO semaphore
 * before `run` returns; that keeps each key's effects in `run` order.
 */
export const makeRunner = Effect.fn("KeyedLock.makeRunner")(function* <Key>(): Effect.fn.Return<
  KeyedRunner<Key>,
  never,
  Scope.Scope
> {
  const lock = yield* make<Key>();
  const fibers = yield* FiberSet.make<void, never>();
  const quiescence = yield* Quiescence;
  return {
    run: (key, effect) =>
      Effect.suspend(() => {
        const release = quiescence.enqueue();
        return FiberSet.run(
          fibers,
          quiescence
            .busy(Effect.sync(release).pipe(Effect.andThen(lock.withLock(key, effect))))
            .pipe(Effect.ensuring(Effect.sync(release))),
          { startImmediately: true },
        ).pipe(
          Effect.onInterrupt(() => Effect.sync(release)),
          Effect.asVoid,
        );
      }),
  } satisfies KeyedRunner<Key>;
});
