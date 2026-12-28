import type {
  RelayAgentAwarenessPreferences,
  RelayClientDeviceRecord,
  RelayDeviceRegistrationRequest,
} from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { and, eq, gte, isNotNull, isNull, lt, ne, notExists, or, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";

import * as RelayDb from "../db.ts";
import { relayLiveActivities, relayMobileDevices } from "../persistence/schema.ts";

export class DeviceRegistrationPersistenceError extends Schema.TaggedError<DeviceRegistrationPersistenceError>()(
  "DeviceRegistrationPersistenceError",
  {
    userId: Schema.String,
    deviceId: Schema.String,
    stage: Schema.Literals(["claim-push-token", "claim-push-to-start-token", "upsert-device"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to persist mobile device registration for ${this.userId}/${this.deviceId} during ${this.stage}.`;
  }
}

export class DeviceUnregistrationPersistenceError extends Schema.TaggedError<DeviceUnregistrationPersistenceError>()(
  "DeviceUnregistrationPersistenceError",
  {
    userId: Schema.String,
    deviceId: Schema.String,
    stage: Schema.Literals(["delete-live-activity", "delete-device"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to unregister mobile device ${this.userId}/${this.deviceId} during ${this.stage}.`;
  }
}

export class DeviceListPersistenceError extends Schema.TaggedError<DeviceListPersistenceError>()(
  "DeviceListPersistenceError",
  {
    userId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to list mobile devices for ${this.userId}.`;
  }
}

export class DevicePrunePersistenceError extends Schema.TaggedError<DevicePrunePersistenceError>()(
  "DevicePrunePersistenceError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to prune mobile devices without push tokens.";
  }
}

export const TOKENLESS_DEVICE_RETENTION_DAYS = 30;
const DEVICE_PRUNE_BATCH_SIZE = 500;

export class Devices extends Context.Service<
  Devices,
  {
    /** Returns the accounts whose devices lost this push token to the registration. */
    readonly register: (input: {
      readonly userId: string;
      readonly registration: RelayDeviceRegistrationRequest;
    }) => Effect.Effect<ReadonlyArray<string>, DeviceRegistrationPersistenceError>;
    /** Takes a push token from every device in Postgres. Returns the accounts that had it. */
    readonly dropPushToken: (input: {
      readonly userId: string;
      readonly pushToken: string;
    }) => Effect.Effect<ReadonlyArray<string>, DeviceRegistrationPersistenceError>;
    readonly unregister: (input: {
      readonly userId: string;
      readonly deviceId: string;
    }) => Effect.Effect<void, DeviceUnregistrationPersistenceError>;
    readonly listForUser: (input: {
      readonly userId: string;
    }) => Effect.Effect<ReadonlyArray<RelayClientDeviceRecord>, DeviceListPersistenceError>;
    /** Deletes devices left with no way to reach them; returns how many were removed. */
    readonly pruneTokenless: Effect.Effect<number, DevicePrunePersistenceError>;
  }
>()("t3code-relay/agentActivity/Devices") {}

export const clientDeviceRecord = (device: {
  readonly deviceId: string;
  readonly label: string;
  readonly platform: "ios" | "android";
  readonly iosMajorVersion: number | null;
  readonly androidApiLevel: number | null;
  readonly appVersion: string | null;
  readonly pushToken: string | null;
  readonly preferences: RelayAgentAwarenessPreferences;
  readonly updatedAt: string;
}): RelayClientDeviceRecord => ({
  deviceId: device.deviceId,
  label: device.label,
  platform: device.platform,
  iosMajorVersion: device.iosMajorVersion,
  androidApiLevel: device.androidApiLevel,
  appVersion: device.appVersion,
  notifications: {
    // Clients keep the preference on while the device has no token; nothing is delivered then.
    enabled: device.preferences.notificationsEnabled && device.pushToken !== null,
    notifyOnApproval: device.preferences.notifyOnApproval,
    notifyOnInput: device.preferences.notifyOnInput,
    notifyOnCompletion: device.preferences.notifyOnCompletion,
    notifyOnFailure: device.preferences.notifyOnFailure,
  },
  liveActivities: { enabled: device.preferences.liveActivitiesEnabled },
  updatedAt: device.updatedAt,
});

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;

  return Devices.of({
    register: Effect.fn("relay.devices.register")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.mobile.device_id": input.registration.deviceId,
      });
      const updatedAt = DateTime.formatIso(yield* DateTime.now);
      const registration = input.registration;

      // One transaction, or a failure in between takes the token from its old device for good.
      return yield* db.$client
        .withTransaction(
          Effect.gen(function* () {
            // Alchemy's lazy drizzle proxies become Effects only at yield*; Effect.all sends raw proxies into a spinning fiber.
            const displaced: Array<{ readonly userId: string }> = [];
            if (registration.pushToken) {
              const rows = yield* db
                .update(relayMobileDevices)
                .set({ pushToken: null, updatedAt })
                .where(eq(relayMobileDevices.pushToken, registration.pushToken))
                .returning({ userId: relayMobileDevices.userId })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new DeviceRegistrationPersistenceError({
                        userId: input.userId,
                        deviceId: registration.deviceId,
                        stage: "claim-push-token",
                        cause,
                      }),
                  ),
                );
              displaced.push(...rows);
            }
            if (registration.pushToStartToken) {
              yield* db
                .update(relayMobileDevices)
                .set({ pushToStartToken: null, updatedAt })
                .where(eq(relayMobileDevices.pushToStartToken, registration.pushToStartToken))
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new DeviceRegistrationPersistenceError({
                        userId: input.userId,
                        deviceId: registration.deviceId,
                        stage: "claim-push-to-start-token",
                        cause,
                      }),
                  ),
                );
            }

            yield* db
              .insert(relayMobileDevices)
              .values({
                userId: input.userId,
                deviceId: registration.deviceId,
                label: registration.label,
                platform: registration.platform,
                iosMajorVersion: registration.iosMajorVersion ?? null,
                androidApiLevel: registration.androidApiLevel ?? null,
                appVersion: registration.appVersion ?? null,
                bundleId: registration.bundleId ?? null,
                apsEnvironment: registration.apsEnvironment ?? null,
                pushToken: registration.pushToken ?? null,
                pushToStartToken: registration.pushToStartToken ?? null,
                preferencesJson: registration.preferences,
                createdAt: updatedAt,
                updatedAt,
              })
              .onConflictDoUpdate({
                target: [relayMobileDevices.userId, relayMobileDevices.deviceId],
                set: {
                  platform: registration.platform,
                  label: registration.label,
                  iosMajorVersion: registration.iosMajorVersion ?? null,
                  androidApiLevel: registration.androidApiLevel ?? null,
                  appVersion: registration.appVersion ?? null,
                  // Older builds must preserve newer routing fields on re-registration.
                  bundleId: sql`coalesce(excluded.bundle_id, ${relayMobileDevices.bundleId})`,
                  apsEnvironment: sql`coalesce(
                excluded.aps_environment,
                ${relayMobileDevices.apsEnvironment}
              )`,
                  pushToken: sql`coalesce(excluded.push_token, ${relayMobileDevices.pushToken})`,
                  pushToStartToken: sql`coalesce(
                excluded.push_to_start_token,
                ${relayMobileDevices.pushToStartToken}
              )`,
                  preferencesJson: registration.preferences,
                  updatedAt,
                },
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new DeviceRegistrationPersistenceError({
                      userId: input.userId,
                      deviceId: registration.deviceId,
                      stage: "upsert-device",
                      cause,
                    }),
                ),
              );
            return displaced.map((row) => row.userId);
          }),
        )
        .pipe(
          Effect.catchTags({
            SqlError: (cause) =>
              Effect.fail(
                new DeviceRegistrationPersistenceError({
                  userId: input.userId,
                  deviceId: registration.deviceId,
                  stage: "upsert-device",
                  cause,
                }),
              ),
          }),
        );
    }),
    unregister: Effect.fn("relay.devices.unregister")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.mobile.device_id": input.deviceId,
      });
      yield* db
        .delete(relayLiveActivities)
        .where(
          and(
            eq(relayLiveActivities.userId, input.userId),
            eq(relayLiveActivities.deviceId, input.deviceId),
          ),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new DeviceUnregistrationPersistenceError({
                userId: input.userId,
                deviceId: input.deviceId,
                stage: "delete-live-activity",
                cause,
              }),
          ),
        );
      yield* db
        .delete(relayMobileDevices)
        .where(
          and(
            eq(relayMobileDevices.userId, input.userId),
            eq(relayMobileDevices.deviceId, input.deviceId),
          ),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new DeviceUnregistrationPersistenceError({
                userId: input.userId,
                deviceId: input.deviceId,
                stage: "delete-device",
                cause,
              }),
          ),
        );
    }),
    listForUser: Effect.fn("relay.devices.listForUser")(function* (input) {
      const rows = yield* db
        .select({
          deviceId: relayMobileDevices.deviceId,
          label: relayMobileDevices.label,
          platform: relayMobileDevices.platform,
          iosMajorVersion: relayMobileDevices.iosMajorVersion,
          androidApiLevel: relayMobileDevices.androidApiLevel,
          appVersion: relayMobileDevices.appVersion,
          pushToken: relayMobileDevices.pushToken,
          preferences: relayMobileDevices.preferencesJson,
          updatedAt: relayMobileDevices.updatedAt,
        })
        .from(relayMobileDevices)
        .where(eq(relayMobileDevices.userId, input.userId))
        .pipe(
          Effect.mapError(
            (cause) => new DeviceListPersistenceError({ userId: input.userId, cause }),
          ),
        );
      return rows.map(clientDeviceRecord);
    }),
    dropPushToken: Effect.fn("relay.devices.drop_push_token")(function* ({ userId, pushToken }) {
      const updatedAt = DateTime.formatIso(yield* DateTime.now);
      const rows = yield* db
        .update(relayMobileDevices)
        .set({ pushToken: null, updatedAt })
        .where(
          and(eq(relayMobileDevices.pushToken, pushToken), ne(relayMobileDevices.userId, userId)),
        )
        .returning({ userId: relayMobileDevices.userId, deviceId: relayMobileDevices.deviceId })
        .pipe(
          Effect.mapError(
            (cause) =>
              new DeviceRegistrationPersistenceError({
                userId: "",
                deviceId: "",
                stage: "claim-push-token",
                cause,
              }),
          ),
        );
      return rows.map((row) => row.userId);
    }),
    pruneTokenless: Effect.gen(function* () {
      const before = DateTime.formatIso(
        DateTime.subtract(yield* DateTime.now, { days: TOKENLESS_DEVICE_RETENTION_DAYS }),
      );
      yield* Effect.annotateCurrentSpan({ "relay.mobile_devices_prune.before": before });
      const prunable = and(
        isNull(relayMobileDevices.pushToken),
        isNull(relayMobileDevices.pushToStartToken),
        lt(relayMobileDevices.updatedAt, before),
        notExists(
          new QueryBuilder()
            .select({ deviceId: relayLiveActivities.deviceId })
            .from(relayLiveActivities)
            .where(
              and(
                eq(relayLiveActivities.userId, relayMobileDevices.userId),
                eq(relayLiveActivities.deviceId, relayMobileDevices.deviceId),
                // Live Activity use never touches the device row, so a recent card keeps it.
                or(
                  isNotNull(relayLiveActivities.activityPushToken),
                  gte(relayLiveActivities.updatedAt, before),
                ),
              ),
            ),
        ),
      );
      const keys = yield* db
        .select({ userId: relayMobileDevices.userId, deviceId: relayMobileDevices.deviceId })
        .from(relayMobileDevices)
        .where(prunable)
        .limit(DEVICE_PRUNE_BATCH_SIZE);
      const deleted =
        keys.length === 0
          ? []
          : yield* db
              .delete(relayMobileDevices)
              .where(
                and(
                  or(
                    ...keys.map((key) =>
                      and(
                        eq(relayMobileDevices.userId, key.userId),
                        eq(relayMobileDevices.deviceId, key.deviceId),
                      ),
                    ),
                  ),
                  prunable,
                ),
              )
              .returning({ deviceId: relayMobileDevices.deviceId });
      // Live Activity rows have no foreign key. Sweeping every unarmed, stale row without a device
      // (not just this batch's) also clears rows a failed earlier run left behind, and keeps the
      // row of a device that registered again after its delete.
      yield* db.delete(relayLiveActivities).where(
        and(
          isNull(relayLiveActivities.activityPushToken),
          lt(relayLiveActivities.updatedAt, before),
          notExists(
            new QueryBuilder()
              .select({ deviceId: relayMobileDevices.deviceId })
              .from(relayMobileDevices)
              .where(
                and(
                  eq(relayMobileDevices.userId, relayLiveActivities.userId),
                  eq(relayMobileDevices.deviceId, relayLiveActivities.deviceId),
                ),
              ),
          ),
        ),
      );
      yield* Effect.annotateCurrentSpan({ "relay.mobile_devices_prune.deleted": deleted.length });
      return deleted.length;
    }).pipe(
      Effect.mapError((cause) => new DevicePrunePersistenceError({ cause })),
      Effect.withSpan("relay.devices.prune_tokenless"),
    ),
  });
});

export const layer = Layer.effect(Devices, make);
