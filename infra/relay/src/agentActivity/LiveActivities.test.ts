import type {
  RelayAgentActivityAggregateState,
  RelayLiveActivityRegistrationRequest,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { makePgliteRelayDb } from "../persistence/pgliteTestDb.ts";
import { relayLiveActivities, relayMobileDevices } from "../persistence/schema.ts";
import * as LiveActivities from "./LiveActivities.ts";

const aggregate: RelayAgentActivityAggregateState = {
  title: "T3 Code",
  subtitle: "Agent work in progress",
  activeCount: 1,
  updatedAt: "2026-05-25T00:00:00.000Z",
  activities: [
    {
      environmentId:
        "env" as RelayAgentActivityAggregateState["activities"][number]["environmentId"],
      threadId: "thread" as RelayAgentActivityAggregateState["activities"][number]["threadId"],
      projectTitle: "Project",
      threadTitle: "Thread",
      modelTitle: "gpt-5.4",
      phase: "running",
      status: "Working",
      updatedAt: "2026-05-25T00:00:00.000Z",
      deepLink: "/threads/env/thread",
    },
  ],
};

describe("LiveActivities", () => {
  it.effect("keeps delivery history on refresh and ignores responses for a replaced token", () =>
    Effect.gen(function* () {
      const { db, layer } = yield* makePgliteRelayDb;
      const liveActivities = yield* Effect.service(LiveActivities.LiveActivities).pipe(
        Effect.provide(LiveActivities.layer.pipe(Layer.provide(layer))),
      );
      yield* TestClock.setTime(Date.parse(aggregate.updatedAt));
      const device = { userId: "user-1", deviceId: "phone" };
      yield* Effect.promise(() =>
        db.insert(relayMobileDevices).values({
          ...device,
          platform: "ios",
          preferencesJson: {
            liveActivitiesEnabled: true,
            notificationsEnabled: true,
            notifyOnApproval: true,
            notifyOnInput: true,
            notifyOnCompletion: true,
            notifyOnFailure: true,
          },
          createdAt: aggregate.updatedAt,
          updatedAt: aggregate.updatedAt,
        }),
      );

      const register = (activityPushToken: string) =>
        liveActivities.register({
          userId: device.userId,
          registration: { deviceId: device.deviceId, activityPushToken },
        });
      const read = Effect.promise(() => db.select().from(relayLiveActivities));
      yield* register("old");
      yield* TestClock.adjust("1 second");
      const delivery = {
        ...device,
        kind: "live_activity_update" as const,
        aggregate,
        deliveredAt: DateTime.formatIso(yield* DateTime.now),
      };
      yield* liveActivities.markDelivery({ ...delivery, activityPushToken: "old" });
      yield* TestClock.adjust("10 seconds");
      yield* register("old");
      expect(yield* read).toMatchObject([
        {
          remoteStartedAt: aggregate.updatedAt,
          lastLiveActivityDeliveryAt: delivery.deliveredAt,
          lastAggregateJson: null,
        },
      ]);

      yield* register("new");
      const replacedAt = DateTime.formatIso(yield* DateTime.now);
      yield* liveActivities.markDelivery({ ...delivery, activityPushToken: "old" });
      yield* liveActivities.invalidateDeliveryToken({
        ...device,
        kind: "live_activity_update",
        token: "old",
        invalidatedAt: replacedAt,
      });
      expect(yield* read).toMatchObject([
        {
          activityPushToken: "new",
          remoteStartedAt: replacedAt,
          lastLiveActivityDeliveryAt: null,
          lastAggregateJson: null,
        },
      ]);

      yield* liveActivities.markDelivery({
        ...delivery,
        activityPushToken: "new",
        deliveredAt: replacedAt,
      });
      expect(yield* read).toMatchObject([
        { lastLiveActivityDeliveryAt: replacedAt, lastAggregateJson: aggregate },
      ]);
    }),
  );

  it.effect("clears ended and abandoned aggregates while keeping recent updates", () =>
    Effect.gen(function* () {
      const now = Date.parse("2026-06-01T00:00:00.000Z");
      yield* TestClock.setTime(now);
      const minutesAgo = (minutes: number) =>
        DateTime.formatIso(DateTime.makeUnsafe(now - minutes * 60_000));
      const { db, layer } = yield* makePgliteRelayDb;
      const activity = (deviceId: string, endedAt: string | null, lastDeliveryAt: string) => ({
        userId: "user-1",
        deviceId,
        endedAt,
        lastAggregateJson: aggregate,
        lastLiveActivityDeliveryAt: lastDeliveryAt,
        createdAt: minutesAgo(3 * 24 * 60),
        updatedAt: lastDeliveryAt,
      });
      yield* Effect.promise(() =>
        db.insert(relayLiveActivities).values([
          activity("ended", minutesAgo(61), minutesAgo(61)),
          activity("recently-ended", minutesAgo(59), minutesAgo(59)),
          // Android keeps an old endedAt while later updates show the card again.
          activity("updated-after-end", minutesAgo(180), minutesAgo(120)),
          activity("abandoned", null, minutesAgo(24 * 60 + 1)),
          activity("abandoned-after-restart", minutesAgo(2 * 24 * 60), minutesAgo(24 * 60 + 1)),
          activity("waiting", null, minutesAgo(24 * 60 - 1)),
        ]),
      );
      const liveActivities = yield* Effect.service(LiveActivities.LiveActivities).pipe(
        Effect.provide(LiveActivities.layer.pipe(Layer.provide(layer))),
      );

      yield* liveActivities.clearExpiredAggregates;
      const rows = yield* Effect.promise(() => db.select().from(relayLiveActivities));
      expect(
        rows
          .filter((row) => row.lastAggregateJson !== null)
          .map((row) => row.deviceId)
          .toSorted(),
      ).toEqual(["recently-ended", "updated-after-end", "waiting"]);
    }),
  );

  it.effect("rejects a Live Activity for a device the relay no longer has", () =>
    Effect.gen(function* () {
      const { db, layer } = yield* makePgliteRelayDb;
      const liveActivities = yield* Effect.service(LiveActivities.LiveActivities).pipe(
        Effect.provide(LiveActivities.layer.pipe(Layer.provide(layer))),
      );

      const error = yield* liveActivities
        .register({
          userId: "user-1",
          registration: {
            deviceId: "pruned" as RelayLiveActivityRegistrationRequest["deviceId"],
            activityPushToken:
              "activity-token" as RelayLiveActivityRegistrationRequest["activityPushToken"],
          },
        })
        .pipe(Effect.flip);
      expect(error._tag).toBe("LiveActivityDeviceNotRegisteredError");
      expect(yield* Effect.promise(() => db.select().from(relayLiveActivities))).toEqual([]);
    }),
  );
});
