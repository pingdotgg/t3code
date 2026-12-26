import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as Environments from "./Environments.ts";
import { makePlayApp } from "../../testkit/PlayApp.ts";
import * as PermissionUpdateNotices from "./PermissionUpdateNotices.ts";

const studio = EnvironmentId.make("permission-test-studio");
const laptop = EnvironmentId.make("permission-test-laptop");

const entry = (environmentId: EnvironmentId, label: string, phase: string) => ({
  environmentId,
  label,
  primary: false,
  phase,
  error: null,
  address: null,
});

/**
 * The live service over `entries`, where each environment's session read fails while
 * `failing` names it; `reads` lists each read in order.
 */
const setUp = (initial: ReadonlyArray<Environments.EnvironmentEntry>) =>
  Effect.gen(function* () {
    const entries = yield* SubscriptionRef.make(initial);
    const reads: Array<EnvironmentId> = [];
    const failing = new Set<EnvironmentId>();
    const legacy = new Set([studio]);
    // The page's own Environments, with what it reports of its connections replaced.
    const base = yield* Environments.Environments;
    const environments = Layer.succeed(Environments.Environments, {
      ...base,
      entries: SubscriptionRef.changes(entries),
      sessionGrants: (environmentId) =>
        Effect.suspend(() => {
          reads.push(environmentId);
          return failing.has(environmentId)
            ? Effect.fail(
                new Environments.SessionGrantsError({ environmentId, cause: "unreachable" }),
              )
            : Effect.succeed({
                authenticated: true,
                scopes: [],
                legacyPermissions: legacy.has(environmentId),
              });
        }),
    });
    const service = yield* Effect.provide(
      PermissionUpdateNotices.PermissionUpdateNotices,
      Layer.fresh(PermissionUpdateNotices.layer).pipe(Layer.provide(environments)),
    );
    let latest: PermissionUpdateNotices.PermissionEnvironments | null = null;
    yield* service.environments.pipe(
      Stream.runForEach((next) => Effect.sync(() => void (latest = next))),
      Effect.forkScoped,
    );
    return { entries, reads, failing, legacy, latest: () => latest };
  });

const settle = Effect.repeat(Effect.yieldNow, { times: 20 });
const legacyIds = (latest: PermissionUpdateNotices.PermissionEnvironments | null) =>
  latest?.legacy.map((environment) => environment.environmentId) ?? [];

describe("PermissionUpdateNotices", () => {
  it.effect("asks for connected legacy sessions, reading each connection's session once", () =>
    Effect.gen(function* () {
      const { entries, reads, latest } = yield* setUp([
        entry(studio, "Studio", "connecting"),
        entry(laptop, "Laptop", "connected"),
      ]);
      yield* settle;
      assert.deepStrictEqual(legacyIds(latest()), []);
      assert.deepStrictEqual(reads, [laptop]);

      yield* SubscriptionRef.set(entries, [
        entry(studio, "Studio", "connected"),
        entry(laptop, "Laptop", "connected"),
      ]);
      yield* settle;
      assert.deepStrictEqual(latest()?.legacy, [{ environmentId: studio, label: "Studio" }]);
      assert.deepStrictEqual(reads, [laptop, studio]);

      // A removed connection drops out; the connected sessions aren't read again.
      yield* SubscriptionRef.set(entries, [entry(studio, "Studio", "connected")]);
      yield* settle;
      assert.deepStrictEqual(latest(), {
        present: [studio],
        legacy: [{ environmentId: studio, label: "Studio" }],
      });
      assert.deepStrictEqual(reads, [laptop, studio]);
    }).pipe(Effect.scoped, Effect.provide(makePlayApp())),
  );

  it.effect(
    "pairing again with scoped permissions withdraws the notice, as apps/web (#51693)",
    () =>
      Effect.gen(function* () {
        const { entries, legacy, latest } = yield* setUp([entry(studio, "Studio", "connected")]);
        yield* settle;
        assert.deepStrictEqual(latest()?.present, [studio]);

        // Pairing again reconnects; until the new session is read, the notice stays.
        legacy.delete(studio);
        yield* SubscriptionRef.set(entries, [entry(studio, "Studio", "connecting")]);
        yield* settle;
        assert.deepStrictEqual(latest()?.present, [studio]);
        yield* SubscriptionRef.set(entries, [entry(studio, "Studio", "connected")]);
        yield* settle;
        assert.deepStrictEqual(latest(), { present: [], legacy: [] });
      }).pipe(Effect.scoped, Effect.provide(makePlayApp())),
  );

  it.effect("retries a failed read on client-runtime's backoff while the connection stays up", () =>
    Effect.gen(function* () {
      const { entries, reads, failing, latest } = yield* setUp([]);
      failing.add(studio);
      yield* SubscriptionRef.set(entries, [entry(studio, "Studio", "connected")]);
      yield* settle;
      assert.strictEqual(reads.length, 1);

      // 2 s, then 4 s, doubling.
      yield* TestClock.adjust("1999 millis");
      assert.strictEqual(reads.length, 1);
      yield* TestClock.adjust("1 millis");
      yield* settle;
      assert.strictEqual(reads.length, 2);
      yield* TestClock.adjust("3999 millis");
      assert.strictEqual(reads.length, 2);
      yield* TestClock.adjust("1 millis");
      yield* settle;
      assert.strictEqual(reads.length, 3);

      // The connection drops: no more reads. A new one reads at once and backs off from 2 s.
      yield* SubscriptionRef.set(entries, [entry(studio, "Studio", "backoff")]);
      yield* settle;
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(reads.length, 3);
      yield* SubscriptionRef.set(entries, [entry(studio, "Studio", "connected")]);
      yield* settle;
      assert.strictEqual(reads.length, 4);
      failing.delete(studio);
      yield* TestClock.adjust("2 seconds");
      yield* settle;
      assert.strictEqual(reads.length, 5);
      assert.deepStrictEqual(legacyIds(latest()), [studio]);
    }).pipe(Effect.scoped, Effect.provide(makePlayApp())),
  );
});
