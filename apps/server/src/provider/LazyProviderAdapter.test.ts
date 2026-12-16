import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

import { makeLazyProviderAdapter } from "./LazyProviderAdapter.ts";
import { cacheSuccessfulEffect } from "./SuccessfulEffectCache.ts";

const instanceId = ProviderInstanceId.make("lazy-provider-test");
const driver = ProviderDriverKind.make("lazyProviderTest");

const makeConcreteAdapter = (
  input: Partial<ProviderAdapter.ProviderAdapter["Service"]> = {},
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.die("getCapabilities is not used by this fixture"),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("openSession is not used by this fixture"),
  ...input,
});

describe("LazyProviderAdapter", () => {
  it.effect("constructs the provider runtime once, on first use", () =>
    Effect.gen(function* () {
      let loads = 0;
      const load = yield* cacheSuccessfulEffect(
        Effect.sync(() => {
          loads += 1;
          return makeConcreteAdapter({
            needsOwnTurn: () => Effect.succeed(true),
          });
        }),
      );
      const adapter = makeLazyProviderAdapter({
        instanceId,
        driver,
        hasNeedsOwnTurn: true,
        load,
      });

      assert.strictEqual(loads, 0);
      const needsOwnTurn = adapter.needsOwnTurn;
      if (needsOwnTurn === undefined) return assert.fail("needsOwnTurn is missing");
      assert.strictEqual(
        yield* needsOwnTurn({
          text: "continue",
          providerThreadId: ProviderThreadId.make("provider-thread"),
        }),
        true,
      );
      assert.strictEqual(loads, 1);
      assert.strictEqual(
        yield* needsOwnTurn({
          text: "continue again",
          providerThreadId: ProviderThreadId.make("provider-thread"),
        }),
        true,
      );
      assert.strictEqual(loads, 1);
    }),
  );

  it.effect("retries provider runtime construction after a failure", () =>
    Effect.gen(function* () {
      let loads = 0;
      const load = yield* cacheSuccessfulEffect(
        Effect.suspend(() => {
          loads += 1;
          return loads === 1
            ? Effect.fail("temporary construction failure")
            : Effect.succeed(makeConcreteAdapter());
        }),
      );
      const adapter = makeLazyProviderAdapter({
        instanceId,
        driver,
        hasNeedsOwnTurn: true,
        load,
      });
      const needsOwnTurn = adapter.needsOwnTurn;
      if (needsOwnTurn === undefined) return assert.fail("needsOwnTurn is missing");
      const turnInput = {
        text: "continue",
        providerThreadId: ProviderThreadId.make("provider-thread"),
      };

      const failure = yield* needsOwnTurn(turnInput).pipe(Effect.flip);
      assert.instanceOf(failure, ProviderAdapter.ProviderAdapterProtocolError);
      assert.strictEqual(loads, 1);

      assert.strictEqual(yield* needsOwnTurn(turnInput), false);
      assert.strictEqual(loads, 2);
      assert.strictEqual(yield* needsOwnTurn(turnInput), false);
      assert.strictEqual(loads, 2);
    }),
  );

  it.effect("keeps adapter metadata available without loading the runtime", () =>
    Effect.sync(() => {
      let loads = 0;
      const viewedIdlePolicy = { timeoutMs: 60_000, invalidated: Effect.void };
      const adapter = makeLazyProviderAdapter({
        instanceId,
        driver,
        checksVersionAtHandshake: true,
        requiresInstallationWhileRunning: true,
        viewedIdlePolicy: () => viewedIdlePolicy,
        load: Effect.sync(() => {
          loads += 1;
          return makeConcreteAdapter();
        }),
      });

      assert.strictEqual(adapter.checksVersionAtHandshake, true);
      assert.strictEqual(adapter.requiresInstallationWhileRunning, true);
      assert.strictEqual(adapter.viewedIdlePolicy?.(), viewedIdlePolicy);
      assert.strictEqual(loads, 0);
    }),
  );

  it.effect("treats a missing needsOwnTurn implementation as false", () =>
    Effect.gen(function* () {
      const adapter = makeLazyProviderAdapter({
        instanceId,
        driver,
        hasNeedsOwnTurn: true,
        load: Effect.succeed(makeConcreteAdapter()),
      });
      const needsOwnTurn = adapter.needsOwnTurn;
      if (needsOwnTurn === undefined) return assert.fail("needsOwnTurn is missing");

      assert.strictEqual(
        yield* needsOwnTurn({
          text: "continue",
          providerThreadId: ProviderThreadId.make("provider-thread"),
        }),
        false,
      );
    }),
  );

  it.effect("maps runtime construction failure during openSession", () =>
    Effect.gen(function* () {
      const providerSessionId = ProviderSessionId.make("lazy-provider-session");
      const adapter = makeLazyProviderAdapter({
        instanceId,
        driver,
        load: Effect.fail("runtime is unavailable"),
      });

      const failure = yield* adapter
        .openSession({
          threadId: ThreadId.make("lazy-provider-thread"),
          providerSessionId,
          modelSelection: { instanceId, model: "test-model" },
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: "/workspace",
          },
        })
        .pipe(Effect.flip, Effect.scoped);

      assert.instanceOf(failure, ProviderAdapter.ProviderAdapterOpenSessionError);
      assert.strictEqual(failure.providerSessionId, providerSessionId);
    }),
  );

  it.effect("maps runtime construction failure during capability loading", () =>
    Effect.gen(function* () {
      const adapter = makeLazyProviderAdapter({
        instanceId,
        driver,
        load: Effect.fail("runtime is unavailable"),
      });

      const failure = yield* adapter.getCapabilities().pipe(Effect.flip);

      assert.instanceOf(failure, ProviderAdapter.ProviderAdapterCapabilitiesError);
    }),
  );
});
