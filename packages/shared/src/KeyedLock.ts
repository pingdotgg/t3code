import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Ref from "effect/Ref";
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
export const make = Effect.fn("KeyedLock.make")(function* <Key>(): Effect.fn.Return<
  KeyedLock<Key>
> {
  const locks = yield* Ref.make<ReadonlyMap<Key, LockEntry>>(new Map());

  const acquire = (key: Key) =>
    Effect.flatMap(Semaphore.make(1), (candidate) =>
      Ref.modify(locks, (current) => {
        const existing = current.get(key);
        const semaphore = existing?.semaphore ?? candidate;
        const next = new Map(current);
        next.set(key, { semaphore, users: (existing?.users ?? 0) + 1 });
        return [semaphore, next] as const;
      }),
    );

  const release = (key: Key) =>
    Ref.update(locks, (current) => {
      const existing = current.get(key);
      if (existing === undefined) return current;
      const next = new Map(current);
      if (existing.users === 1) {
        next.delete(key);
      } else {
        next.set(key, { ...existing, users: existing.users - 1 });
      }
      return next;
    });

  return {
    withLock: (key, effect) =>
      Effect.acquireUseRelease(
        acquire(key),
        (semaphore) => semaphore.withPermit(effect),
        () => release(key),
      ),
    activeKeys: Effect.map(Ref.get(locks), (current) => Array.from(current.keys())),
  } satisfies KeyedLock<Key>;
});

export interface PriorityKeyedLock<Key> extends KeyedLock<Key> {
  /** Skip a busy key without queuing behind it while holding another lock. */
  readonly tryWithLock: <A, E, R>(
    key: Key,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A | undefined, E, R>;
  /** `withLock` for work nobody waits on: a waiting `withLock` caller is let in first. */
  readonly withBackgroundLock: <A, E, R>(
    key: Key,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
}

interface PriorityWaiter {
  readonly grant: Deferred.Deferred<void>;
  granted: boolean;
}

interface PriorityEntry {
  readonly waiting: Array<PriorityWaiter>;
  readonly background: Array<PriorityWaiter>;
  /** `withLock` grants in a row while background work waited. */
  overtaken: number;
}

// Each background turn comes after at most this many foreground ones while both wait.
const MAX_OVERTAKES = 8;

/**
 * A `make` whose waiters form two FIFO lanes. On release a `withLock` waiter goes before
 * background ones, but only `MAX_OVERTAKES` times in a row, so background still drains under a
 * steady stream of foreground work. A holder is never interrupted, and each lane keeps its own
 * order. Not reentrant.
 */
export const makePriority = <Key>(): Effect.Effect<PriorityKeyedLock<Key>> =>
  Effect.sync(() => {
    // Present while held; the holder is implicit.
    const entries = new Map<Key, PriorityEntry>();

    const handOff = (key: Key) => {
      const entry = entries.get(key);
      if (entry === undefined) return;
      const takeBackground =
        entry.background.length > 0 &&
        (entry.waiting.length === 0 || entry.overtaken >= MAX_OVERTAKES);
      const next = takeBackground ? entry.background.shift() : entry.waiting.shift();
      if (next === undefined) {
        entries.delete(key);
        return;
      }
      entry.overtaken = takeBackground || entry.background.length === 0 ? 0 : entry.overtaken + 1;
      next.granted = true;
      Deferred.doneUnsafe(next.grant, Exit.void);
    };

    const enqueue = (key: Key, background: boolean): PriorityWaiter | undefined => {
      const entry = entries.get(key);
      if (entry === undefined) {
        entries.set(key, { waiting: [], background: [], overtaken: 0 });
        return undefined;
      }
      const waiter: PriorityWaiter = { grant: Deferred.makeUnsafe<void>(), granted: false };
      (background ? entry.background : entry.waiting).push(waiter);
      return waiter;
    };

    const abandon = (key: Key, waiter: PriorityWaiter) =>
      Effect.sync(() => {
        if (waiter.granted) return handOff(key);
        const entry = entries.get(key);
        if (entry === undefined) return;
        for (const lane of [entry.waiting, entry.background]) {
          const index = lane.indexOf(waiter);
          if (index >= 0) lane.splice(index, 1);
        }
      });

    const withLane =
      (background: boolean) =>
      <A, E, R>(key: Key, effect: Effect.Effect<A, E, R>) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.suspend(() => {
            const waiter = enqueue(key, background);
            const acquired =
              waiter === undefined
                ? Effect.void
                : restore(Deferred.await(waiter.grant)).pipe(
                    Effect.onInterrupt(() => abandon(key, waiter)),
                  );
            return Effect.andThen(
              acquired,
              restore(effect).pipe(Effect.ensuring(Effect.sync(() => handOff(key)))),
            );
          }),
        );

    return {
      withLock: withLane(false),
      tryWithLock: (key, effect) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.suspend(() => {
            if (entries.has(key)) return Effect.undefined;
            enqueue(key, false);
            return restore(effect).pipe(Effect.ensuring(Effect.sync(() => handOff(key))));
          }),
        ),
      withBackgroundLock: withLane(true),
      activeKeys: Effect.sync(() => Array.from(entries.keys())),
    } satisfies PriorityKeyedLock<Key>;
  });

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
