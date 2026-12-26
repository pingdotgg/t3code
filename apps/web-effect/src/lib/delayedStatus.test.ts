import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { delayedStatus } from "./delayedStatus.ts";

describe("delayedStatus", () => {
  it.effect("shows a status only after it holds, then keeps it a moment", () =>
    Effect.gen(function* () {
      const input = yield* Queue.unbounded<string | null>();
      const seen: Array<string | null> = [];
      const fiber = yield* delayedStatus(Stream.fromQueue(input)).pipe(
        Stream.runForEach((value) => Effect.sync(() => seen.push(value))),
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* Queue.offer(input, "syncing");
      yield* TestClock.adjust("100 millis");
      assert.notInclude(seen, "syncing");
      yield* TestClock.adjust("400 millis");
      assert.strictEqual(seen.at(-1), "syncing");
      // Cleared at once it would flash: it holds its minimum time first.
      yield* Queue.offer(input, null);
      yield* TestClock.adjust("100 millis");
      assert.strictEqual(seen.at(-1), "syncing");
      yield* TestClock.adjust("400 millis");
      assert.strictEqual(seen.at(-1), null);
      yield* Fiber.interrupt(fiber);
    }),
  );

  it.effect("a quick sync never shows", () =>
    Effect.gen(function* () {
      const input = yield* Queue.unbounded<string | null>();
      const seen: Array<string | null> = [];
      const fiber = yield* delayedStatus(Stream.fromQueue(input)).pipe(
        Stream.runForEach((value) => Effect.sync(() => seen.push(value))),
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* Queue.offer(input, "syncing");
      yield* TestClock.adjust("100 millis");
      yield* Queue.offer(input, null);
      yield* TestClock.adjust("1 second");
      assert.notInclude(seen, "syncing");
      yield* Fiber.interrupt(fiber);
    }),
  );
});
