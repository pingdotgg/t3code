import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { eq } from "drizzle-orm";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClientError from "effect/http/HttpClientError";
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

        // DeliveryAttempts claim lease prevents duplicate claims while live and reclaims after 30s expiry.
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
            expect(first).toEqual({
              sourceJobId: "claim-reclaim-1",
              claimedAt: expect.any(String),
            });
            expect(second).toBe("in_flight");
          }),
        ),
        Story.advance("29 seconds"),
        Story.expect("claim lease still blocks at 29 seconds", ({ ctx }) =>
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
              Effect.map((stillInFlight) => {
                expect(stillInFlight).toBe("in_flight");
              }),
            ),
        ),
        Story.advance("1 second"),
        Story.expect("expired claim lease is reclaimed at 30 seconds", ({ ctx }) =>
          Effect.gen(function* () {
            const reclaimed = yield* ctx.run(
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
            );
            expect(reclaimed).toEqual({
              sourceJobId: "claim-reclaim-1",
              claimedAt: expect.any(String),
            });
            if (typeof reclaimed === "string") {
              throw new Error("Expected reclaimed claim object");
            }
            // Releasing with a stale timestamp leaves the active claim intact.
            yield* ctx.run(
              Effect.flatMap(DeliveryAttempts.DeliveryAttempts, (a) =>
                a.releaseSourceJob({
                  sourceJobId: "claim-reclaim-1",
                  claimedAt: "1970-01-01T00:00:00.000Z",
                }),
              ),
            );
            const stillOwned = yield* ctx.run(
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
            );
            expect(stillOwned).toBe("in_flight");
          }),
        ),
      );
    },
  );

  it.effect(
    "retries transient APNs failures without blocking sibling jobs and skips superseded Live Activity snapshots",
    () => {
      const alice = Story.User.ref("user_apns_retry");
      const box = Story.Host.ref("env-apns-retry-1");
      const iphone = Story.Device.ios("ios-retry", {
        label: "Retry iPhone",
        bundleId: "com.t3tools.t3code",
        apsEnvironment: "production",
        pushToken: "push-retry-1",
        pushToStartToken: "pts-retry-1",
      });
      const pushOnly = Story.Device.ios("ios-retry-push", {
        label: "Retry Push-only iPad",
        bundleId: "com.t3tools.t3code",
        apsEnvironment: "production",
        pushToken: "push-retry-2",
        preferences: { liveActivitiesEnabled: false },
      });

      const runBatchWithAck = Effect.fnUntraced(function* (
        ctx: Parameters<Parameters<typeof Story.expect>[1]>[0]["ctx"],
        bodies: ReadonlyArray<unknown>,
      ) {
        const acked: Array<number> = [];
        const exit = yield* ctx.run(
          Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (deliveries) =>
            Effect.exit(
              deliveries.processBatch(
                Stream.fromIterable(
                  bodies.map((body, idx) => ({
                    body,
                    ack: () => {
                      acked.push(idx);
                    },
                  })),
                ),
              ),
            ),
          ),
        );
        return { exit, acked };
      });

      return story(
        Story.User.link(alice, box, { managedTunnelsEnabled: false }),
        Story.User.registerDevice(alice, iphone),
        Story.ok(),
        Story.User.registerDevice(alice, pushOnly),
        Story.ok(),
        Story.User.registerLiveActivity(alice, iphone, "la-retry-1"),
        Story.ok(),
        Story.drainApns(),
        Story.External.clearRecorded("apns"),

        // Push notification transport failure releases its claim and succeeds on redelivery.
        Story.Host.publishActivity(box, "thread-transport", {
          phase: "waiting_for_approval",
          headline: "Approve transport test",
        }),
        Story.ok(),
        Story.expect(
          "push transport error fails, releases claim, then succeeds on retry",
          ({ ctx }) =>
            Effect.gen(function* () {
              const jobs = ctx.queues.apnsJobs.splice(0, ctx.queues.apnsJobs.length);
              const pushJob = jobs.find(
                (job) =>
                  (job as { readonly payload?: { readonly kind?: string } }).payload?.kind ===
                  "push_notification",
              );
              expect(pushJob).toBeDefined();

              let calls = 0;
              ctx.http.setApnsResponder((_recorded, rawRequest) => {
                calls += 1;
                if (calls === 1) {
                  return Effect.fail(
                    new HttpClientError.HttpClientError({
                      reason: new HttpClientError.TransportError({
                        request: rawRequest,
                        cause: new Error("connection reset"),
                      }),
                    }),
                  );
                }
                return new Response("{}", { status: 200, headers: { "apns-id": "ok-transport" } });
              });

              const first = yield* ctx.run(
                Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (d) =>
                  Effect.exit(d.processSignedJob(pushJob)),
                ),
              );
              expect(Exit.isFailure(first)).toBe(true);
              if (Exit.isFailure(first)) {
                const failReason = first.cause.reasons.find((r) => r._tag === "Fail");
                expect(failReason?.error._tag).toBe("ApnsDeliveryTransportError");
              }

              const second = yield* ctx.run(
                Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (d) => d.processSignedJob(pushJob)),
              );
              expect(second.ok).toBe(true);
              expect(second.apnsStatus).toBe(200);
              expect(calls).toBe(2);

              const third = yield* ctx.run(
                Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (d) => d.processSignedJob(pushJob)),
              );
              expect(third.apnsReason).toBe("Duplicate APNs delivery job skipped.");
              expect(calls).toBe(2);
              ctx.http.setApnsResponder(undefined);
            }),
        ),

        // Sibling jobs for one device keep sending after a 503 and only successful jobs are acked.
        Story.External.clearRecorded("apns"),
        Story.advance("5 seconds"),
        Story.Host.publishActivity(box, "thread-batch-1", {
          phase: "completed",
          headline: "Batch 1 done",
        }),
        Story.ok(),
        Story.Host.publishActivity(box, "thread-batch-2", {
          phase: "completed",
          headline: "Batch 2 done",
        }),
        Story.ok(),
        Story.expect(
          "batch keeps sending sibling push jobs after a 503 and acks only successes",
          ({ ctx }) =>
            Effect.gen(function* () {
              const jobs = ctx.queues.apnsJobs.splice(0, ctx.queues.apnsJobs.length);
              const pushJobs = jobs.filter(
                (job) =>
                  (
                    job as {
                      readonly payload?: {
                        readonly kind?: string;
                        readonly target?: { readonly deviceId?: string };
                      };
                    }
                  ).payload?.kind === "push_notification" &&
                  (
                    job as {
                      readonly payload?: { readonly target?: { readonly deviceId?: string } };
                    }
                  ).payload?.target?.deviceId === "ios-retry-push",
              );
              expect(pushJobs).toHaveLength(2);

              let calls = 0;
              ctx.http.setApnsResponder(() => {
                calls += 1;
                return calls === 1
                  ? new Response('{"reason":"ServiceUnavailable"}', { status: 503 })
                  : new Response("{}", {
                      status: 200,
                      headers: { "apns-id": `ok-batch-${calls}` },
                    });
              });

              const first = yield* runBatchWithAck(ctx, pushJobs);
              expect(Exit.isFailure(first.exit)).toBe(true);
              expect(first.acked).toEqual([1]);

              const retry = yield* runBatchWithAck(ctx, [pushJobs[0]!]);
              expect(Exit.isSuccess(retry.exit)).toBe(true);
              expect(retry.acked).toEqual([0]);
              expect(calls).toBe(3);
              ctx.http.setApnsResponder(undefined);
            }),
        ),

        // A retried Live Activity snapshot is skipped once a later-queued one from the same ms succeeded.
        Story.External.clearRecorded("apns"),
        Story.advance("30 seconds"),
        Story.Host.publishActivity(box, "thread-la-a", {
          phase: "running",
          headline: "Working A",
        }),
        Story.ok(),
        Story.do("capture jobA and fail its first delivery with 429", (state) =>
          Effect.gen(function* () {
            const jobs = state.ctx.queues.apnsJobs.splice(0, state.ctx.queues.apnsJobs.length);
            const laJobs = jobs.filter(
              (job) =>
                (job as { readonly payload?: { readonly kind?: string } }).payload?.kind ===
                "live_activity_update",
            );
            expect(laJobs).toHaveLength(1);
            state.lastApnsBatch = laJobs;

            state.ctx.http.setApnsResponder(
              () => new Response('{"reason":"TooManyRequests"}', { status: 429 }),
            );
            const first = yield* runBatchWithAck(state.ctx, laJobs);
            expect(Exit.isFailure(first.exit)).toBe(true);
            expect(first.acked).toEqual([]);
            state.ctx.http.setApnsResponder(undefined);
          }),
        ),
        // Same millisecond as thread-la-a: proves supersession does not rely on createdAt ordering.
        Story.Host.publishActivity(box, "thread-la-b", {
          phase: "waiting_for_approval",
          headline: "Approve B",
        }),
        Story.ok(),
        Story.expect(
          "retried Live Activity snapshot is skipped after a later-queued one reached the card",
          (state) =>
            Effect.gen(function* () {
              const jobA = state.lastApnsBatch[0];
              expect(jobA).toBeDefined();
              const jobs = state.ctx.queues.apnsJobs.splice(0, state.ctx.queues.apnsJobs.length);
              const jobAB = jobs.find(
                (job) =>
                  (job as { readonly payload?: { readonly kind?: string } }).payload?.kind ===
                  "live_activity_update",
              );
              expect(jobAB).toBeDefined();

              const delivered = yield* runBatchWithAck(state.ctx, [jobAB]);
              expect(Exit.isSuccess(delivered.exit)).toBe(true);
              expect(delivered.acked).toEqual([0]);

              const apnsCallsBeforeRetry = state.ctx.http.apnsRequests.length;
              const retry = yield* runBatchWithAck(state.ctx, [jobA]);
              expect(Exit.isSuccess(retry.exit)).toBe(true);
              expect(retry.acked).toEqual([0]);
              expect(state.ctx.http.apnsRequests.length).toBe(apnsCallsBeforeRetry);

              const laRows = yield* Effect.promise(() =>
                state.ctx.db
                  .select()
                  .from(RelaySchema.relayLiveActivities)
                  .where(eq(RelaySchema.relayLiveActivities.deviceId, "ios-retry")),
              );
              const saved = laRows[0]?.lastAggregateJson as {
                readonly activeCount?: number;
                readonly activities?: ReadonlyArray<{ readonly threadId: string }>;
              } | null;
              expect(saved?.activeCount).toBe(3);
              expect(saved?.activities?.map((row) => row.threadId)).toEqual(
                expect.arrayContaining(["thread-la-a", "thread-la-b", "thread-transport"]),
              );
            }),
        ),

        // An unrelated terminal row expiring past its 15m display lifetime must not drop a queued active update/alert.
        Story.advance("16 minutes"),
        Story.Host.publishActivity(box, "thread-expiring-done", {
          phase: "completed",
          headline: "Finished earlier",
        }),
        Story.ok(),
        Story.drainApns(),
        Story.External.clearRecorded("apns"),
        Story.advance("14 minutes"),
        Story.advance("59 seconds"),
        Story.Host.publishActivity(box, "thread-active-after-expiry", {
          phase: "waiting_for_approval",
          headline: "Approve after expiry",
        }),
        Story.ok(),
        Story.advance("2 seconds"),
        Story.drainApns(),
        Story.expect(
          "queued active Live Activity update and alert still deliver after unrelated terminal row expires",
          ({ ctx }) => {
            const laRequest = ctx.http.apnsRequests.find((req) =>
              req.url.includes("/3/device/la-retry-1"),
            );
            expect(laRequest).toBeDefined();
            const body = decodeJson(laRequest!.bodyText) as {
              readonly aps?: {
                readonly alert?: { readonly title?: string; readonly body?: string };
                readonly "content-state"?: { readonly props?: string };
              };
            };
            expect(body.aps?.alert).toBeDefined();
            const contentProps = decodeJson(body.aps?.["content-state"]?.props ?? "{}") as {
              readonly activities?: ReadonlyArray<{ readonly threadId: string }>;
            };
            expect(contentProps.activities?.map((r) => r.threadId)).toContain(
              "thread-active-after-expiry",
            );
          },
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
