import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { type Cargo, makeClientLink, type TrackedClientLink } from "./clientLink.ts";

const exchange = (link: TrackedClientLink, roundTripMs: number) =>
  Effect.gen(function* () {
    link.chunkSent("sample");
    yield* TestClock.adjust(roundTripMs);
    link.chunkReceived("sample");
  });

const board = (link: TrackedClientLink, cargo: Cargo) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkScoped(link.service.departure(cargo), {
      startImmediately: true,
    });
    return {
      left: Effect.andThen(
        TestClock.adjust(0),
        Effect.sync(() => fiber.pollUnsafe() !== undefined),
      ),
      done: Fiber.join(fiber),
    };
  });

describe("makeClientLink", () => {
  it.effect("holds nothing back on a fast link, with or without chunks in flight", () =>
    Effect.gen(function* () {
      const link = yield* makeClientLink;
      yield* exchange(link, 50);
      link.chunkSent("thread");
      assert.isTrue(yield* link.service.clear("live"));
      yield* (yield* board(link, "live")).done;
      yield* (yield* board(link, "ambient")).done;
    }),
  );

  it.effect("sends live updates on a slow link once the last chunk landed", () =>
    Effect.gen(function* () {
      const link = yield* makeClientLink;
      yield* exchange(link, 400);
      assert.isTrue(yield* link.service.clear("live"));
      link.chunkSent("thread");
      assert.isFalse(yield* link.service.clear("live"));
      const live = yield* board(link, "live");
      yield* TestClock.adjust("1 minute");
      assert.isFalse(yield* live.left);
      link.chunkReceived("thread");
      yield* live.done;
    }),
  );

  it.effect("counts an overdue ACK as a slow link before any slow round trip is measured", () =>
    Effect.gen(function* () {
      const link = yield* makeClientLink;
      yield* exchange(link, 50);
      link.chunkSent("thread");
      yield* TestClock.adjust(250);
      assert.isFalse(yield* link.service.clear("live"));
      link.streamEnded("thread");
      assert.isTrue(yield* link.service.clear("live"));
    }),
  );

  it.effect("lets ambient updates leave with the next message, or alone after five seconds", () =>
    Effect.gen(function* () {
      const link = yield* makeClientLink;
      yield* exchange(link, 400);
      const riding = yield* board(link, "ambient");
      yield* TestClock.adjust("4 seconds");
      assert.isFalse(yield* riding.left);
      link.departed();
      yield* riding.done;

      const alone = yield* board(link, "ambient");
      yield* TestClock.adjust("5 seconds");
      yield* alone.done;
    }),
  );
});
