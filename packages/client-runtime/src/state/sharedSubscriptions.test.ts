import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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
      const sawFirst = yield* Deferred.make<void>();
      const follow = yield* SharedSubscriptions.make({
        lookup: (key: { readonly id: string }) => {
          runs.push(key.id);
          return Stream.fromQueue(values);
        },
        idleTimeToLive: "1 minute",
      });
      const first = yield* follow({ id: "a" }).pipe(
        Stream.tap((value) => (value === 1 ? Deferred.succeed(sawFirst, undefined) : Effect.void)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Queue.offer(values, 1);
      yield* Deferred.await(sawFirst);
      expect(yield* Stream.runHead(follow({ id: "a" }))).toEqual(Option.some(1));
      yield* Queue.offer(values, 2);

      expect(yield* Fiber.join(first)).toEqual([1, 2]);
      expect(runs).toEqual(["a"]);
    }),
  );

  it.effect(
    "invalidates failed runs so the next reader retries instead of caching the failure",
    () =>
      Effect.gen(function* () {
        let attempt = 0;
        const follow = yield* SharedSubscriptions.make({
          lookup: (_key: { readonly id: string }) => {
            attempt += 1;
            return attempt === 1 ? Stream.fail("boom" as const) : Stream.make(42);
          },
          idleTimeToLive: "5 minutes",
        });

        const failed = yield* Effect.exit(Stream.runHead(follow({ id: "a" })));
        expect(Exit.isFailure(failed)).toBe(true);

        expect(yield* Stream.runHead(follow({ id: "a" }))).toEqual(Option.some(42));
        expect(attempt).toBe(2);
      }),
  );
});
