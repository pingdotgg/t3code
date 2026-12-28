import { makeAggregateState } from "./agentActivityAggregate.ts";
import type {
  RelayAgentActivitySnapshotResponse,
  RelayClientDeviceRecord,
  RelayDeviceRegistrationRequest,
  RelayLiveActivityRegistrationRequest,
} from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ActivityObjects from "../activity/ActivityObjects.ts";
import * as ActivityShadow from "../activity/ActivityShadow.ts";
import * as PermissionOutbox from "../activity/PermissionOutbox.ts";
import * as RelayConfiguration from "../Config.ts";
import * as AgentActivityPublisher from "./AgentActivityPublisher.ts";
import * as AgentActivityRows from "./AgentActivityRows.ts";
import { parsePreferences } from "./deliveryDecisions.ts";
import * as Devices from "./Devices.ts";
import * as LiveActivities from "./LiveActivities.ts";

export type MobileRegistrationError =
  | ActivityObjects.ActivityObjectError
  | PermissionOutbox.PermissionOutboxPersistenceError
  | Devices.DeviceListPersistenceError
  | Devices.DeviceRegistrationPersistenceError
  | Devices.DeviceUnregistrationPersistenceError
  | LiveActivities.LiveActivityRegistrationPersistenceError
  | AgentActivityRows.AgentActivityRowListPersistenceError;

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
    readonly listDevices: (input: {
      readonly userId: string;
    }) => Effect.Effect<ReadonlyArray<RelayClientDeviceRecord>, MobileRegistrationError>;
    readonly getAgentActivitySnapshot: (input: {
      readonly userId: string;
    }) => Effect.Effect<RelayAgentActivitySnapshotResponse, MobileRegistrationError>;
  }
>()("t3code-relay/agentActivity/MobileRegistrations") {}

const ok = { ok: true as const };

const make = Effect.gen(function* () {
  const { activityShadowPercent = 0 } = yield* RelayConfiguration.RelayConfiguration;
  const rows = yield* AgentActivityRows.AgentActivityRows;
  const devices = yield* Devices.Devices;
  const liveActivities = yield* LiveActivities.LiveActivities;
  const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
  const shadow = yield* ActivityShadow.ActivityShadow;
  const objects = yield* ActivityObjects.ActivityObjects;
  const outbox = yield* PermissionOutbox.PermissionOutbox;

  const objectSends = Effect.fnUntraced(function* (userId: string) {
    return (yield* outbox.senderOf({ userId })) === "object";
  });

  /**
   * Once accounts can move, a phone that signs in to an account on Postgres must also take its token
   * from the object that may still send to it. If that fails, so does the registration.
   */
  const claimForPostgres = Effect.fnUntraced(function* (
    token: ActivityObjects.DeviceToken,
    registeredAt: number,
  ) {
    if (activityShadowPercent === 0) return;
    // Just before the registration itself, so a copy of this account can claim it later.
    yield* objects.claimToken({ token, registeredAt: registeredAt - 1 });
  });

  const replay = (input: { readonly userId: string; readonly deviceId: string }) =>
    publisher.replayForLiveActivityRegistration(input).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("registration activity replay failed", { errorTag: error._tag }),
      ),
      Effect.ignore,
    );

  return MobileRegistrations.of({
    registerDevice: Effect.fn("relay.mobile_registrations.register_device")(function* ({
      userId,
      payload,
    }) {
      const { deviceId, platform, pushToken } = payload;
      yield* Effect.annotateCurrentSpan({
        "relay.mobile.device_id": deviceId,
        "relay.mobile.platform": platform,
      });
      const registeredAt = (yield* DateTime.now).epochMilliseconds;
      const moved = yield* objectSends(userId);
      const answer = moved
        ? yield* objects.registerDevice({ userId, registration: payload, registeredAt })
        : "not_sender";
      if (answer === "registered") {
        if (pushToken !== undefined) {
          yield* shadow.devicesChanged(yield* devices.dropPushToken({ userId, pushToken }));
        }
        return ok;
      }
      // An account on its way back still sends alerts, so its object keeps the token.
      if (pushToken !== undefined && answer === "not_sender") {
        yield* claimForPostgres({ platform, kind: "push", token: pushToken }, registeredAt);
      }
      const displaced = yield* devices.register({ userId, registration: payload });
      yield* shadow.devicesChanged([userId, ...displaced]);
      // While an account moves, Postgres has no current card to show.
      if (!moved) yield* replay({ userId, deviceId });
      return ok;
    }),
    registerLiveActivity: Effect.fn("relay.mobile_registrations.register_live_activity")(
      function* ({ userId, payload }) {
        const { deviceId, activityPushToken } = payload;
        yield* Effect.annotateCurrentSpan({ "relay.mobile.device_id": deviceId });
        const registeredAt = (yield* DateTime.now).epochMilliseconds;
        const moved = yield* objectSends(userId);
        const answer = moved
          ? yield* objects.registerLiveActivity({
              userId,
              deviceId,
              activityPushToken,
              registeredAt,
            })
          : "not_sender";
        if (answer === "device_not_registered") {
          return yield* new LiveActivities.LiveActivityDeviceNotRegisteredError({ deviceId });
        }
        if (answer === "registered") return ok;
        if (answer === "not_sender") {
          yield* claimForPostgres(
            { platform: "ios", kind: "activity", token: activityPushToken },
            registeredAt,
          );
        }
        yield* liveActivities.register({ userId, registration: payload });
        yield* shadow.devicesChanged([userId]);
        if (!moved) yield* replay({ userId, deviceId });
        return ok;
      },
    ),
    listDevices: Effect.fn("relay.mobile_registrations.list_devices")(function* ({ userId }) {
      const account = (yield* objectSends(userId)) ? yield* objects.readAccount({ userId }) : null;
      if (account === null) return yield* devices.listForUser({ userId });
      return account.devices.flatMap((device) => {
        const preferences = parsePreferences(device.preferences_json);
        if (preferences === null) return [];
        return [
          Devices.clientDeviceRecord({
            deviceId: device.device_id,
            label: device.label,
            platform: device.platform,
            iosMajorVersion: device.ios_major_version,
            androidApiLevel: device.android_api_level,
            appVersion: device.app_version,
            pushToken: device.push_token,
            preferences,
            updatedAt: device.registered_at,
          }),
        ];
      });
    }),
    getAgentActivitySnapshot: Effect.fn("relay.mobile_registrations.get_agent_activity_snapshot")(
      function* ({ userId }) {
        const account = (yield* objectSends(userId))
          ? yield* objects.readAccount({ userId })
          : null;
        if (account !== null) return { aggregate: account.aggregate };
        const activeStates = yield* rows.listForUser({ userId });
        const now = yield* DateTime.now;
        return {
          aggregate: makeAggregateState({
            activeStates,
            terminalState: null,
            nowMs: now.epochMilliseconds,
          }),
        };
      },
    ),
    unregisterDevice: Effect.fn("relay.mobile_registrations.unregister_device")(function* ({
      userId,
      deviceId,
    }) {
      yield* Effect.annotateCurrentSpan({ "relay.mobile.device_id": deviceId });
      if (yield* objectSends(userId)) {
        const removedAt = (yield* DateTime.now).epochMilliseconds;
        yield* objects.unregisterDevice({ userId, deviceId, removedAt });
        // Before the row goes, or a hand-back that is under way could bring it back.
        yield* outbox.recordDeviceChange({ userIds: [userId] });
      }
      // Also while the object sends: an old row in Postgres must not come back with the account.
      yield* devices.unregister({ userId, deviceId });
      yield* shadow.devicesChanged([userId]);
      return ok;
    }),
  });
});

export const layer = Layer.effect(MobileRegistrations, make);
