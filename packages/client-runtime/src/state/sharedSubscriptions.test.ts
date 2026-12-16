import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as SharedSubscriptions from "./sharedSubscriptions.ts";

describe("SharedSubscriptions", () => {
  it.effect("runs once per key and gives a late reader the latest value", () =>
    Effect.gen(function* () {
      const runs: Array<string> = [];
      const values = yield* Queue.unbounded<number>();
      const follow = yield* SharedSubscriptions.make({
        lookup: (key: { readonly id: string }) => {
          runs.push(key.id);
          return Stream.fromQueue(values);
        },
        idleTimeToLive: "1 minute",
      });
      const first = yield* follow({ id: "a" }).pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Queue.offer(values, 1);
      expect(yield* Stream.runHead(follow({ id: "a" }))).toEqual(Option.some(1));
      yield* Queue.offer(values, 2);

      expect(yield* Fiber.join(first)).toEqual([1, 2]);
      expect(runs).toEqual(["a"]);
    }),
  );
});
