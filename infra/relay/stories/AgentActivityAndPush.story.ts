import { describe, expect, it, vi } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { eq } from "drizzle-orm";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as ApnsDeliveries from "../src/agentActivity/ApnsDeliveries.ts";
import * as ApnsDeliveryQueue from "../src/agentActivity/ApnsDeliveryQueue.ts";
import * as DeliveryAttempts from "../src/agentActivity/DeliveryAttempts.ts";
import * as RelaySchema from "../src/persistence/schema.ts";
import * as Crypto from "../testkit/story/Crypto.ts";
import * as Story from "../testkit/story/Story.ts";

const decodeJson = (text: string) => JSON.parse(text) as Record<string, unknown>;

describe("Spec: Agent Activity, Mobile Devices, APNs, FCM, and Pruning", () => {
  const story = Story.make({ name: "agent-activity-and-push" });

  it.effect("filters one device's Live Activity while keeping its widget and alerts global", () => {
    const user = Story.User.ref("filtered");
    const home = Story.Host.ref("home");
    const work = Story.Host.ref("work");
    const phone = Story.Device.ios("phone", {
      label: "Phone",
      pushToken: "phone-alert",
      preferences: { liveActivityEnvironmentId: home.id },
    });
    const tablet = Story.Device.ios("tablet", { label: "Tablet" });
    const expectCounts = (label: string, filtered: number, all: number) =>
      Story.expect(label, ({ ctx }) => {
        const props = (token: string) => {
          const request = ctx.http.apnsRequests.find((req) => req.url.endsWith(token))!;
          const aps = decodeJson(request.bodyText).aps as { "content-state": { props: string } };
          return decodeJson(aps["content-state"].props);
        };
        expect(props("la-phone")).toMatchObject({
          activeCount: filtered,
          activities: Array.from({ length: filtered }, () => ({ environmentId: home.id })),
        });
        expect(props("la-tablet")).toMatchObject({ activeCount: all });
      });
    return story(
      Story.User.link(user, home, { managedTunnelsEnabled: false }),
      Story.User.link(user, work, { managedTunnelsEnabled: false }),
      Story.User.registerDevice(user, phone),
      Story.User.registerDevice(user, tablet),
      Story.Host.publishActivity(work, "other"),
      Story.Host.publishActivity(home, "selected"),
      Story.do("read the widget and Live Activity together", (state) =>
        state
          .dpopHttp(
            user,
            Story.Dpop.ref("default"),
            "GET",
            "/v1/mobile/agent-activity?liveActivityEnvironmentId=home",
          )
          .pipe(Effect.asVoid),
      ),
      Story.response("only the Live Activity is filtered", (response) => {
        expect(response.body).toMatchObject({
          aggregate: { activeCount: 2 },
          liveActivityAggregate: { activeCount: 1, activities: [{ environmentId: home.id }] },
        });
      }),
      Story.User.registerLiveActivity(user, phone, "la-phone"),
      Story.User.registerLiveActivity(user, tablet, "la-tablet"),
      Story.drainApns(),
      expectCounts("each device replays its own scope", 1, 2),
      Story.External.clearRecorded("apns"),
      Story.advance("5 seconds"),
      Story.Host.publishActivity(home, "second"),
      Story.drainApns(),
      expectCounts("publishes update the two counts independently", 2, 3),
      Story.External.clearRecorded("apns"),
      Story.advance("5 seconds"),
      Story.Host.publishActivity(work, "other", { phase: "waiting_for_approval" }),
      Story.drainApns(),
      Story.expect(
        "an excluded approval still rings without touching the filtered card",
        ({ ctx }) => {
          const tokens = ctx.http.apnsRequests.map((req) => req.url.split("/").at(-1));
          expect(tokens).toContain("phone-alert");
          expect(tokens).toContain("la-tablet");
          expect(tokens).not.toContain("la-phone");
        },
      ),
    );
  });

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

        Story.advance("3 minutes"),
        Story.External.clearRecorded("apns"),
        Story.User.registerDevice(alice, {
          ...iphone,
          preferences: { ...iphone.preferences, liveActivitiesEnabled: false },
        }),
        Story.ok(),
        Story.expect(
          "turning Live Activities back on during a queued end keeps the working card",
          (state) =>
            state.ctx.run(
              Effect.gen(function* () {
                const attempts = yield* DeliveryAttempts.DeliveryAttempts;
                const claim = attempts.claimSourceJob;
                using _enable = vi
                  .spyOn(attempts, "claimSourceJob")
                  .mockImplementationOnce((input) =>
                    claim(input).pipe(
                      Effect.tap(() =>
                        Story.User.registerDevice(alice, iphone).run(state).pipe(Effect.orDie),
                      ),
                    ),
                  );
                const { batch } = yield* state.ctx.drainApnsQueue();
                expect(batch).toMatchObject([{ payload: { kind: "live_activity_end" } }]);
                expect(state.ctx.http.apnsRequests).toHaveLength(0);
              }),
            ),
        ),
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
        preferences: { notifyOnInput: false },
      });
      const pushOnlyPad = Story.Device.ios("ios-push-only", {
        label: "Push-only iPad",
        bundleId: "com.t3tools.t3code.dev",
        apsEnvironment: "sandbox",
        pushToken: "push-only-1",
        preferences: { liveActivitiesEnabled: false, notifyOnInput: false },
      });
      const quietPhone = Story.Device.ios("ios-quiet", {
        label: "Quiet iPhone",
        pushToken: "push-quiet-1",
        preferences: { liveActivitiesEnabled: false, notificationsEnabled: false },
      });
      const fixedJti = Crypto.randomJti();
      const waiting = { phase: "waiting_for_input", deepLink: "/" + "界".repeat(222) } as const;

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

        // Draining delivers production Live Activity update; quiet device gets nothing.
        Story.drainApns(),
        Story.expect("prod LA update delivered without an attempt row, quiet skipped", (state) =>
          Effect.gen(function* () {
            const prodUpdate = state.ctx.http.apnsRequests.find((req) =>
              req.url.includes("api.push.apple.com/3/device/la-prod-token-1"),
            );
            expect(prodUpdate?.headers["apns-topic"]).toBe(
              "com.t3tools.t3code.push-type.liveactivity",
            );
            expect(
              state.ctx.http.apnsRequests.filter((req) => req.url.includes("push-quiet-1")),
            ).toHaveLength(0);
            expect(
              yield* Effect.promise(() =>
                state.ctx.db.select().from(RelaySchema.relayDeliveryAttempts),
              ),
            ).toEqual([]);
          }),
        ),

        Story.advance("4 minutes"),
        Story.Host.publishActivity(box, "thread-1", {
          clockOffsetSeconds: 60,
          updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Story.DEFAULT_START_TIME + 5 * 60_000)),
        }),
        Story.drainApns(),
        Story.advance("2 minutes"),
        Story.Host.publishActivity(box, "other", waiting),
        Story.do(
          "retry the older working snapshot after the new wait",
          ({ ctx, lastApnsBatch }) => {
            ctx.queues.apnsJobs.push(...lastApnsBatch);
          },
        ),
        Story.drainApns(),
        Story.advance("2 minutes"),
        Story.Host.publishActivity(box, "thread-1"),
        Story.Host.publishActivity(box, "thread-1"),
        Story.expect(
          "only the contended card retries while its first refresh is in flight",
          ({ ctx, lastApnsBatch }) =>
            ctx.run(
              Effect.gen(function* () {
                const [first, second] = ctx.queues.apnsJobs.splice(0);
                ctx.queues.apnsJobs.push(...lastApnsBatch, second);
                const queue = yield* ApnsDeliveryQueue.ApnsDeliveryQueue;
                yield* queue.enqueuePushNotification({
                  userId: alice.userId,
                  deviceId: "ios-prod",
                  token: "push-prod-1",
                  notification: {
                    title: "Result",
                    body: "Done",
                    environmentId: box.id,
                    threadId: "thread-1",
                    deepLink: "/",
                  },
                });
                const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
                ctx.http.setApnsResponder(() => {
                  ctx.http.setApnsResponder(undefined);
                  return ctx.drainApnsQueue().pipe(Effect.orDie, Effect.as(new Response("{}")));
                });
                yield* deliveries.processSignedJob(first);
                expect(ctx.queues.apnsJobs).toEqual([second]);
                expect(ctx.http.apnsRequests.at(-1)?.url).toContain("/device/push-prod-1");
              }),
            ),
        ),
        Story.drainApns(),
        Story.expect(
          "a quiet wait cannot renew work or suppress its next silent refresh",
          ({ ctx }) => {
            const updates = ctx.http.apnsRequests.filter((req) =>
              req.url.includes("la-prod-token-1"),
            );
            expect(updates.map((req) => req.headers["apns-priority"])).toEqual([
              "5",
              "5",
              "5",
              "10",
              "5",
            ]);
            expect(decodeJson(updates[2]!.bodyText).aps).toHaveProperty(
              "stale-date",
              Story.DEFAULT_START_TIME / 1_000 + 14 * 60,
            );
            expect(decodeJson(updates[3]!.bodyText).aps).not.toHaveProperty("alert");
          },
        ),

        // The four waiting rows leave no room for the minute-8 working row on the card.
        Story.advance("3 minutes"),
        ...["a", "b", "c"].map((id) => Story.Host.publishActivity(box, id, waiting)),
        Story.drainApns(),
        Story.expect("only the waits fit in the payload", ({ ctx }) => {
          const aps = decodeJson(ctx.http.apnsRequests.at(-1)!.bodyText).aps as {
            "content-state": { props: string };
          };
          expect(decodeJson(aps["content-state"].props).activities).toHaveLength(4);
        }),
        Story.Host.publishActivity(box, "c", waiting),
        Story.expect("deduplication still sees all five rows", ({ ctx }) => {
          expect(ctx.queues.apnsJobs).toHaveLength(0);
        }),
        Story.advance("2 minutes"),
        Story.External.clearRecorded("apns"),
        Story.Host.publishActivity(box, "a"),
        Story.drainApns(),
        Story.expect("work resumes in the same window as the fitted idle card", ({ ctx }) => {
          expect(ctx.http.apnsRequests.map((req) => req.headers["apns-priority"])).toEqual(["5"]);
          expect(decodeJson(ctx.http.apnsRequests[0]!.bodyText).aps).toHaveProperty(
            "stale-date",
            Story.DEFAULT_START_TIME / 1_000 + 23 * 60,
          );
        }),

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
        Story.expect("redelivered jobs that alert do not ring twice", (state) =>
          Effect.gen(function* () {
            const sent = state.ctx.http.apnsRequests.map((req) => req.url);
            expect(sent.some((url) => url.includes("la-prod-token-1"))).toBe(true);
            state.ctx.queues.apnsJobs.push(...state.lastApnsBatch);
            yield* state.ctx.drainApnsQueue();
            expect(state.ctx.http.apnsRequests).toHaveLength(sent.length);
          }),
        ),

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
      Story.expect("a failed renewal before dispatch leaves the alert retryable", ({ ctx }) =>
        ctx.run(
          Effect.gen(function* () {
            const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
            const attempts = yield* DeliveryAttempts.DeliveryAttempts;
            const claim = attempts.claimSourceJob;
            using _delay = vi
              .spyOn(attempts, "claimSourceJob")
              .mockImplementationOnce((input) =>
                claim(input).pipe(Effect.tap(() => TestClock.adjust("21 seconds"))),
              );
            yield* Effect.promise(() =>
              ctx.pg.exec(`
              create function fail_renewal() returns trigger language plpgsql as
                $$ begin raise exception 'renewal failed'; end $$;
              create trigger fail_renewal before update on relay_live_activities
                for each row when (old.remote_start_queued_at is not null and new.remote_start_queued_at is not null)
                execute function fail_renewal();
            `),
            );
            const job = ctx.queues.apnsJobs[0];
            expect(yield* Effect.flip(deliveries.processSignedJob(job))).toMatchObject({
              _tag: "LiveActivityDeliveryMarkPersistenceError",
            });
            expect(ctx.http.apnsRequests).toHaveLength(0);
            yield* Effect.promise(() =>
              ctx.pg.exec("drop trigger fail_renewal on relay_live_activities"),
            );
          }),
        ),
      ),
      Story.advance("30 seconds"),
      Story.do("redeliver the alert alongside its retry", ({ ctx }) => {
        ctx.queues.apnsJobs.push(ctx.queues.apnsJobs[0]);
      }),
      Story.Host.publishActivity(box, "new-work"),
      Story.drainApns(),
      expectAlerts("the first result alerts once even if another thread starts", ["Side question"]),

      Story.Host.publishActivity(box, "new-work", { removed: true }),
      Story.drainApns(),

      // A later registration clears the baseline and repaints the finished card silently.
      Story.advance("1 second"),
      Story.External.clearRecorded("apns"),
      Story.User.registerLiveActivity(alice, phone, "la-first-result"),
      Story.ok(),
      Story.drainApns(),
      expectAlerts("the registration replay is silent", []),

      Story.External.clearRecorded("apns"),
      Story.advance("4 seconds"),
      Story.Host.publishActivity(box, "delayed-result", {
        phase: "completed",
        updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Story.DEFAULT_START_TIME - 19 * 60_000)),
      }),
      Story.do("register while APNs is accepting the delayed completion", (state) => {
        state.ctx.http.setApnsResponder(() => {
          state.ctx.http.setApnsResponder(undefined);
          return Effect.gen(function* () {
            yield* Story.advance("1 second").run(state);
            yield* Story.User.registerLiveActivity(alice, phone, "la-first-result").run(state);
            yield* state.ctx.drainApnsQueue();
            expect(state.ctx.queues.apnsJobs).toHaveLength(1);
            yield* Story.advance("1 second").run(state);
            return new Response("{}");
          }).pipe(Effect.orDie);
        });
      }),
      Story.drainApns(),
      Story.advance("1 second"),
      Story.drainApns(),
      Story.expect("only the delayed completion reaches the card", ({ ctx }) => {
        expect(ctx.http.apnsRequests).toHaveLength(1);
        expect(ctx.http.apnsRequests[0]!.bodyText).toContain("delayed-result");
      }),

      Story.advance("3 minutes"),
      Story.Host.publishActivity(box, "working"),
      Story.drainApns(),
      Story.External.clearRecorded("apns"),
      Story.User.registerLiveActivity(alice, phone, "la-same-title"),
      Story.ok(),
      Story.Host.publishActivity(box, "another-side-chat", {
        phase: "completed",
        threadTitle: "Side question",
      }),
      Story.ok(),
      Story.drainApns(),
      expectAlerts("an older result with the same title cannot hide the new one", [
        "Side question",
      ]),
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

  it.effect("drops a first Android alert when the machine is relinked while the job reads", () => {
    const alice = Story.User.ref("user_relinked");
    const box = Story.Host.ref("env-relinked");
    const phone = Story.Device.android("android-relinked", { pushToken: "fcm-relinked" });
    return story(
      Story.User.link(alice, box, { managedTunnelsEnabled: false }),
      Story.User.registerDevice(alice, phone),
      Story.ok(),
      Story.drainFcm(),
      Story.do("forget the registration's delivery, as before a first one", ({ ctx }) =>
        Effect.promise(() => ctx.db.delete(RelaySchema.relayLiveActivities)),
      ),
      Story.External.clearRecorded("fcm"),
      Story.Host.publishActivity(box, "thread-a", { phase: "completed" }),
      Story.ok(),
      Story.do("give the link a new key after the job lists activity", ({ ctx }) =>
        Effect.sync(() => {
          const query = ctx.pg.query.bind(ctx.pg);
          ctx.pg.query = async (text, ...rest) => {
            const result = await query<never>(text, ...rest);
            if (text.includes("relay_agent_activity_rows") && text.startsWith("select")) {
              ctx.pg.query = query;
              await query("update relay_environment_links set environment_public_key = 'new key'");
            }
            return result;
          };
        }),
      ),
      Story.drainFcm({ processed: 1, acked: 1, retried: 0 }),
      Story.expect("no alert for the old key's thread", ({ ctx }) => {
        expect(ctx.http.fcmRequests).toEqual([]);
      }),
    );
  });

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
