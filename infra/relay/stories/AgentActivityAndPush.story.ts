import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import { eq } from "drizzle-orm";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as ApnsDeliveries from "../src/agentActivity/ApnsDeliveries.ts";
import * as DeliveryAttempts from "../src/agentActivity/DeliveryAttempts.ts";
import {
  relayAgentActivityRows,
  relayEnvironmentLinks,
  relayLiveActivities,
  relayMobileDevices,
} from "../src/persistence/schema.ts";
import {
  ALL_ENABLED_PREFERENCES,
  DEFAULT_START_TIME,
  Device,
  External,
  Host,
  makeActivityState,
  randomJti,
  Story,
  User,
} from "../testkit/story/Story.ts";

const decodeJson = (text: string) => JSON.parse(text) as Record<string, unknown>;

describe("Spec: Agent Activity, Mobile Devices, APNs, FCM, and Pruning", () => {
  const story = Story.make({ name: "agent-activity-and-push" });

  it.effect(
    "keeps v1 devices iOS-only while v2 lists all platforms, rejects pruned Live Activity devices, and avoids spurious remote-starts",
    () => {
      const alice = User.ref("user_devices");
      const box = Host.ref("env-ios-1");
      const iphone = Device.ios("ios-1", {
        label: "Julius iPhone",
        appVersion: "2.4.0",
        bundleId: "com.t3tools.t3code",
        apsEnvironment: "production",
        pushToken: "apns-push-1",
        pushToStartToken: "apns-pts-1",
      });
      const pixel = Device.android("android-1", { label: "Pixel 9", pushToken: "fcm-token-1" });

      return story(
        User.registerDevice(alice, iphone),
        Story.ok(),
        User.registerDevice(alice, pixel),
        Story.ok(),

        // v1 stays iOS-only; v2 lists both platforms.
        User.listDevices(alice, "v1"),
        Story.response("v1 returns only iOS", (res) => {
          expect(res.status).toBe(200);
          expect(
            (
              res.body as { readonly devices: ReadonlyArray<{ readonly deviceId: string }> }
            ).devices.map((d) => d.deviceId),
          ).toEqual(["ios-1"]);
        }),
        User.listDevices(alice, "v2"),
        Story.response("v2 returns iOS and Android", (res) => {
          expect(res.status).toBe(200);
          expect(
            (res.body as { readonly devices: ReadonlyArray<{ readonly deviceId: string }> }).devices
              .map((d) => d.deviceId)
              .toSorted(),
          ).toEqual(["android-1", "ios-1"]);
        }),

        // Live Activity registration for a missing/pruned device returns 404.
        User.registerLiveActivity(alice, "pruned-device", "la-token-orphan"),
        Story.status(404),

        // Re-registering an iOS device with an active Live Activity does not remote-start a duplicate.
        User.link(alice, box, { managedTunnelsEnabled: false }),
        Host.publishActivity(box, "thread-1"),
        Story.ok(),
        Story.drainApns(),
        User.registerLiveActivity(alice, iphone, "la-token-1"),
        Story.ok(),
        Story.drainApns(),
        External.clearRecorded("apns"),

        User.registerDevice(alice, iphone),
        Story.ok(),
        Story.drainApns(),
        Story.expect("no duplicate Live Activity start push sent", ({ ctx }) => {
          const starts = ctx.http.apnsRequests.filter(
            (req) =>
              req.headers["apns-push-type"] === "liveactivity" &&
              (decodeJson(req.bodyText).aps as { readonly event?: string } | undefined)?.event ===
                "start",
          );
          expect(starts).toHaveLength(0);
        }),
      );
    },
  );

  it.effect(
    "verifies publish signatures, delivers iOS APNs with dynamic bundle/env, deduplicates attempts, handles 410 invalidation, and reclaims expired leases",
    () => {
      const alice = User.ref("user_apns");
      const box = Host.ref("env-apns-1");
      const prodPhone = Device.ios("ios-prod", {
        label: "Prod iPhone",
        bundleId: "com.t3tools.t3code",
        apsEnvironment: "production",
        pushToken: "push-prod-1",
        pushToStartToken: "pts-prod-1",
      });
      const pushOnlyPad = Device.ios("ios-push-only", {
        label: "Push-only iPad",
        bundleId: "com.t3tools.t3code.dev",
        apsEnvironment: "sandbox",
        pushToken: "push-only-1",
        preferences: { liveActivitiesEnabled: false },
      });
      const quietPhone = Device.ios("ios-quiet", {
        label: "Quiet iPhone",
        pushToken: "push-quiet-1",
        preferences: { liveActivitiesEnabled: false, notificationsEnabled: false },
      });
      const fixedJti = randomJti();

      return story(
        User.link(alice, box, { managedTunnelsEnabled: false }),
        User.registerDevice(alice, prodPhone),
        Story.ok(),
        User.registerDevice(alice, pushOnlyPad),
        Story.ok(),
        User.registerDevice(alice, quietPhone),
        Story.ok(),
        User.registerLiveActivity(alice, prodPhone, "la-prod-token-1"),
        Story.ok(),
        Story.drainApns(),
        External.clearRecorded("apns"),

        // Tampered state, rate-limited publish, and replayed jti are rejected.
        Host.publishActivity(box, "thread-1", {
          overrideBodyState: makeActivityState(box.id, "thread-1", { headline: "Tampered" }),
        }),
        Story.status(401),
        External.setRateLimit("allowAgentActivityPublish", () => false),
        Host.publishActivity(box, "thread-1"),
        Story.status(429),
        External.setRateLimit("allowAgentActivityPublish", () => true),

        Host.publishActivity(box, "thread-1", { jti: fixedJti }),
        Story.ok(),
        Host.publishActivity(box, "thread-1", { jti: fixedJti }),
        Story.status(401),

        // Draining delivers production Live Activity update; quiet device gets nothing; redelivery is deduplicated.
        Story.drainApns(),
        Story.expect("prod LA update delivered, quiet skipped, duplicate batch ignored", (state) =>
          Effect.gen(function* () {
            expect(state.lastApnsBatch.length).toBeGreaterThan(0);
            const prodUpdate = state.ctx.http.apnsRequests.find((req) =>
              req.url.includes("api.push.apple.com/3/device/la-prod-token-1"),
            );
            expect(prodUpdate?.headers["apns-topic"]).toBe(
              "com.t3tools.t3code.push-type.liveactivity",
            );
            expect(
              state.ctx.http.apnsRequests.filter((req) => req.url.includes("push-quiet-1")),
            ).toHaveLength(0);

            const beforeDup = state.ctx.http.apnsRequests.length;
            yield* state.ctx.run(
              Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (deliveries) =>
                deliveries.processBatch(
                  Stream.fromIterable(state.lastApnsBatch.map((body) => ({ body }))),
                ),
              ),
            );
            expect(state.ctx.http.apnsRequests.length).toBe(beforeDup);
          }),
        ),

        // Completion sends sandbox alert push to push-only iPad and still skips quiet device.
        External.clearRecorded("apns"),
        Story.advance("5 seconds"),
        Host.publishActivity(box, "thread-1", { phase: "completed", headline: "All green" }),
        Story.ok(),
        Story.drainApns(),
        Story.expect("push-only iPad receives sandbox alert", ({ ctx }) => {
          const alert = ctx.http.apnsRequests.find((req) =>
            req.url.includes("api.sandbox.push.apple.com/3/device/push-only-1"),
          );
          expect(alert?.headers["apns-push-type"]).toBe("alert");
          expect(
            ctx.http.apnsRequests.filter((req) => req.url.includes("push-quiet-1")),
          ).toHaveLength(0);
        }),

        // APNs 410 Unregistered clears the dead Live Activity token in Postgres.
        External.setApnsResponder((req) =>
          req.url.includes("la-prod-token-1")
            ? new Response('{"reason":"Unregistered"}', { status: 410 })
            : new Response("{}", { status: 200, headers: { "apns-id": "ok-id" } }),
        ),
        Story.advance("5 seconds"),
        Host.publishActivity(box, "thread-2", {
          phase: "waiting_for_approval",
          headline: "Need approval",
        }),
        Story.ok(),
        Story.drainApns(),
        External.setApnsResponder(undefined),
        Story.expect("410 invalidated Live Activity token", ({ ctx }) =>
          Effect.promise(() =>
            ctx.db
              .select()
              .from(relayLiveActivities)
              .where(eq(relayLiveActivities.deviceId, "ios-prod")),
          ).pipe(
            Effect.map((rows) => {
              expect(rows[0]?.activityPushToken).toBeNull();
            }),
          ),
        ),

        // DeliveryAttempts claim lease prevents duplicate claims while live and reclaims after 10m expiry.
        Story.expect("claim lease blocks while active", ({ ctx }) =>
          Effect.gen(function* () {
            const claimInput = {
              sourceJobId: "claim-reclaim-1",
              kind: "push_notification",
              userId: alice.userId,
              deviceId: "ios-prod",
              environmentId: box.id,
              threadId: "thread-1",
              token: "push-prod-1",
            };
            const first = yield* ctx.run(
              Effect.flatMap(DeliveryAttempts.DeliveryAttempts, (a) =>
                a.claimSourceJob(claimInput),
              ),
            );
            const second = yield* ctx.run(
              Effect.flatMap(DeliveryAttempts.DeliveryAttempts, (a) =>
                a.claimSourceJob(claimInput),
              ),
            );
            expect(first).toBe("claimed");
            expect(second).toBe("in_flight");
          }),
        ),
        Story.advance("11 minutes"),
        Story.expect("expired claim lease is reclaimed", ({ ctx }) =>
          ctx
            .run(
              Effect.flatMap(DeliveryAttempts.DeliveryAttempts, (a) =>
                a.claimSourceJob({
                  sourceJobId: "claim-reclaim-1",
                  kind: "push_notification",
                  userId: alice.userId,
                  deviceId: "ios-prod",
                  environmentId: box.id,
                  threadId: "thread-1",
                  token: "push-prod-1",
                }),
              ),
            )
            .pipe(
              Effect.map((reclaimed) => {
                expect(reclaimed).toBe("claimed");
              }),
            ),
        ),
      );
    },
  );

  it.effect(
    "routes Android activity through FCM with user_hash, silent registration replays, batch coalescing, and rotated-token drops",
    () => {
      const alice = User.ref("user_fcm");
      const box = Host.ref("env-fcm-1");
      const modern = Device.android("android-modern", {
        label: "Modern Pixel",
        appVersion: "2.4.0",
        pushToken: "fcm-modern-v1",
      });
      const legacy = Device.android("android-legacy", {
        label: "Legacy Pixel",
        androidApiLevel: 34,
        appVersion: "2.3.0",
        pushToken: "fcm-legacy-v1",
      });
      const muted = Device.android("android-off", {
        label: "Muted Pixel",
        pushToken: "fcm-off-v1",
        preferences: { liveActivitiesEnabled: false, notificationsEnabled: false },
      });

      const parseFcmMessages = (requests: ReadonlyArray<{ readonly bodyText: string }>) =>
        requests.map(
          (req) =>
            (
              decodeJson(req.bodyText) as {
                readonly message: {
                  readonly token: string;
                  readonly data: Record<string, string>;
                };
              }
            ).message,
        );

      return story(
        User.link(alice, box, { managedTunnelsEnabled: false }),
        Host.publishActivity(box, "thread-a"),
        Story.ok(),

        User.registerDevice(alice, modern),
        Story.ok(),
        User.registerDevice(alice, legacy),
        Story.ok(),
        User.registerDevice(alice, muted),
        Story.ok(),

        // Registration replay sends user_hash on 2.4.0, user_id on 2.3.0, and silent clear on muted device.
        Story.drainFcm({ retried: 0 }),
        Story.expect("modern/legacy/muted replay payloads match contract", ({ ctx }) => {
          const messages = parseFcmMessages(ctx.http.fcmRequests);
          const modernMsg = messages.find((m) => m.token === "fcm-modern-v1");
          const legacyMsg = messages.find((m) => m.token === "fcm-legacy-v1");
          const offMsg = messages.find((m) => m.token === "fcm-off-v1");
          expect(modernMsg?.data.alert_id).toBeUndefined();
          expect(modernMsg?.data.user_hash).toBeDefined();
          expect(modernMsg?.data.user_id).toBeUndefined();
          expect(legacyMsg?.data.user_id).toBe(alice.userId);
          expect(offMsg?.data.alert_id).toBeUndefined();
          expect(offMsg?.data.active).toBe("false");
        }),

        // Burst two updates before draining: queue coalesces to latest completion alert; muted gets nothing.
        External.clearRecorded("fcm"),
        Story.advance("5 seconds"),
        Host.publishActivity(box, "thread-a", { phase: "running", headline: "Step 2" }),
        Story.ok(),
        Story.advance("2 seconds"),
        Host.publishActivity(box, "thread-a", { phase: "completed", headline: "Finished" }),
        Story.ok(),
        Story.drainFcm(),
        Story.expect("burst coalesced to 1 completion alert", ({ ctx }) => {
          const messages = parseFcmMessages(ctx.http.fcmRequests);
          const modernBurst = messages.filter((m) => m.token === "fcm-modern-v1");
          expect(modernBurst).toHaveLength(1);
          expect(modernBurst[0]?.data.alert_title).toBeDefined();
          expect(messages.filter((m) => m.token === "fcm-off-v1")).toHaveLength(0);
        }),

        // Rotating push token before queue drain drops stale queued job.
        External.clearRecorded("fcm"),
        Story.advance("5 seconds"),
        Host.publishActivity(box, "thread-b", {
          phase: "waiting_for_approval",
          headline: "Approve me",
        }),
        Story.ok(),
        Story.do("rotate modern device token before drain", ({ ctx }) =>
          Effect.promise(() =>
            ctx.db
              .update(relayMobileDevices)
              .set({ pushToken: "fcm-modern-v2" })
              .where(eq(relayMobileDevices.deviceId, "android-modern")),
          ),
        ),
        Story.drainFcm(),
        Story.expect("stale v1 token receives zero sends", ({ ctx }) => {
          const sentToOld = parseFcmMessages(ctx.http.fcmRequests).filter(
            (m) => m.token === "fcm-modern-v1",
          );
          expect(sentToOld).toHaveLength(0);
        }),
      );
    },
  );

  it.effect(
    "prunes expired activity rows, abandoned Live Activities, 30-day tokenless devices, and 30-day revoked links on cron",
    () => {
      const daysAgo = (days: number) =>
        DateTime.formatIso(DateTime.makeUnsafe(DEFAULT_START_TIME - days * 86_400_000));
      const minutesAgo = (minutes: number) =>
        DateTime.formatIso(DateTime.makeUnsafe(DEFAULT_START_TIME - minutes * 60_000));
      const envPrune = EnvironmentId.make("env-prune");

      return story(
        Story.do("seed expired and fresh rows across activity, devices, LA, and links", ({ ctx }) =>
          Effect.gen(function* () {
            yield* Effect.promise(() =>
              ctx.db.insert(relayAgentActivityRows).values([
                {
                  environmentId: envPrune,
                  environmentPublicKey: "pk-prune",
                  threadId: "done-old",
                  stateJson: makeActivityState(envPrune, "done-old", {
                    phase: "completed",
                    headline: "Done",
                    updatedAt: minutesAgo(31),
                  }),
                  updatedAt: minutesAgo(31),
                  createdAt: minutesAgo(60),
                },
                {
                  environmentId: envPrune,
                  environmentPublicKey: "pk-prune",
                  threadId: "active-expired",
                  stateJson: makeActivityState(envPrune, "active-expired", {
                    phase: "running",
                    headline: "Stuck",
                    updatedAt: minutesAgo(24 * 60 + 1),
                  }),
                  updatedAt: minutesAgo(24 * 60 + 1),
                  createdAt: minutesAgo(24 * 60 + 1),
                },
                {
                  environmentId: envPrune,
                  environmentPublicKey: "pk-prune",
                  threadId: "active-fresh",
                  stateJson: makeActivityState(envPrune, "active-fresh", {
                    phase: "running",
                    headline: "Live",
                    updatedAt: minutesAgo(2),
                  }),
                  updatedAt: minutesAgo(2),
                  createdAt: minutesAgo(2),
                },
              ]),
            );
            yield* Effect.promise(() =>
              ctx.db.insert(relayMobileDevices).values([
                {
                  userId: "user_prune",
                  deviceId: "dev-dead-31d",
                  label: "Old Dead",
                  platform: "ios",
                  iosMajorVersion: 18,
                  pushToken: null,
                  pushToStartToken: null,
                  preferencesJson: ALL_ENABLED_PREFERENCES,
                  createdAt: daysAgo(60),
                  updatedAt: daysAgo(31),
                },
                {
                  userId: "user_prune",
                  deviceId: "dev-armed-31d",
                  label: "Armed Old",
                  platform: "ios",
                  iosMajorVersion: 18,
                  pushToken: null,
                  pushToStartToken: null,
                  preferencesJson: ALL_ENABLED_PREFERENCES,
                  createdAt: daysAgo(60),
                  updatedAt: daysAgo(31),
                },
                {
                  userId: "user_prune",
                  deviceId: "dev-recent-29d",
                  label: "Recent Dead",
                  platform: "ios",
                  iosMajorVersion: 18,
                  pushToken: null,
                  pushToStartToken: null,
                  preferencesJson: ALL_ENABLED_PREFERENCES,
                  createdAt: daysAgo(60),
                  updatedAt: daysAgo(29),
                },
                {
                  userId: "user_prune",
                  deviceId: "dev-healthy",
                  label: "Healthy",
                  platform: "ios",
                  iosMajorVersion: 18,
                  pushToken: "healthy-token",
                  pushToStartToken: null,
                  preferencesJson: ALL_ENABLED_PREFERENCES,
                  createdAt: daysAgo(60),
                  updatedAt: daysAgo(45),
                },
              ]),
            );
            yield* Effect.promise(() =>
              ctx.db.insert(relayLiveActivities).values([
                {
                  userId: "user_prune",
                  deviceId: "dev-dead-31d",
                  activityPushToken: null,
                  lastAggregateJson: null,
                  endedAt: null,
                  updatedAt: daysAgo(31),
                  createdAt: daysAgo(60),
                },
                {
                  userId: "user_prune",
                  deviceId: "dev-armed-31d",
                  activityPushToken: "armed-la",
                  lastAggregateJson: null,
                  endedAt: null,
                  updatedAt: daysAgo(31),
                  createdAt: daysAgo(60),
                },
                {
                  userId: "user_prune",
                  deviceId: "dev-healthy",
                  activityPushToken: "live-la",
                  lastAggregateJson: {
                    title: "Old",
                    subtitle: "Done",
                    activeCount: 0,
                    updatedAt: daysAgo(2),
                    activities: [],
                  },
                  endedAt: daysAgo(2),
                  updatedAt: daysAgo(2),
                  createdAt: daysAgo(5),
                },
              ]),
            );
            yield* Effect.promise(() =>
              ctx.db.insert(relayEnvironmentLinks).values([
                {
                  userId: "user_prune",
                  environmentId: "env-revoked-old",
                  environmentPublicKey: "pk-1",
                  environmentLabel: "Old",
                  endpointHttpBaseUrl: "http://127.0.0.1:3773",
                  endpointWsBaseUrl: "ws://127.0.0.1:3773",
                  endpointProviderKind: "manual",
                  notificationsEnabled: true,
                  liveActivitiesEnabled: true,
                  managedTunnelsEnabled: false,
                  holdWebhooksWhileOffline: false,
                  revokedAt: daysAgo(31),
                  createdAt: daysAgo(60),
                  updatedAt: daysAgo(31),
                },
                {
                  userId: "user_prune",
                  environmentId: "env-revoked-recent",
                  environmentPublicKey: "pk-2",
                  environmentLabel: "Recent",
                  endpointHttpBaseUrl: "http://127.0.0.1:3773",
                  endpointWsBaseUrl: "ws://127.0.0.1:3773",
                  endpointProviderKind: "manual",
                  notificationsEnabled: true,
                  liveActivitiesEnabled: true,
                  managedTunnelsEnabled: false,
                  holdWebhooksWhileOffline: false,
                  revokedAt: daysAgo(29),
                  createdAt: daysAgo(60),
                  updatedAt: daysAgo(29),
                },
              ]),
            );
          }),
        ),
        Story.cron(),
        Story.expect("only fresh/active/recent records survive cron pruning", ({ ctx }) =>
          Effect.gen(function* () {
            const remainingActivity = yield* Effect.promise(() =>
              ctx.db.select().from(relayAgentActivityRows),
            );
            expect(remainingActivity.map((r) => r.threadId)).toEqual(["active-fresh"]);

            const remainingDevices = yield* Effect.promise(() =>
              ctx.db.select().from(relayMobileDevices),
            );
            expect(remainingDevices.map((d) => d.deviceId).toSorted()).toEqual([
              "dev-armed-31d",
              "dev-healthy",
              "dev-recent-29d",
            ]);

            const healthyLa = yield* Effect.promise(() =>
              ctx.db
                .select()
                .from(relayLiveActivities)
                .where(eq(relayLiveActivities.deviceId, "dev-healthy")),
            );
            expect(healthyLa[0]?.lastAggregateJson).toBeNull();

            const remainingLinks = yield* Effect.promise(() =>
              ctx.db.select().from(relayEnvironmentLinks),
            );
            expect(remainingLinks.map((l) => l.environmentId)).toEqual(["env-revoked-recent"]);
          }),
        ),
      );
    },
  );
});
