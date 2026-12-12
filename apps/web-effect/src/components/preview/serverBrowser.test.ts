import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { holdStream, nextFrameCap, StreamRefused } from "./serverBrowser.ts";

// A connection that logs its life and ends as `outcome` says for its attempt number.
const connections = (outcome: (attempt: number) => "refused" | "open") => {
  const log: Array<string> = [];
  let attempts = 0;
  const connect = Effect.gen(function* () {
    const attempt = (attempts += 1);
    yield* Effect.acquireRelease(
      Effect.sync(() => log.push(`open ${attempt}`)),
      () => Effect.sync(() => log.push(`close ${attempt}`)),
    );
    if (outcome(attempt) === "refused") return yield* new StreamRefused();
    return yield* Effect.never;
  });
  return { log, connect };
};

it.effect("retries a refused stream after 1 s then 2 s, closing each client first", () =>
  Effect.gen(function* () {
    const { log, connect } = connections(() => "refused");
    const fiber = yield* holdStream(connect).pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("999 millis");
    expect(log).toEqual(["open 1", "close 1"]);
    yield* TestClock.adjust("1 millis");
    expect(log).toEqual(["open 1", "close 1", "open 2", "close 2"]);
    yield* TestClock.adjust("2 seconds");
    expect(yield* Fiber.join(fiber)).toBeInstanceOf(StreamRefused);
    expect(log).toEqual(["open 1", "close 1", "open 2", "close 2", "open 3", "close 3"]);
  }),
);

it.effect("releases the reconnected client and cancels a pending retry when the mount goes", () =>
  Effect.gen(function* () {
    const live = connections((attempt) => (attempt === 1 ? "refused" : "open"));
    const connected = yield* holdStream(live.connect).pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    yield* Fiber.interrupt(connected);
    expect(live.log).toEqual(["open 1", "close 1", "open 2", "close 2"]);

    const waiting = connections(() => "refused");
    const backingOff = yield* holdStream(waiting.connect).pipe(Effect.forkChild);
    yield* TestClock.adjust("500 millis");
    yield* Fiber.interrupt(backingOff);
    yield* TestClock.adjust("1 minute");
    expect(waiting.log).toEqual(["open 1", "close 1"]);
  }),
);

it("caps frames at the panel's device pixels, shrinking only once it is clearly smaller", () => {
  const first = nextFrameCap(null, { width: 400, height: 300 }, 2);
  expect(first).toEqual({ width: 800, height: 600 });
  // A small shrink keeps the cap, so the stream does not reconnect on layout jitter.
  expect(nextFrameCap(first, { width: 380, height: 290 }, 2)).toBe(first);
  expect(nextFrameCap(first, { width: 300, height: 300 }, 2)).toEqual({ width: 600, height: 600 });
  expect(nextFrameCap(first, { width: 500, height: 300 }, 2)).toEqual({ width: 1000, height: 600 });
});
