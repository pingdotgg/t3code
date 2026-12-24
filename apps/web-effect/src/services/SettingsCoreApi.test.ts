import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  type CoreDevicePreferences,
  DEFAULT_CORE_DEVICE_PREFERENCES,
} from "../domain/settings/CoreSettingsDomain.ts";
import { type CoreVoiceReadiness, voiceReadinessChanges } from "./SettingsCoreApi.ts";

const STUDIO = EnvironmentId.make("studio");

it.effect(
  "voice readiness follows the chosen environment's connection and probes once per connection",
  () =>
    Effect.gen(function* () {
      const preferences = yield* SubscriptionRef.make<CoreDevicePreferences>({
        ...DEFAULT_CORE_DEVICE_PREFERENCES,
        voiceDestination: "environment",
        voiceEnvironmentId: STUDIO,
      });
      const connected = yield* SubscriptionRef.make(true);
      const capable = yield* SubscriptionRef.make(true);
      let probes = 0;
      const seen = yield* Queue.unbounded<CoreVoiceReadiness>();
      yield* voiceReadinessChanges({
        preferences: SubscriptionRef.changes(preferences),
        connected: () => SubscriptionRef.changes(connected),
        capable: () => SubscriptionRef.changes(capable),
        canDictate: () => Effect.succeed(true),
        supported: () =>
          Effect.sync(() => {
            probes += 1;
            return true;
          }),
      }).pipe(
        Stream.filter((readiness) => !readiness.pending),
        Stream.runForEach((readiness) => Queue.offer(seen, readiness)),
        Effect.forkScoped,
      );
      const next = Queue.take(seen).pipe(Effect.map((readiness) => readiness.ready));

      assert.isTrue(yield* next);
      yield* SubscriptionRef.set(connected, false);
      assert.isFalse(yield* next);
      yield* SubscriptionRef.set(connected, true);
      assert.isTrue(yield* next);
      assert.strictEqual(probes, 2);

      // The environment stops offering local transcription.
      yield* SubscriptionRef.set(capable, false);
      assert.isFalse(yield* next);

      // A cloud provider through it needs no transcriber status.
      yield* SubscriptionRef.update(preferences, (current): CoreDevicePreferences => ({
        ...current,
        voiceDestination: "cloud",
        voiceCloudProvider: "openai",
      }));
      assert.isFalse(yield* next);
      yield* SubscriptionRef.set(capable, true);
      assert.isTrue(yield* next);
      assert.strictEqual(probes, 2);
    }),
);

it.effect("a new voice choice reads as not ready until its environment answers, as apps/web", () =>
  Effect.gen(function* () {
    const preferences = yield* SubscriptionRef.make<CoreDevicePreferences>({
      ...DEFAULT_CORE_DEVICE_PREFERENCES,
      voiceDestination: "environment",
      voiceEnvironmentId: STUDIO,
    });
    // The environment's connection never answers.
    const seen = yield* voiceReadinessChanges({
      preferences: SubscriptionRef.changes(preferences),
      connected: () => Stream.never,
      capable: () => Stream.never,
      canDictate: () => Effect.succeed(true),
      supported: () => Effect.succeed(true),
    }).pipe(Stream.take(1), Stream.runCollect);
    assert.deepStrictEqual(
      seen.map((readiness) => [readiness.ready, readiness.pending]),
      [[false, true]],
    );
  }),
);
