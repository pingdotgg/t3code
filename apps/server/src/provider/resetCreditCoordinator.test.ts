import { assert, describe, it } from "@effect/vitest";
import { applyUsageLimitsUpdate } from "@t3tools/provider-core/server/usageLimits";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as ResetCreditCoordinator from "./resetCreditCoordinator.ts";

describe("ResetCreditCoordinator", () => {
  it.effect("re-sends the same idempotency key after a failed attempt, then clears it", () =>
    Effect.gen(function* () {
      const { redeem } = yield* ResetCreditCoordinator.ResetCreditCoordinator;
      const keys = yield* Ref.make<ReadonlyArray<string>>([]);
      const attempts = yield* Ref.make(0);
      const consume = (key: string) =>
        Effect.gen(function* () {
          yield* Ref.update(keys, (seen) => [...seen, key]);
          const attempt = yield* Ref.updateAndGet(attempts, (n) => n + 1);
          if (attempt === 1) return yield* Effect.fail("timed out" as const);
          return "reset" as const;
        });

      const first = yield* redeem("acct", consume).pipe(Effect.result);
      assert.isTrue(first._tag === "Failure");
      const second = yield* redeem("acct", consume);
      assert.strictEqual(second, "reset");
      yield* redeem("acct", consume);

      const seen = yield* Ref.get(keys);
      assert.strictEqual(seen.length, 3);
      assert.strictEqual(seen[0], seen[1]);
      assert.notStrictEqual(seen[1], seen[2]);
    }).pipe(Effect.provide(ResetCreditCoordinator.layerTest)),
  );

  it.effect("starts a fresh attempt after a settled failure", () =>
    Effect.gen(function* () {
      const { redeem } = yield* ResetCreditCoordinator.ResetCreditCoordinator;
      const keys = yield* Ref.make<ReadonlyArray<string>>([]);
      const consume = (key: string) =>
        Ref.update(keys, (seen) => [...seen, key]).pipe(
          Effect.andThen(Effect.fail("cooldown" as const)),
        );
      const isSettled = (error: "cooldown") => error === "cooldown";

      yield* redeem("acct", consume, isSettled).pipe(Effect.result);
      yield* redeem("acct", consume, isSettled).pipe(Effect.result);

      const seen = yield* Ref.get(keys);
      assert.strictEqual(seen.length, 2);
      assert.notStrictEqual(seen[0], seen[1]);
    }).pipe(Effect.provide(ResetCreditCoordinator.layerTest)),
  );

  it.effect("serialises concurrent redemptions on the same account, not per caller", () =>
    Effect.gen(function* () {
      const { redeem } = yield* ResetCreditCoordinator.ResetCreditCoordinator;
      const release = yield* Deferred.make<void>();
      const inFlight = yield* Ref.make(0);
      const peak = yield* Ref.make(0);
      const consume = () =>
        Effect.gen(function* () {
          const now = yield* Ref.updateAndGet(inFlight, (n) => n + 1);
          yield* Ref.update(peak, (p) => Math.max(p, now));
          yield* Deferred.await(release);
          yield* Ref.update(inFlight, (n) => n - 1);
          return "reset" as const;
        });

      const a = yield* redeem("acct", consume).pipe(Effect.forkChild);
      const b = yield* redeem("acct", consume).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(a);
      yield* Fiber.join(b);

      assert.strictEqual(yield* Ref.get(peak), 1);
    }).pipe(Effect.provide(ResetCreditCoordinator.layerTest)),
  );

  it.effect("re-probes after a reset until the limits are fresh, then gives up", () =>
    Effect.gen(function* () {
      const limits = (checkedAt: string, usedPercent: number) => ({
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", kind: "weekly" as const, label: "Weekly", usedPercent }],
        },
      });
      const live = limits("live", 40);
      const staleProbe = limits("stale", 80);
      const duringRetry = {
        usageLimits: applyUsageLimitsUpdate({
          previous: staleProbe.usageLimits,
          update: limits("tick", 0).usageLimits,
          checkedAt: "tick",
        }),
      };
      const run = (freshFrom: number) =>
        Effect.gen(function* () {
          const probes = yield* Ref.make(0);
          const refresh = Ref.updateAndGet(probes, (n) => n + 1).pipe(
            // A failed retry republishes a tick based on the preceding successful probe.
            Effect.map((n) => {
              if (n === 1) return live;
              if (n === 2) return staleProbe;
              if (n === 3) return duringRetry;
              return limits(`t${n}`, n >= freshFrom ? 0 : 80);
            }),
          );
          const fiber = yield* ResetCreditCoordinator.refreshAfterRedemption({
            outcome: "reset",
            before: limits("t0", 80),
            getSnapshot: Effect.succeed(live),
            refresh,
          }).pipe(Effect.forkChild);
          yield* TestClock.adjust("1 minute");
          return { confirmed: yield* Fiber.join(fiber), probes: yield* Ref.get(probes) };
        });

      assert.deepStrictEqual(yield* run(4), { confirmed: true, probes: 4 });
      assert.deepStrictEqual(yield* run(Infinity), { confirmed: false, probes: 4 });
    }),
  );
});
