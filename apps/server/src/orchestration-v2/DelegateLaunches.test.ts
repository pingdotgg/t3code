import { assert, describe, it } from "@effect/vitest";
import { ProviderThreadId, RunAttemptId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2LaunchRefusalReason,
  OrchestrationV2ProviderFailure,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";

const instanceId = ProviderInstanceId.make("claudeAgent");
const request = { instanceId, model: "opus", newLaunch: true };
const attempt = (name: string) => RunAttemptId.make(`attempt:${name}`);
const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const observe = Effect.fnUntraced(function* (
  failure: Partial<OrchestrationV2ProviderFailure>,
  options: {
    readonly retryDelayMs?: number;
    readonly modelResetAt?: string;
  } = {},
) {
  const launches = yield* DelegateLaunches.DelegateLaunches;
  const now = yield* DateTime.now;
  yield* launches.observe(
    instanceId,
    {
      id: TurnItemId.make("item:limit"),
      providerThreadId: ProviderThreadId.make("provider-thread:limit"),
      startedAt: now,
      updatedAt: now,
      status: options.retryDelayMs === undefined ? "failed" : "running",
      failure: {
        class: "transport_error",
        code: "429",
        message: "429 Too Many Requests",
        retryable: true,
        ...failure,
      },
      ...(options.retryDelayMs === undefined
        ? {}
        : { retry: { attempt: 1, maxAttempts: null, retryDelayMs: options.retryDelayMs } }),
    },
    {
      timedRetries: new Map(),
      model: "opus",
      ...(options.modelResetAt === undefined
        ? {}
        : { modelCooldown: { model: "opus", resetAt: options.modelResetAt } }),
    },
  );
});

const refusal = <A, R>(
  effect: Effect.Effect<A, DelegateLaunches.DelegateLaunchRefusedError, R>,
): Effect.Effect<
  { readonly reason: OrchestrationV2LaunchRefusalReason; readonly retryAt?: string },
  A,
  R
> => Effect.map(Effect.flip(effect), (error) => error.refusal);

describe("DelegateLaunches", () => {
  const layerTest = Layer.fresh(
    DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
  );

  // Each block ends at 1 hour. Nothing here advances the clock before the refusal, so a launch
  // that waited for its block would hang the test.
  it.effect.each([
    {
      block: "the account's quota",
      reason: "usage_limit",
      hit: observe({ class: "usage_limit", code: null, resetAt: at(3_600_000) }),
      siblingModelBlocked: true,
    },
    {
      block: "the model's quota",
      reason: "model_usage_limit",
      hit: observe({ class: "usage_limit", code: null }, { modelResetAt: at(3_600_000) }),
      siblingModelBlocked: false,
    },
    {
      block: "the provider's retry delay",
      reason: "provider_rate_limit",
      hit: observe({}, { retryDelayMs: 3_600_000 }),
      siblingModelBlocked: true,
    },
  ] as const)(
    "refuses at once while $block is spent, and starts once it ends",
    ({ reason, hit, siblingModelBlocked }) =>
      Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        yield* hit;
        const expected = { reason, retryAt: at(3_600_000) };
        assert.deepEqual(yield* refusal(launches.check(instanceId, "opus")), expected);
        assert.deepEqual(
          yield* refusal(Effect.scoped(launches.acquire(attempt("new"), request))),
          expected,
        );
        // Accepted work that starts again is told the same.
        assert.deepEqual(
          yield* refusal(
            Effect.scoped(launches.acquire(attempt("again"), { ...request, newLaunch: false })),
          ),
          expected,
        );
        const sibling = yield* Effect.exit(launches.check(instanceId, "haiku"));
        assert.equal(sibling._tag, siblingModelBlocked ? "Failure" : "Success");
        yield* launches.check(ProviderInstanceId.make("codex"), "opus");

        yield* TestClock.adjust("1 hour");
        const { valid } = yield* launches.acquire(attempt("later"), request);
        assert.isTrue(yield* valid);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("refuses a launch over the starting cap, then admits one once an agent runs", () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const ids = Array.from({ length: DelegateLaunches.MAX_STARTING_DELEGATES }, (_, index) =>
        attempt(String(index)),
      );
      for (const id of ids) {
        const { valid } = yield* launches.acquire(id, request);
        assert.isTrue(yield* valid);
      }
      const over = launches.acquire(attempt("over"), request);
      // Nothing says when a boot ends, so there is no time to give.
      assert.deepEqual(yield* refusal(over), { reason: "capacity" });
      // The cap is not a reason to drop work a restart or a follow-up already accepted.
      yield* Effect.scoped(launches.acquire(attempt("resent"), { ...request, newLaunch: false }));

      yield* launches.accepted(ids[0]!);
      yield* over;
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("spaces a few launches after a brief rate limit and refuses the rest", () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      yield* observe({});
      const admitted: Array<string> = [];
      const batch = yield* Effect.forEach(
        ["a", "b", "c"],
        (name) =>
          launches.acquire(attempt(name), request).pipe(
            Effect.tap(() => Effect.sync(() => admitted.push(name))),
            Effect.exit,
          ),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped);
      yield* TestClock.adjust(1_999);
      assert.deepEqual(admitted, []);
      yield* TestClock.adjust(1);
      assert.deepEqual(admitted, ["a"]);
      yield* TestClock.adjust(2_000);
      assert.deepEqual(admitted, ["a", "b"]);
      const [, , last] = yield* Fiber.join(batch);
      assert.deepEqual(yield* refusal(last!), { reason: "capacity", retryAt: at(6_000) });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a limit that lands after admission stops the launch before its provider opens", () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const admission = yield* launches.acquire(attempt("late"), request);
      yield* observe({ class: "usage_limit", code: null, resetAt: at(3_600_000) });
      assert.isFalse(yield* admission.valid);
      assert.deepEqual(yield* refusal(admission.retry), {
        reason: "usage_limit",
        retryAt: at(3_600_000),
      });
      assert.isFalse(yield* admission.valid);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
