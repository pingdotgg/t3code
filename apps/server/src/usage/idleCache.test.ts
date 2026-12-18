import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { makeIdleCache } from "./idleCache.ts";

const makeCache = Effect.gen(function* () {
  const state = { loaded: false, loads: 0, busy: false };
  const gate = yield* Deferred.make<void>();
  const cache = yield* makeIdleCache({
    isLoaded: () => state.loaded,
    load: Deferred.await(gate).pipe(
      Effect.andThen(
        Effect.sync(() => {
          state.loads += 1;
          state.loaded = true;
        }),
      ),
    ),
    evict: Effect.sync(() => {
      if (!state.busy) state.loaded = false;
    }),
  });
  return { state, gate, cache };
});

describe("makeIdleCache", () => {
  it.effect("shares one load between concurrent readers", () =>
    Effect.gen(function* () {
      const { state, gate, cache } = yield* makeCache;
      const readers = yield* Effect.forkChild(
        Effect.all([cache.ensureLoaded, cache.ensureLoaded], { concurrency: 2 }),
      );
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(readers);
      assert.strictEqual(state.loads, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("evicts five minutes after the last use and loads again on demand", () =>
    Effect.gen(function* () {
      const { state, gate, cache } = yield* makeCache;
      yield* Deferred.succeed(gate, undefined);
      yield* cache.ensureLoaded;

      yield* TestClock.adjust("4 minutes");
      yield* cache.touch;
      yield* TestClock.adjust("4 minutes");
      assert.isTrue(state.loaded);
      yield* TestClock.adjust("1 minute");
      assert.isFalse(state.loaded);

      yield* cache.ensureLoaded;
      assert.strictEqual(state.loads, 2);
    }).pipe(Effect.scoped),
  );

  it.effect("tries a declined eviction again after the next use", () =>
    Effect.gen(function* () {
      const { state, gate, cache } = yield* makeCache;
      yield* Deferred.succeed(gate, undefined);
      yield* cache.ensureLoaded;
      state.busy = true;
      yield* TestClock.adjust("5 minutes");
      assert.isTrue(state.loaded);

      state.busy = false;
      yield* cache.touch;
      yield* TestClock.adjust("5 minutes");
      assert.isFalse(state.loaded);
    }).pipe(Effect.scoped),
  );
});
