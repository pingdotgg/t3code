import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { eq } from "drizzle-orm";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as ApnsDeliveries from "../src/agentActivity/ApnsDeliveries.ts";
import * as DeliveryAttempts from "../src/agentActivity/DeliveryAttempts.ts";
import * as RelaySchema from "../src/persistence/schema.ts";
import * as Crypto from "../testkit/story/Crypto.ts";
import * as Story from "../testkit/story/Story.ts";

const decodeJson = (text: string) => JSON.parse(text) as Record<string, unknown>;

describe("Spec: Agent Activity, Mobile Devices, APNs, FCM, and Pruning", () => {
  const story = Story.make({ name: "agent-activity-and-push" });

  it.effect(
    "keeps v1 devices iOS-only while v2 lists all platforms, rejects pruned Live Activity devices, and avoids spurious remote-starts",
    () => {
      const alice = Story.User.ref("user_devices");
      const box = Story.Host.ref("env-ios-1");
      const iphone = Story.Device.ios("ios-1", {
        label: "Julius iPhone",
        appVersion: "2.4.0",
        bundleId: "com.t3tools.t3code",
        apsEnvironment: "production",
        pushToken: "apns-push-1",
        pushToStartToken: "apns-pts-1",
      });
      const pixel = Story.Device.android("android-1", {
        label: "Pixel 9",
        pushToken: "fcm-token-1",
      });

      return story(
        Story.User.registerDevice(alice, iphone),
        Story.ok(),
        Story.User.registerDevice(alice, pixel),
        Story.ok(),

        // v1 stays iOS-only; v2 lists both platforms.
        Story.User.listDevices(alice, "v1"),
        Story.response("v1 returns only iOS", (res) => {
          expect(res.status).toBe(200);
          expect(
            (
              res.body as { readonly devices: ReadonlyArray<{ readonly deviceId: string }> }
            ).devices.map((d) => d.deviceId),
          ).toEqual(["ios-1"]);
        }),
        Story.User.listDevices(alice, "v2"),
        Story.response("v2 returns iOS and Android", (res) => {
          expect(res.status).toBe(200);
          expect(
            (res.body as { readonly devices: ReadonlyArray<{ readonly deviceId: string }> }).devices
              .map((d) => d.deviceId)
              .toSorted(),
          ).toEqual(["android-1", "ios-1"]);
        }),

        // Live Activity registration for a missing/pruned device returns 404.
        Story.User.registerLiveActivity(alice, "pruned-device", "la-token-orphan"),
        Story.status(404),

        // Re-registering an iOS device with an active Live Activity does not remote-start a duplicate.
        Story.User.link(alice, box, { managedTunnelsEnabled: false }),
        Story.Host.publishActivity(box, "thread-1"),
        Story.ok(),
        Story.drainApns(),
        Story.User.registerLiveActivity(alice, iphone, "la-token-1"),
        Story.ok(),
        Story.drainApns(),
        Story.External.clearRecorded("apns"),

        Story.User.registerDevice(alice, iphone),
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
      const alice = Story.User.ref("user_apns");
      const box = Story.Host.ref("env-apns-1");
      const prodPhone = Story.Device.ios("ios-prod", {
        label: "Prod iPhone",
        bundleId: "com.t3tools.t3code",
        apsEnvironment: "production",
        pushToken: "push-prod-1",
        pushToStartToken: "pts-prod-1",
      });
      const pushOnlyPad = Story.Device.ios("ios-push-only", {
        label: "Push-only iPad",
        bundleId: "com.t3tools.t3code.dev",
        apsEnvironment: "sandbox",
        pushToken: "push-only-1",
        preferences: { liveActivitiesEnabled: false },
      });
      const quietPhone = Story.Device.ios("ios-quiet", {
        label: "Quiet iPhone",
        pushToken: "push-quiet-1",
        preferences: { liveActivitiesEnabled: false, notificationsEnabled: false },
      });
      const fixedJti = Crypto.randomJti();

      return story(
        Story.User.link(alice, box, { managedTunnelsEnabled: false }),
        Story.User.registerDevice(alice, prodPhone),
        Story.ok(),
        Story.User.registerDevice(alice, pushOnlyPad),
        Story.ok(),
        Story.User.registerDevice(alice, quietPhone),
        Story.ok(),
        Story.User.registerLiveActivity(alice, prodPhone, "la-prod-token-1"),
        Story.ok(),
        Story.drainApns(),
        Story.External.clearRecorded("apns"),

        // Tampered state, rate-limited publish, and replayed jti are rejected without mutating DB or queues.
        Story.Host.publishActivity(box, "thread-1", {
          overrideBodyState: Crypto.makeActivityState(box.id, "thread-1", { headline: "Tampered" }),
        }),
        Story.status(401),
        Story.External.setRateLimit("allowAgentActivityPublish", () => false),
        Story.Host.publishActivity(box, "thread-1"),
        Story.status(429),
        Story.External.setRateLimit("allowAgentActivityPublish", () => true),
        Story.expect("rejected publishes write no activity rows and enqueue no pushes", ({ ctx }) =>
          Effect.promise(() => ctx.db.select().from(RelaySchema.relayAgentActivityRows)).pipe(
            Effect.map((rows) => {
              expect(rows).toEqual([]);
              expect(ctx.queues.apnsJobs).toEqual([]);
              expect(ctx.queues.fcmJobs).toEqual([]);
            }),
          ),
        ),

        Story.Host.publishActivity(box, "thread-1", { jti: fixedJti }),
        Story.ok(),
        Story.expect("replay rejection leaves queued jobs unchanged", ({ ctx }) => {
          expect(ctx.queues.apnsJobs.length).toBeGreaterThan(0);
        }),
        Story.do("capture job counts before replay", (state) => {
          state.lastApnsBatch = [...state.ctx.queues.apnsJobs];
        }),
        Story.Host.publishActivity(box, "thread-1", { jti: fixedJti }),
        Story.status(401),
        Story.expect("replayed publish enqueues nothing extra", (state) => {
          expect(state.ctx.queues.apnsJobs).toHaveLength(state.lastApnsBatch.length);
          expect(state.ctx.queues.fcmJobs).toEqual([]);
        }),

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
        Story.External.clearRecorded("apns"),
        Story.advance("5 seconds"),
        Story.Host.publishActivity(box, "thread-1", { phase: "completed", headline: "All green" }),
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
        Story.External.setApnsResponder((req) =>
          req.url.includes("la-prod-token-1")
            ? new Response('{"reason":"Unregistered"}', { status: 410 })
            : new Response("{}", { status: 200, headers: { "apns-id": "ok-id" } }),
        ),
        Story.advance("5 seconds"),
        Story.Host.publishActivity(box, "thread-2", {
          phase: "waiting_for_approval",
          headline: "Need approval",
        }),
        Story.ok(),
        Story.drainApns(),
        Story.External.setApnsResponder(undefined),
        Story.expect("410 invalidated Live Activity token", ({ ctx }) =>
          Effect.promise(() =>
            ctx.db
              .select()
              .from(RelaySchema.relayLiveActivities)
              .where(eq(RelaySchema.relayLiveActivities.deviceId, "ios-prod")),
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

  it.effect("alerts once for a result that is a Live Activity's first content", () => {
    const alice = Story.User.ref("user_first_result");
    const box = Story.Host.ref("env-first-result");
    const phone = Story.Device.ios("ios-first-result", {
      label: "iPhone",
      pushToken: "push-first-result",
    });
    const expectAlerts = (label: string, expected: ReadonlyArray<string>) =>
      Story.expect(label, ({ ctx }) => {
        expect(ctx.http.apnsRequests.length).toBeGreaterThan(0);
        expect(
          ctx.http.apnsRequests.flatMap((request) => {
            const { alert } = decodeJson(request.bodyText).aps as {
              readonly alert?: { readonly title: string };
            };
            return alert === undefined ? [] : [alert.title];
          }),
        ).toEqual(expected);
      });
    const finishedAt = DateTime.formatIso(DateTime.makeUnsafe(Story.DEFAULT_START_TIME));

    return story(
      Story.User.link(alice, box, { managedTunnelsEnabled: false }),
      Story.User.registerDevice(alice, phone),
      Story.ok(),
      Story.User.registerLiveActivity(alice, phone, "la-first-result"),
      Story.ok(),
      Story.drainApns(),
      Story.External.clearRecorded("apns"),

      // A side chat publishes only its result, so no running state set a baseline.
      Story.Host.publishActivity(box, "side-chat", {
        phase: "completed",
        threadTitle: "Side question",
        updatedAt: finishedAt,
      }),
      Story.ok(),
      Story.drainApns(),
      expectAlerts("the first delivery alerts", ["Side question"]),

      // Registering again clears the baseline; repainting the finished card stays silent.
      Story.External.clearRecorded("apns"),
      Story.User.registerLiveActivity(alice, phone, "la-first-result"),
      Story.ok(),
      Story.drainApns(),
      expectAlerts("the registration replay is silent", []),
    );
  });

  it.effect.each([
    { host: "a current host", sendsResultTime: true },
    { host: "a host without result times", sendsResultTime: false },
  ])("alerts once per phone for a result the full card cannot show, from $host", (testCase) => {
    const alice = Story.User.ref("user_full_card");
    const box = Story.Host.ref("env-full-card");
    const phone = Story.Device.ios("ios-full-card", { label: "iPhone", pushToken: "push-full" });
    const pixel = Story.Device.android("android-full-card", {
      label: "Pixel",
      pushToken: "fcm-full",
    });
    const t1Result = testCase.sendsResultTime
      ? {
          runCompletedAt: DateTime.formatIso(DateTime.makeUnsafe(Story.DEFAULT_START_TIME + 7_000)),
        }
      : {};
    const publish = (
      threadId: string,
      phase: "running" | "completed",
      options: { readonly threadTitle?: string; readonly runCompletedAt?: string } = {},
    ) => [
      Story.advance("1 second"),
      Story.Host.publishActivity(box, threadId, { phase, threadTitle: threadId, ...options }),
      Story.ok(),
      Story.drainApns(),
      Story.drainFcm(),
    ];
    const expectAlerts = (label: string, expected: ReadonlyArray<string>) =>
      Story.expect(label, ({ ctx }) => {
        const cards = ctx.http.apnsRequests.map(
          (request) =>
            decodeJson(request.bodyText).aps as {
              readonly alert?: { readonly title: string };
              readonly "content-state"?: unknown;
            },
        );
        expect(cards.length).toBeGreaterThan(0);
        expect(cards.flatMap(({ alert }) => (alert ? [alert.title] : []))).toEqual(expected);
        expect(JSON.stringify(cards)).not.toContain("runCompletedAt");
        const messages = ctx.http.fcmRequests.map(
          (request) =>
            (
              decodeJson(request.bodyText) as {
                readonly message: { readonly data: Record<string, string> };
              }
            ).message.data,
        );
        expect(messages.length).toBeGreaterThan(0);
        expect(messages.flatMap((data) => data.alert_title ?? [])).toEqual(expected);
      });

    return story(
      Story.User.link(alice, box, { managedTunnelsEnabled: false }),
      Story.User.registerDevice(alice, phone),
      Story.ok(),
      Story.User.registerDevice(alice, pixel),
      Story.ok(),
      Story.User.registerLiveActivity(alice, phone, "la-full-card"),
      Story.ok(),
      ...["t1", "t2", "t3", "t4", "t5", "t6"].flatMap((id) => publish(id, "running")),
      Story.External.clearRecorded("apns"),
      Story.External.clearRecorded("fcm"),

      ...publish("t1", "completed", t1Result),
      expectAlerts("the hidden result alerts", ["t1"]),

      // Registering clears a phone's history. A later rename is not a new result.
      Story.advance("3 minutes"),
      Story.do("forget the Android history, as on a new device", ({ ctx }) =>
        Effect.promise(() =>
          ctx.db
            .delete(RelaySchema.relayLiveActivities)
            .where(eq(RelaySchema.relayLiveActivities.deviceId, "android-full-card")),
        ),
      ),
      Story.User.registerDevice(alice, pixel),
      Story.ok(),
      Story.User.registerLiveActivity(alice, phone, "la-full-card"),
      Story.ok(),
      Story.drainApns(),
      Story.drainFcm(),
      Story.External.clearRecorded("apns"),
      Story.External.clearRecorded("fcm"),
      // Past the iPhone's update throttle, so the rename itself reaches the card.
      Story.advance("20 seconds"),
      ...publish("t1", "completed", { threadTitle: "renamed", ...t1Result }),
      ...publish("t2", "running"),
      expectAlerts("the rename is silent", []),

      // The same holds when the registration replay is lost.
      Story.External.clearRecorded("apns"),
      Story.External.clearRecorded("fcm"),
      Story.User.registerLiveActivity(alice, phone, "la-full-card"),
      Story.ok(),
      Story.do("lose the replay", (state) => {
        expect(state.ctx.queues.apnsJobs.length).toBeGreaterThan(0);
        state.ctx.queues.apnsJobs.length = 0;
      }),
      ...publish("t1", "completed", { threadTitle: "renamed again", ...t1Result }),
      expectAlerts("a rename after a lost replay is silent", []),

      // A slot opens, so t1 now appears on the card beside the new result.
      Story.External.clearRecorded("apns"),
      Story.External.clearRecorded("fcm"),
      ...publish("t2", "completed"),
      expectAlerts("only the new result alerts", ["t2"]),

      // The environment keeps its card but turns alerts off.
      ...["t7", "t8"].flatMap((id) => publish(id, "running")),
      Story.do("mute the environment", ({ ctx }) =>
        Effect.promise(() =>
          ctx.db
            .update(RelaySchema.relayEnvironmentLinks)
            .set({ notificationsEnabled: false })
            .where(eq(RelaySchema.relayEnvironmentLinks.environmentId, box.id)),
        ),
      ),
      Story.External.clearRecorded("apns"),
      Story.External.clearRecorded("fcm"),
      ...publish("t7", "completed"),
      expectAlerts("a muted environment updates the card silently", []),
    );
  });

  it.effect(
    "applies each publish proof once whatever the host clock does, still delivers retried states, and keeps guarding through window changes, removal, and pruning",
    () => {
      const alice = Story.User.ref("user_replay");
      const box = Story.Host.ref("env-replay-1");
      const pad = Story.Device.ios("ios-replay", {
        label: "Push-only iPad",
        pushToken: "push-replay-1",
        preferences: { liveActivitiesEnabled: false },
      });
      const updatedAt = DateTime.formatIso(DateTime.makeUnsafe(Story.DEFAULT_START_TIME + 605_000));
      const completed = { phase: "completed", headline: "All green", updatedAt } as const;
      const expectRows = (label: string, expected: ReadonlyArray<string>) =>
        Story.expect(label, ({ ctx }) =>
          Effect.promise(() => ctx.db.select().from(RelaySchema.relayAgentActivityRows)).pipe(
            Effect.map((rows) => {
              expect(
                rows
                  .map((row) => `${row.threadId}:${row.stateJson?.phase ?? "removed"}`)
                  .toSorted(),
              ).toEqual(expected);
            }),
          ),
        );

      return story(
        Story.User.link(alice, box, { managedTunnelsEnabled: false }),
        Story.User.registerDevice(alice, pad),
        Story.ok(),
        Story.drainApns(),

        // A proof stays remembered after the row moves on to a new window.
        Story.Host.publishActivity(box, "windowed"),
        Story.ok(),
        Story.advance("590 seconds"),
        Story.Host.publishActivity(box, "windowed", { captureAs: "end of window" }),
        Story.ok(),
        Story.advance("15 seconds"),
        Story.Host.publishActivity(box, "windowed", { removed: true }),
        Story.ok(),
        Story.Host.replayActivity("end of window"),
        Story.status(401, { reason: "replayed_nonce" }),

        // Two states signed in the same second both apply; replays apply neither again.
        Story.Host.publishActivity(box, "t", { captureAs: "first" }),
        Story.ok(),
        Story.Host.publishActivity(box, "t", {
          phase: "waiting_for_approval",
          captureAs: "second",
        }),
        Story.ok(),
        Story.Host.replayActivity("first"),
        Story.status(401, { reason: "replayed_nonce" }),
        Story.Host.replayActivity("second"),
        Story.status(401, { reason: "replayed_nonce" }),
        expectRows("the later state stands", ["t:waiting_for_approval", "windowed:removed"]),

        // A host clock that steps back 45 seconds loses nothing: the completion still alerts.
        Story.Host.publishActivity(box, "clock", { clockOffsetSeconds: 45 }),
        Story.ok(),
        Story.do("forget queued pushes", (state) => {
          state.ctx.queues.apnsJobs.length = 0;
        }),
        Story.Host.publishActivity(box, "clock", { phase: "completed", headline: "Done" }),
        Story.ok(),
        Story.expect("the completion push is queued", ({ ctx }) => {
          expect(ctx.queues.apnsJobs.length).toBeGreaterThan(0);
        }),

        // A host retries an unchanged state after a failed delivery, so a fresh proof delivers again.
        Story.advance("1 second"),
        Story.Host.publishActivity(box, "t", { ...completed, captureAs: "completed" }),
        Story.ok(),
        Story.do("drop the first delivery", (state) => {
          expect(state.ctx.queues.apnsJobs.length).toBeGreaterThan(0);
          state.ctx.queues.apnsJobs.length = 0;
        }),
        Story.advance("1 second"),
        Story.Host.publishActivity(box, "t", completed),
        Story.ok(),
        Story.expect("the retry queues the push again", ({ ctx }) => {
          expect(ctx.queues.apnsJobs.length).toBeGreaterThan(0);
        }),

        // A removal and an already-old state both survive pruning while their proofs are valid.
        Story.advance("1 second"),
        Story.Host.publishActivity(box, "t", { removed: true }),
        Story.ok(),
        Story.Host.publishActivity(box, "old", {
          phase: "completed",
          updatedAt: "2020-01-01T00:00:00.000Z",
          captureAs: "old",
        }),
        Story.ok(),
        Story.cron(),
        Story.Host.replayActivity("completed"),
        Story.status(401, { reason: "replayed_nonce" }),
        Story.Host.replayActivity("old"),
        Story.status(401, { reason: "replayed_nonce" }),
        expectRows("the replays changed nothing", [
          "clock:completed",
          "old:completed",
          "t:removed",
          "windowed:removed",
        ]),

        Story.advance("31 minutes"),
        Story.cron(),
        expectRows("expired guards are pruned", []),
      );
    },
  );

  it.effect(
    "routes Android activity through FCM with user_hash, silent registration replays, batch coalescing, and rotated-token drops",
    () => {
      const alice = Story.User.ref("user_fcm");
      const box = Story.Host.ref("env-fcm-1");
      const modern = Story.Device.android("android-modern", {
        label: "Modern Pixel",
        appVersion: "2.4.0",
        pushToken: "fcm-modern-v1",
      });
      const legacy = Story.Device.android("android-legacy", {
        label: "Legacy Pixel",
        androidApiLevel: 34,
        appVersion: "2.3.0",
        pushToken: "fcm-legacy-v1",
      });
      const muted = Story.Device.android("android-off", {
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
        Story.User.link(alice, box, { managedTunnelsEnabled: false }),
        Story.Host.publishActivity(box, "thread-a"),
        Story.ok(),

        Story.User.registerDevice(alice, modern),
        Story.ok(),
        Story.User.registerDevice(alice, legacy),
        Story.ok(),
        Story.User.registerDevice(alice, muted),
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
        Story.External.clearRecorded("fcm"),
        Story.advance("5 seconds"),
        Story.Host.publishActivity(box, "thread-a", { phase: "running", headline: "Step 2" }),
        Story.ok(),
        Story.advance("2 seconds"),
        Story.Host.publishActivity(box, "thread-a", { phase: "completed", headline: "Finished" }),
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
        Story.External.clearRecorded("fcm"),
        Story.advance("5 seconds"),
        Story.Host.publishActivity(box, "thread-b", {
          phase: "waiting_for_approval",
          headline: "Approve me",
        }),
        Story.ok(),
        Story.do("rotate modern device token before drain", ({ ctx }) =>
          Effect.promise(() =>
            ctx.db
              .update(RelaySchema.relayMobileDevices)
              .set({ pushToken: "fcm-modern-v2" })
              .where(eq(RelaySchema.relayMobileDevices.deviceId, "android-modern")),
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
        DateTime.formatIso(DateTime.makeUnsafe(Story.DEFAULT_START_TIME - days * 86_400_000));
      const minutesAgo = (minutes: number) =>
        DateTime.formatIso(DateTime.makeUnsafe(Story.DEFAULT_START_TIME - minutes * 60_000));
      const envPrune = EnvironmentId.make("env-prune");

      return story(
        Story.do("seed expired and fresh rows across activity, devices, LA, and links", ({ ctx }) =>
          Effect.gen(function* () {
            yield* Effect.promise(() =>
              ctx.db.insert(RelaySchema.relayAgentActivityRows).values([
                {
                  environmentId: envPrune,
                  environmentPublicKey: "pk-prune",
                  threadId: "done-old",
                  stateJson: Crypto.makeActivityState(envPrune, "done-old", {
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
                  stateJson: Crypto.makeActivityState(envPrune, "active-expired", {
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
                  stateJson: Crypto.makeActivityState(envPrune, "active-fresh", {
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
              ctx.db.insert(RelaySchema.relayMobileDevices).values([
                {
                  userId: "user_prune",
                  deviceId: "dev-dead-31d",
                  label: "Old Dead",
                  platform: "ios",
                  iosMajorVersion: 18,
                  pushToken: null,
                  pushToStartToken: null,
                  preferencesJson: Story.ALL_ENABLED_PREFERENCES,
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
                  preferencesJson: Story.ALL_ENABLED_PREFERENCES,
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
                  preferencesJson: Story.ALL_ENABLED_PREFERENCES,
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
                  preferencesJson: Story.ALL_ENABLED_PREFERENCES,
                  createdAt: daysAgo(60),
                  updatedAt: daysAgo(45),
                },
              ]),
            );
            yield* Effect.promise(() =>
              ctx.db.insert(RelaySchema.relayLiveActivities).values([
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
              ctx.db.insert(RelaySchema.relayEnvironmentLinks).values([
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
              ctx.db.select().from(RelaySchema.relayAgentActivityRows),
            );
            expect(remainingActivity.map((r) => r.threadId)).toEqual(["active-fresh"]);

            const remainingDevices = yield* Effect.promise(() =>
              ctx.db.select().from(RelaySchema.relayMobileDevices),
            );
            expect(remainingDevices.map((d) => d.deviceId).toSorted()).toEqual([
              "dev-armed-31d",
              "dev-healthy",
              "dev-recent-29d",
            ]);

            const healthyLa = yield* Effect.promise(() =>
              ctx.db
                .select()
                .from(RelaySchema.relayLiveActivities)
                .where(eq(RelaySchema.relayLiveActivities.deviceId, "dev-healthy")),
            );
            expect(healthyLa[0]?.lastAggregateJson).toBeNull();

            const remainingLinks = yield* Effect.promise(() =>
              ctx.db.select().from(RelaySchema.relayEnvironmentLinks),
            );
            expect(remainingLinks.map((l) => l.environmentId)).toEqual(["env-revoked-recent"]);
          }),
        ),
      );
    },
  );
});
