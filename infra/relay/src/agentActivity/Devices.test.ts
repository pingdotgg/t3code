import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { makePgliteRelayDb } from "../persistence/pgliteTestDb.ts";
import { relayLiveActivities, relayMobileDevices } from "../persistence/schema.ts";
import * as Devices from "./Devices.ts";

const preferences = {
  notificationsEnabled: true,
  liveActivitiesEnabled: true,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
};

describe("Devices", () => {
  it.effect("records the device's unmute time and preserves it on registration replay", () =>
    Effect.gen(function* () {
      const { db, layer } = yield* makePgliteRelayDb;
      const devices = yield* Effect.service(Devices.Devices).pipe(
        Effect.provide(Devices.layer.pipe(Layer.provide(layer))),
      );
      const register = (mutedThreadKeys: string[]) =>
        devices.register({
          userId: "user",
          registration: {
            deviceId: "phone",
            platform: "android",
            androidApiLevel: 36,
            label: "Phone",
            preferences: { ...preferences, mutedThreadKeys },
          },
        });
      yield* register(["a", "b"]);
      yield* register(["b"]);
      const at = DateTime.formatIso(yield* DateTime.now);
      yield* TestClock.adjust("1 minute");
      yield* register(["b"]);
      const [device] = yield* Effect.promise(() => db.select().from(relayMobileDevices));
      expect(device?.preferencesJson).toMatchObject({
        mutedThreadKeys: ["b"],
        unmutedAtByThread: { a: at },
      });
    }),
  );
  it.effect("prunes devices that stayed unreachable for 30 days, with their Live Activity", () =>
    Effect.gen(function* () {
      const now = Date.parse("2026-06-01T00:00:00.000Z");
      yield* TestClock.setTime(now);
      const daysAgo = (days: number) =>
        DateTime.formatIso(DateTime.makeUnsafe(now - days * 86_400_000));
      const { db, layer } = yield* makePgliteRelayDb;
      const device = (deviceId: string, updatedAt: string, pushToken: string | null = null) => ({
        userId: "user-1",
        deviceId,
        platform: "ios" as const,
        pushToken,
        preferencesJson: preferences,
        createdAt: daysAgo(90),
        updatedAt,
      });
      yield* Effect.promise(() =>
        db
          .insert(relayMobileDevices)
          .values([
            device("stale", daysAgo(31)),
            device("stale-armed", daysAgo(31)),
            device("stale-recent-card", daysAgo(31)),
            device("recent", daysAgo(29)),
            device("reachable", daysAgo(31), "apns-token"),
          ]),
      );
      const liveActivity = (
        deviceId: string,
        activityPushToken: string | null,
        updatedAt = daysAgo(31),
      ) => ({
        userId: "user-1",
        deviceId,
        activityPushToken,
        createdAt: daysAgo(31),
        updatedAt,
      });
      yield* Effect.promise(() =>
        db.insert(relayLiveActivities).values([
          liveActivity("stale", null),
          liveActivity("stale-armed", "activity-token"),
          // An iPhone with notifications off that ended a card yesterday is still in use.
          liveActivity("stale-recent-card", null, daysAgo(1)),
        ]),
      );
      const devices = yield* Effect.service(Devices.Devices).pipe(
        Effect.provide(Devices.layer.pipe(Layer.provide(layer))),
      );

      expect(yield* devices.pruneTokenless).toBe(1);
      const remaining = yield* Effect.promise(() => db.select().from(relayMobileDevices));
      expect(remaining.map((row) => row.deviceId).toSorted()).toEqual([
        "reachable",
        "recent",
        "stale-armed",
        "stale-recent-card",
      ]);
      const activities = yield* Effect.promise(() => db.select().from(relayLiveActivities));
      expect(activities.map((row) => row.deviceId).toSorted()).toEqual([
        "stale-armed",
        "stale-recent-card",
      ]);
    }),
  );
});
