import {
  type EnvironmentId,
  type VoiceClientKind,
  type VoiceEvent,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { request, subscribeDynamicWithInput } from "../rpc/client.ts";
import { followStreamInEnvironment } from "../state/environmentStreams.ts";
import { createVoicePlayback, type VoicePlaybackHost } from "./playback.ts";
import {
  VOICE_PRESENCE_INTERVAL_MS,
  createVoicePresenceThrottle,
  onVoiceInteraction,
} from "./presence.ts";
import { clearVoiceThreadStateOverrides, setVoiceThreadStateOverride } from "./threadState.ts";

const REPORT_TIMEOUT_MS = 15_000;

export interface VoiceUpdatesPlatform extends VoicePlaybackHost {
  readonly clientKind: VoiceClientKind;
  /** "<device> (<surface>)", read on each report so it follows what the platform knows now. */
  readonly deviceLabel: () => string;
  readonly now?: () => number;
}

/**
 * One live subscription per enabled environment, and a presence report to each when the person
 * interacts. Speak events play once and only while live: the server never replays them, and a
 * request id seen twice is dropped.
 */
export const layerVoiceUpdates = (platform: VoiceUpdatesPlatform) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const now = platform.now ?? Date.now;
      const throttle = createVoicePresenceThrottle(now);
      const play = createVoicePlayback(platform);
      const subscriptions = new Map<EnvironmentId, Fiber.Fiber<void, never>>();
      const enabled = new Set<EnvironmentId>();
      let lastInteractionAt = Number.NEGATIVE_INFINITY;
      const services = yield* Effect.context<EnvironmentRegistry.EnvironmentRegistry>();
      const runFork = Effect.runForkWith(services);

      const reportActive = (environmentId: EnvironmentId) => {
        if (!throttle.shouldReport(environmentId)) return;
        runFork(
          registry
            .run(
              environmentId,
              request(WS_METHODS.voiceUpdatesReportActive, {
                deviceLabel: platform.deviceLabel(),
                clientKind: platform.clientKind,
              }),
            )
            .pipe(Effect.timeout(`${REPORT_TIMEOUT_MS} millis`), Effect.ignoreCause),
        );
      };

      // Every attempt is a connection the server knows nothing about yet, and may have missed
      // state changes: register again if the person is here, and read every state afresh.
      const onNewSubscription = (environmentId: EnvironmentId) => {
        throttle.forget(environmentId);
        clearVoiceThreadStateOverrides(environmentId);
        if (now() - lastInteractionAt < VOICE_PRESENCE_INTERVAL_MS) reportActive(environmentId);
      };

      const acknowledge = (
        environmentId: EnvironmentId,
        event: Extract<VoiceEvent, { readonly type: "speak" }>,
      ) =>
        Effect.promise(() => play(event)).pipe(
          Effect.flatMap((result) =>
            result === null
              ? Effect.void
              : registry.run(
                  environmentId,
                  request(WS_METHODS.voiceUpdatesAck, { requestId: event.requestId, result }),
                ),
          ),
          Effect.timeout(`${REPORT_TIMEOUT_MS} millis`),
          Effect.ignoreCause,
        );

      const subscribeTo = (environmentId: EnvironmentId) =>
        followStreamInEnvironment(
          environmentId,
          subscribeDynamicWithInput(WS_METHODS.voiceUpdatesSubscribe, () =>
            Effect.sync(() => {
              onNewSubscription(environmentId);
              return {};
            }),
          ),
        ).pipe(
          Stream.runForEach(([, event]) =>
            event.type === "speak"
              ? // Each request answers on its own, so a second is not held behind the first's start.
                Effect.asVoid(Effect.forkChild(acknowledge(environmentId, event)))
              : Effect.sync(() =>
                  setVoiceThreadStateOverride(environmentId, event.threadId, event.state),
                ),
          ),
          Effect.ignoreCause,
        );

      const sync = Effect.fnUntraced(function* (
        entries: ReadonlyMap<EnvironmentId, { readonly enabled: boolean }>,
      ) {
        enabled.clear();
        for (const [environmentId, entry] of entries) {
          if (entry.enabled) enabled.add(environmentId);
        }
        for (const [environmentId, fiber] of subscriptions) {
          if (enabled.has(environmentId)) continue;
          subscriptions.delete(environmentId);
          throttle.forget(environmentId);
          clearVoiceThreadStateOverrides(environmentId);
          yield* Fiber.interrupt(fiber);
        }
        for (const environmentId of enabled) {
          if (subscriptions.has(environmentId)) continue;
          subscriptions.set(environmentId, yield* Effect.forkScoped(subscribeTo(environmentId)));
        }
      });

      yield* sync(yield* SubscriptionRef.get(registry.entries));
      yield* SubscriptionRef.changes(registry.entries).pipe(
        Stream.runForEach(sync),
        Effect.forkScoped,
      );

      yield* Effect.acquireRelease(
        Effect.sync(() =>
          onVoiceInteraction(() => {
            lastInteractionAt = now();
            for (const environmentId of enabled) reportActive(environmentId);
          }),
        ),
        (remove) => Effect.sync(remove),
      );
    }),
  );
