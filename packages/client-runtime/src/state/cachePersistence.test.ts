import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as Persistence from "../platform/persistence.ts";
import { runCachePersistence } from "./cachePersistence.ts";

describe("runCachePersistence", () => {
  it.effect("saves the latest value once the platform's first save delay has passed", () =>
    Effect.gen(function* () {
      const queue = yield* Queue.sliding<number>(1);
      const saved: Array<number> = [];
      yield* runCachePersistence(queue, (value) =>
        Effect.sync(() => {
          saved.push(value);
        }),
      ).pipe(
        Effect.provideService(Persistence.FirstCacheSaveDelay, "3 seconds"),
        Effect.forkScoped,
      );
      yield* Queue.offer(queue, 1);
      yield* TestClock.adjust("500 millis");
      yield* Queue.offer(queue, 2);
      yield* TestClock.adjust("2 seconds");
      expect(saved).toEqual([]);
      yield* TestClock.adjust("500 millis");
      expect(saved).toEqual([2]);
    }),
  );
});
