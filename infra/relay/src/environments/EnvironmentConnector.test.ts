import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import { settleConnects } from "./EnvironmentConnector.ts";

describe("settleConnects", () => {
  it.effect("leaves a hung machine behind once another has connected, but not for a failure", () =>
    Effect.gen(function* () {
      const settling = yield* settleConnects(
        [
          ["off", Effect.fail("offline" as const)],
          ["fast", Effect.succeed("fast").pipe(Effect.delay("1 second"))],
          ["near", Effect.succeed("near").pipe(Effect.delay("1300 millis"))],
          ["hung", Effect.never],
        ],
        Duration.seconds(8),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1399 millis");
      expect(settling.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 millis");
      const results = yield* Fiber.join(settling);
      expect(Object.fromEntries(results)).toEqual({
        off: Result.fail("offline"),
        fast: Result.succeed("fast"),
        near: Result.succeed("near"),
      });
    }),
  );

  it.effect("keeps the answers it has at its limit, and reports a timeout for the rest", () =>
    Effect.gen(function* () {
      const settling = yield* settleConnects(
        [
          ["late", Effect.succeed("late").pipe(Effect.delay("4900 millis"))],
          ["hung", Effect.never],
        ],
        Duration.seconds(5),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("5 seconds");
      const results = yield* Fiber.join(settling);
      expect(results.get("late")).toEqual(Result.succeed("late"));
      expect(results.get("hung")).toMatchObject({
        failure: { _tag: "EnvironmentMintRequestTimedOut", environmentId: "hung" },
      });
    }),
  );
});
