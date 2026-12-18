import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Semaphore from "effect/Semaphore";

/**
 * Loads an in-memory cache from disk on demand, sharing one load between concurrent readers,
 * and drops it once it has been idle for `idleMs` with nothing left to save.
 */
export const makeIdleCache = Effect.fnUntraced(function* <E = never>(options: {
  readonly idleMs: number;
  readonly isLoaded: () => boolean;
  /** Scans running or changes not yet saved: the cache must stay in memory. */
  readonly isBusy: () => boolean;
  readonly load: Effect.Effect<void, E>;
  readonly evict: () => void;
  /** Held by saves, so an eviction never interleaves with one. */
  readonly persistLock: Semaphore.Semaphore;
}) {
  const scope = yield* Effect.scope;
  let loading: Deferred.Deferred<void, E> | undefined;
  let timer: Fiber.Fiber<void> | undefined;
  // Bumped by every cancel, so a timer forked before it can never evict.
  let generation = 0;
  let disposed = false;
  const idle = () => !disposed && loading === undefined && options.isLoaded() && !options.isBusy();

  const cancel = Effect.suspend(() => {
    generation += 1;
    const waiting = timer;
    timer = undefined;
    return waiting === undefined ? Effect.void : Fiber.interrupt(waiting);
  });

  /** Restarts the idle timer; call when activity ends or a save leaves nothing dirty. */
  const schedule = cancel.pipe(
    Effect.andThen(
      Effect.suspend(() => {
        if (!idle()) return Effect.void;
        const scheduled = generation;
        return Effect.interruptible(
          Effect.sleep(Duration.millis(options.idleMs)).pipe(
            Effect.andThen(
              options.persistLock.withPermit(
                Effect.sync(() => {
                  if (scheduled === generation && idle()) options.evict();
                }),
              ),
            ),
          ),
        ).pipe(
          Effect.forkIn(scope),
          Effect.flatMap((fiber) =>
            scheduled === generation
              ? Effect.sync(() => {
                  timer = fiber;
                })
              : Fiber.interrupt(fiber),
          ),
        );
      }),
    ),
  );

  // The load is forked so a reader that leaves cannot abandon it for the others.
  const ensureLoaded: Effect.Effect<void, E> = Effect.suspend(() => {
    if (options.isLoaded()) return Effect.void;
    return Effect.uninterruptible(
      Effect.suspend(() => {
        if (options.isLoaded()) return Effect.undefined;
        if (loading !== undefined) return Effect.succeed(loading);
        const created = Deferred.makeUnsafe<void, E>();
        loading = created;
        return options.load.pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              loading = undefined;
            }).pipe(Effect.andThen(schedule), Effect.andThen(Deferred.done(created, exit))),
          ),
          Effect.forkIn(scope),
          Effect.as(created),
        );
      }),
    ).pipe(
      Effect.flatMap((pending) => (pending === undefined ? Effect.void : Deferred.await(pending))),
    );
  });

  /** Stops scheduling before the owner's final save, which would otherwise start a timer. */
  const dispose = Effect.sync(() => {
    disposed = true;
  }).pipe(Effect.andThen(cancel));

  return { ensureLoaded, schedule, cancel, dispose } as const;
});
