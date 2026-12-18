import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

const IDLE_CACHE_EVICTION_MS = 5 * 60 * 1000;

/**
 * An in-memory copy of a cache file that is loaded on demand, with one load shared between
 * concurrent readers, and handed to `evict` once nothing has used it for five minutes.
 * Untraced: `load` and the readers that call `touch` carry their own spans.
 */
export const makeIdleCache = Effect.fnUntraced(function* <E>(options: {
  readonly isLoaded: () => boolean;
  /** Reads the file again on every run and leaves `isLoaded` true on success. */
  readonly load: Effect.Effect<void, E>;
  /** Drops the copy, unless a reader holds it or it has changes the file lacks. */
  readonly evict: Effect.Effect<void>;
}) {
  const scope = yield* Effect.scope;
  let loading: Deferred.Deferred<void, E> | undefined;
  let lastUsedAtMs = 0;
  let timerRunning = false;

  // One timer per burst of use: it sleeps out the remaining idle time instead of being restarted.
  const timer = Effect.gen(function* () {
    while (true) {
      const remainingMs = lastUsedAtMs + IDLE_CACHE_EVICTION_MS - (yield* Clock.currentTimeMillis);
      if (remainingMs <= 0) break;
      yield* Effect.sleep(Duration.millis(remainingMs));
    }
    timerRunning = false;
    yield* options.evict;
  });

  /** Call when a reader is done with the cache. A declined eviction waits for the next call. */
  const touch = Effect.gen(function* () {
    if (!options.isLoaded()) return;
    lastUsedAtMs = yield* Clock.currentTimeMillis;
    if (timerRunning) return;
    timerRunning = true;
    yield* Effect.forkIn(timer, scope);
  });

  // Register and fork atomically; forked so a reader that leaves cannot cancel a shared load.
  const ensureLoaded: Effect.Effect<void, E> = Effect.uninterruptible(
    Effect.suspend(() => {
      if (options.isLoaded()) return Effect.undefined;
      if (loading !== undefined) return Effect.succeed(loading);
      const created = Deferred.makeUnsafe<void, E>();
      loading = created;
      return options.load.pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            loading = undefined;
          }).pipe(Effect.andThen(touch), Effect.andThen(Deferred.done(created, exit))),
        ),
        Effect.forkIn(scope),
        Effect.as(created),
      );
    }),
  ).pipe(
    Effect.flatMap((pending) => (pending === undefined ? Effect.void : Deferred.await(pending))),
  );

  return { ensureLoaded, touch } as const;
});
