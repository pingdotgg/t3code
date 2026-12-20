import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderLatestVersions from "./ProviderLatestVersions.ts";

describe("ProviderLatestVersions", () => {
  it.effect("concurrent misses for one key share a single lookup", () =>
    Effect.gen(function* () {
      const latestVersions = yield* ProviderLatestVersions.make();
      const release = yield* Deferred.make<void>();
      let lookups = 0;
      const lookup = Effect.suspend(() => {
        lookups += 1;
        return Deferred.await(release).pipe(Effect.as("2.0.0"));
      });

      const callers = yield* Effect.forEach([1, 2, 3], () =>
        Effect.forkChild(latestVersions.cached("@example/cli", lookup), {
          startImmediately: true,
        }),
      );
      yield* Deferred.succeed(release, undefined);
      expect(yield* Effect.forEach(callers, Fiber.join)).toEqual(["2.0.0", "2.0.0", "2.0.0"]);
      expect(lookups).toBe(1);
    }),
  );

  it.effect("interrupting the owner leaves the shared lookup running for its waiters", () =>
    Effect.gen(function* () {
      const latestVersions = yield* ProviderLatestVersions.make();
      const release = yield* Deferred.make<void>();
      let lookups = 0;
      const lookup = Effect.suspend(() => {
        lookups += 1;
        return Deferred.await(release).pipe(Effect.as("2.0.0"));
      });

      const owner = yield* Effect.forkChild(latestVersions.cached("@example/cli", lookup), {
        startImmediately: true,
      });
      const waiter = yield* Effect.forkChild(latestVersions.cached("@example/cli", lookup), {
        startImmediately: true,
      });
      yield* Fiber.interrupt(owner);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(waiter)).toBe("2.0.0");
      expect(yield* latestVersions.cached("@example/cli", lookup)).toBe("2.0.0");
      expect(lookups).toBe(1);
    }),
  );

  it.effect("falls back to last known version on null and anchors TTLs to lookup completion", () =>
    Effect.gen(function* () {
      const latestVersions = yield* ProviderLatestVersions.make();
      const responses: Array<string | null> = ["2.0.0", null, "2.1.0", "2.2.0"];
      let release: Deferred.Deferred<void> | undefined;
      let lookups = 0;
      const lookup = Effect.suspend(() => {
        const next = responses[lookups] ?? null;
        lookups += 1;
        const gate = release;
        release = undefined;
        return gate ? Deferred.await(gate).pipe(Effect.as(next)) : Effect.succeed(next);
      });

      expect(yield* latestVersions.cached("@example/cli", lookup)).toBe("2.0.0");
      yield* latestVersions.invalidate("@example/cli");

      // A slow null lookup keeps MISSING_TTL from completion while fallbackToStale and lastKnown retain 2.0.0.
      const nullGate = yield* Deferred.make<void>();
      release = nullGate;
      const slowNull = yield* Effect.forkChild(
        latestVersions.cached("@example/cli", lookup, { fallbackToStale: true }),
        { startImmediately: true },
      );
      yield* TestClock.adjust("1 minute");
      yield* Deferred.succeed(nullGate, undefined);
      expect(yield* Fiber.join(slowNull)).toBe("2.0.0");
      expect(yield* latestVersions.lastKnown("@example/cli")).toBe("2.0.0");
      yield* TestClock.adjust("1 second");
      expect(yield* latestVersions.cached("@example/cli", lookup)).toBeNull();
      expect(lookups).toBe(2);

      // Once MISSING_TTL elapses from completion, a slow positive lookup keeps FOUND_TTL from completion.
      yield* TestClock.adjust("59 seconds");
      const foundGate = yield* Deferred.make<void>();
      release = foundGate;
      const slowFound = yield* Effect.forkChild(
        latestVersions.cached("@example/cli", lookup, { fallbackToStale: true }),
        { startImmediately: true },
      );
      yield* TestClock.adjust("10 minutes");
      yield* Deferred.succeed(foundGate, undefined);
      expect(yield* Fiber.join(slowFound)).toBe("2.1.0");
      yield* TestClock.adjust("51 minutes");
      expect(yield* latestVersions.cached("@example/cli", lookup)).toBe("2.1.0");
      expect(lookups).toBe(3);

      yield* TestClock.adjust("10 minutes");
      expect(yield* latestVersions.cached("@example/cli", lookup)).toBe("2.2.0");
      expect(lookups).toBe(4);
    }),
  );
});
