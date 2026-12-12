import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { makeStaleWhileRevalidate } from "./staleWhileRevalidate.ts";

it.effect("computes once, then answers from memory until the ttl lapses", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const { read } = yield* makeStaleWhileRevalidate(
      Ref.updateAndGet(calls, (count) => count + 1),
      "60 seconds",
    );

    assert.equal(yield* read, 1);
    yield* TestClock.adjust("59 seconds");
    assert.equal(yield* read, 1);
    assert.equal(yield* Ref.get(calls), 1);
  }),
);

it.effect("serves the stale value while one background refresh replaces it", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const release = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    const refreshed = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
    const { read, settled } = yield* makeStaleWhileRevalidate(
      Effect.gen(function* () {
        const call = yield* Ref.updateAndGet(calls, (count) => count + 1);
        if (call > 1) {
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
          yield* Deferred.succeed(refreshed, yield* Effect.fiber);
        }
        return call;
      }),
      "60 seconds",
    );

    assert.equal(yield* read, 1);
    yield* TestClock.adjust("61 seconds");
    // The refresh is blocked, yet callers are answered immediately and only
    // one refresh starts however many callers arrive.
    assert.equal(yield* read, 1);
    assert.equal(yield* read, 1);
    yield* Deferred.await(started);
    assert.equal(yield* Ref.get(calls), 2);
    // A caller served the stale value can wait for the refresh it started.
    const waiting = yield* settled.pipe(Effect.forkChild({ startImmediately: true }));
    assert.isUndefined(waiting.pollUnsafe());

    yield* Deferred.succeed(release, undefined);
    assert.equal(yield* Fiber.join(waiting), 2);
    yield* Fiber.await(yield* Deferred.await(refreshed));
    assert.equal(yield* read, 2);
    assert.equal(yield* settled, 2);
    assert.equal(yield* Ref.get(calls), 2);
  }),
);

it.effect("starts over after a failed first scan", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const { read } = yield* makeStaleWhileRevalidate(
      Ref.updateAndGet(calls, (count) => count + 1).pipe(
        Effect.filterOrElse(
          (call) => call !== 1,
          () => Effect.die("probe crashed"),
        ),
      ),
      "60 seconds",
    );

    assert.isTrue(Exit.isFailure(yield* Effect.exit(read)));
    assert.equal(yield* read, 2);
  }),
);
