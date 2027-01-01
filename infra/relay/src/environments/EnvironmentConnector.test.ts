import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import { settleConnects } from "./EnvironmentConnector.ts";

describe("settleConnects", () => {
  it.effect("leaves a hung machine behind once another has connected, but not for a failure", () =>
    Effect.gen(function* () {
      const settling = yield* settleConnects([
        ["off", Effect.fail("offline" as const)],
        ["fast", Effect.succeed("fast").pipe(Effect.delay("1 second"))],
        ["near", Effect.succeed("near").pipe(Effect.delay("1300 millis"))],
        ["hung", Effect.never],
      ]).pipe(Effect.forkChild({ startImmediately: true }));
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

  it.effect("reports a timeout of its own when no machine answers", () =>
    Effect.gen(function* () {
      const settling = yield* settleConnects([["hung", Effect.never]]).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("8 seconds");
      const results = yield* Fiber.join(settling);
      expect(results.get("hung")).toMatchObject({
        failure: { _tag: "EnvironmentMintRequestTimedOut", environmentId: "hung" },
      });
    }),
  );
});
