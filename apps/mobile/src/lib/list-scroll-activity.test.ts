import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";

import { isListScrolling, setListScrolling, waitUntilScrollIdle } from "./list-scroll-activity";

describe("list-scroll-activity", () => {
  it.effect("waits until all active scrollers settle", () =>
    Effect.gen(function* () {
      const ownerA = {};
      const ownerB = {};
      const settled = yield* Ref.make(false);

      expect(isListScrolling()).toBe(false);
      yield* waitUntilScrollIdle;

      setListScrolling(true, ownerA);
      setListScrolling(true, ownerB);
      expect(isListScrolling()).toBe(true);

      const waiter = yield* waitUntilScrollIdle.pipe(
        Effect.andThen(Ref.set(settled, true)),
        Effect.forkChild({ startImmediately: true }),
      );

      setListScrolling(false, ownerA);
      expect(isListScrolling()).toBe(true);
      expect(yield* Ref.get(settled)).toBe(false);

      setListScrolling(false, ownerB);
      expect(isListScrolling()).toBe(false);
      yield* Fiber.join(waiter);
      expect(yield* Ref.get(settled)).toBe(true);
    }),
  );
});
