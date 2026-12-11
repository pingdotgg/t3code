import { parsePreferences } from "./agentActivityAlerts.ts";
import { deviceThreadKey } from "@t3tools/shared/deviceThreadMute";
import { isActiveAt, makeAggregateState } from "./agentActivityAggregate.ts";
import type {
  RelayAgentActivitySnapshotResponse,
  RelayDeviceRegistrationRequest,
  RelayLiveActivityRegistrationRequest,
} from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AgentActivityRows from "./AgentActivityRows.ts";
import * as Devices from "./Devices.ts";
import * as LiveActivities from "./LiveActivities.ts";
import * as AgentActivityPublisher from "./AgentActivityPublisher.ts";

export type MobileRegistrationError =
  | Devices.DeviceRegistrationPersistenceError
  | Devices.DeviceUnregistrationPersistenceError
  | LiveActivities.LiveActivityRegistrationPersistenceError
  | AgentActivityRows.AgentActivityRowListPersistenceError
  | LiveActivities.LiveActivityTargetListPersistenceError;

export class MobileRegistrations extends Context.Service<
  MobileRegistrations,
  {
    readonly registerDevice: (input: {
      readonly userId: string;
      readonly payload: RelayDeviceRegistrationRequest;
    }) => Effect.Effect<{ readonly ok: true }, MobileRegistrationError>;
    readonly registerLiveActivity: (input: {
      readonly userId: string;
      readonly payload: RelayLiveActivityRegistrationRequest;
    }) => Effect.Effect<
      { readonly ok: true },
      MobileRegistrationError | LiveActivities.LiveActivityDeviceNotRegisteredError
    >;
    readonly unregisterDevice: (input: {
      readonly userId: string;
      readonly deviceId: string;
    }) => Effect.Effect<{ readonly ok: true }, MobileRegistrationError>;
    readonly getAgentActivitySnapshot: (input: {
      readonly deviceId?: string | undefined;
      readonly userId: string;
    }) => Effect.Effect<RelayAgentActivitySnapshotResponse, MobileRegistrationError>;
  }
>()("t3code-relay/agentActivity/MobileRegistrations") {}

const make = Effect.gen(function* () {
  const rows = yield* AgentActivityRows.AgentActivityRows;
  const devices = yield* Devices.Devices;
  const liveActivities = yield* LiveActivities.LiveActivities;
  const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;

  return MobileRegistrations.of({
    registerDevice: Effect.fn("relay.mobile_registrations.register_device")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.mobile.device_id": input.payload.deviceId,
        "relay.mobile.platform": input.payload.platform,
      });
      const previous = (yield* liveActivities.listTargets({ userId: input.userId })).find(
        (target) => target.device_id === input.payload.deviceId,
      );
      const oldKeys = previous
        ? (parsePreferences(previous.preferences_json)?.mutedThreadKeys ?? [])
        : [];
      const newKeys = input.payload.preferences.mutedThreadKeys ?? [];
      const restored = oldKeys.filter((key) => !newKeys.includes(key));
      const muteChanged =
        previous && (restored.length > 0 || newKeys.some((key) => !oldKeys.includes(key)));
      yield* devices.register({ userId: input.userId, registration: input.payload });
      yield* publisher
        .replayForLiveActivityRegistration({
          userId: input.userId,
          deviceId: input.payload.deviceId,
          ...(muteChanged ? { restoredThreadKeys: restored } : {}),
        })
        .pipe(
          Effect.tapError((error) =>
            Effect.logWarning("device registration activity replay failed", {
              errorTag: error._tag,
            }),
          ),
          Effect.ignore,
        );
      return { ok: true as const };
    }),
    registerLiveActivity: Effect.fn("relay.mobile_registrations.register_live_activity")(
      function* (input) {
        yield* Effect.annotateCurrentSpan({
          "relay.mobile.device_id": input.payload.deviceId,
        });
        yield* liveActivities.register({ userId: input.userId, registration: input.payload });
        yield* publisher
          .replayForLiveActivityRegistration({
            userId: input.userId,
            deviceId: input.payload.deviceId,
          })
          .pipe(
            Effect.tapError((error) =>
              Effect.logWarning("live activity registration replay failed", {
                errorTag: error._tag,
              }),
            ),
            Effect.ignore,
          );
        return { ok: true as const };
      },
    ),
    getAgentActivitySnapshot: Effect.fn("relay.mobile_registrations.get_agent_activity_snapshot")(
      function* (input) {
        const target = input.deviceId
          ? (yield* liveActivities.listTargets({ userId: input.userId })).find(
              (row) => row.device_id === input.deviceId,
            )
          : undefined;
        const activeStates = yield* rows.listForUser({ userId: input.userId });
        const now = yield* DateTime.now;
        const mutedThreadKeys = target
          ? parsePreferences(target.preferences_json)?.mutedThreadKeys
          : undefined;
        const aggregate = makeAggregateState({
          activeStates,
          mutedThreadKeys,
          terminalState: null,
          nowMs: now.epochMilliseconds,
        });
        if (!aggregate || aggregate.activeCount <= aggregate.activities.length)
          return { aggregate };
        const excluded = new Set(mutedThreadKeys);
        for (const row of aggregate.activities)
          excluded.add(deviceThreadKey(row.environmentId, row.threadId));
        const hiddenActiveThreadKeys = activeStates
          .filter((row) => isActiveAt(row, now.epochMilliseconds))
          .map((row) => deviceThreadKey(row.environmentId, row.threadId))
          .filter((key) => !excluded.has(key));
        return { aggregate, hiddenActiveThreadKeys };
      },
    ),
    unregisterDevice: Effect.fn("relay.mobile_registrations.unregister_device")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.mobile.device_id": input.deviceId,
      });
      yield* devices.unregister(input);
      return { ok: true as const };
    }),
  });
});

export const layer = Layer.effect(MobileRegistrations, make);
