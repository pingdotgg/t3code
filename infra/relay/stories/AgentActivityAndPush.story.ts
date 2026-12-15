// oxlint-disable effecttsgo/node-builtin-import -- Deterministic UUIDs for publish JWT jti values.
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { RELAY_ACTIVITY_PUBLISH_TYP } from "@t3tools/shared/relayJwt";
import { eq } from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ApnsDeliveries from "../src/agentActivity/ApnsDeliveries.ts";
import * as DeliveryAttempts from "../src/agentActivity/DeliveryAttempts.ts";
import {
  relayAgentActivityRows,
  relayEnvironmentLinks,
  relayLiveActivities,
  relayMobileDevices,
} from "../src/persistence/schema.ts";
import {
  make,
  makeTestDpopKey,
  makeTestHost,
  TEST_RELAY_ISSUER,
  type RelayStory,
  type TestHostIdentity,
} from "../testkit/RelayStory.ts";

const START_TIME = Date.parse("2026-07-01T12:00:00.000Z");

const encodeBody = (body: unknown) => JSON.stringify(body);
const decodeJson = (text: string): Record<string, unknown> => JSON.parse(text);

const makeActivity = (
  environmentId: EnvironmentId,
  threadId: string,
  overrides: Partial<RelayAgentActivityState> = {},
): RelayAgentActivityState => ({
  environmentId,
  threadId: ThreadId.make(threadId),
  projectTitle: "T3 Code",
  threadTitle: `Thread ${threadId}`,
  phase: "running",
  headline: "Working on tests",
  modelTitle: "Claude Opus",
  updatedAt: "2026-07-01T12:00:00.000Z",
  deepLink: `/threads/${environmentId}/${threadId}`,
  ...overrides,
});

const publishActivity = Effect.fn("story.publishActivity")(function* (input: {
  readonly story: RelayStory;
  readonly host: TestHostIdentity;
  readonly environmentCredential: string;
  readonly threadId: string;
  readonly state: RelayAgentActivityState | null;
  readonly jti?: string;
  readonly overrideBodyState?: RelayAgentActivityState | null;
}) {
  const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
  const proof = yield* input.host.signJwt(
    {
      iss: `t3-env:${input.host.environmentId}`,
      aud: TEST_RELAY_ISSUER,
      sub: input.host.environmentId,
      jti: input.jti ?? NodeCrypto.randomUUID(),
      iat: nowSeconds,
      exp: nowSeconds + 120,
      environmentId: input.host.environmentId,
      threadId: ThreadId.make(input.threadId),
      state: input.state,
    },
    { typ: RELAY_ACTIVITY_PUBLISH_TYP },
  );
  return yield* input.story.json(
    `/v1/environments/${input.host.environmentId}/threads/${input.threadId}/agent-activity`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${input.environmentCredential}`,
        "content-type": "application/json",
      },
      body: encodeBody({
        state: input.overrideBodyState !== undefined ? input.overrideBodyState : input.state,
        proof,
      }),
    },
  );
});

describe("Agent activity, mobile registration, APNs, FCM, and pruning stories", () => {
  it.effect(
    "keeps v1 devices iOS-only while v2 returns all platforms, rejects pruned Live Activity devices, and avoids spurious remote-starts",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME);
        const story = yield* make();
        const user = story.clerk.addUser("user_devices");
        const dpopKey = makeTestDpopKey();
        const token = yield* story.exchangeDpopToken(user, dpopKey);

        const regIos = yield* story.dpopJson(dpopKey, token.access_token, "/v1/mobile/devices", {
          method: "POST",
          body: encodeBody({
            deviceId: "ios-1",
            label: "Julius iPhone",
            platform: "ios",
            iosMajorVersion: 18,
            appVersion: "2.4.0",
            bundleId: "com.t3tools.t3code",
            apsEnvironment: "production",
            pushToken: "apns-push-1",
            pushToStartToken: "apns-pts-1",
            preferences: {
              liveActivitiesEnabled: true,
              notificationsEnabled: true,
              notifyOnApproval: true,
              notifyOnInput: true,
              notifyOnCompletion: true,
              notifyOnFailure: true,
            },
          }),
        });
        expect(regIos.status).toBe(200);

        const regAndroid = yield* story.dpopJson(
          dpopKey,
          token.access_token,
          "/v1/mobile/devices",
          {
            method: "POST",
            body: encodeBody({
              deviceId: "android-1",
              label: "Pixel 9",
              platform: "android",
              androidApiLevel: 35,
              appVersion: "2.4.0",
              pushToken: "fcm-token-1",
              preferences: {
                liveActivitiesEnabled: true,
                notificationsEnabled: true,
                notifyOnApproval: true,
                notifyOnInput: true,
                notifyOnCompletion: true,
                notifyOnFailure: true,
              },
            }),
          },
        );
        expect(regAndroid.status).toBe(200);

        // v1 stays iOS-only; v2 lists both platforms.
        const v1 = yield* story.json("/v1/client/devices", {
          headers: { authorization: `Bearer ${user.sessionToken}` },
        });
        expect(v1.status).toBe(200);
        expect(
          (
            v1.body as { readonly devices: ReadonlyArray<{ readonly deviceId: string }> }
          ).devices.map((d) => d.deviceId),
        ).toEqual(["ios-1"]);

        const v2 = yield* story.json("/v2/client/devices", {
          headers: { authorization: `Bearer ${user.sessionToken}` },
        });
        expect(v2.status).toBe(200);
        expect(
          (v2.body as { readonly devices: ReadonlyArray<{ readonly deviceId: string }> }).devices
            .map((d) => d.deviceId)
            .toSorted(),
        ).toEqual(["android-1", "ios-1"]);

        // Live Activity registration for a pruned/missing device fails with 404.
        const missingLa = yield* story.dpopJson(
          dpopKey,
          token.access_token,
          "/v1/mobile/live-activities",
          {
            method: "POST",
            body: encodeBody({
              deviceId: "pruned-device",
              activityPushToken: "la-token-orphan",
            }),
          },
        );
        expect(missingLa.status).toBe(404);

        // Register Live Activity for ios-1; re-registering ios-1 while active should not queue a remote-start.
        const host = makeTestHost(EnvironmentId.make("env-ios-1"));
        const linked = yield* story.linkEnvironment(user, host, { managedTunnelsEnabled: false });
        yield* publishActivity({
          story,
          host,
          environmentCredential: linked.environmentCredential,
          threadId: "thread-1",
          state: makeActivity(host.environmentId, "thread-1"),
        });
        yield* story.drainApnsQueue();
        const regLa = yield* story.dpopJson(
          dpopKey,
          token.access_token,
          "/v1/mobile/live-activities",
          {
            method: "POST",
            body: encodeBody({ deviceId: "ios-1", activityPushToken: "la-token-1" }),
          },
        );
        expect(regLa.status).toBe(200);
        yield* story.drainApnsQueue();
        story.http.apnsRequests.length = 0;

        // Re-registering device does not remote-start a duplicate Live Activity.
        yield* story.dpopJson(dpopKey, token.access_token, "/v1/mobile/devices", {
          method: "POST",
          body: encodeBody({
            deviceId: "ios-1",
            label: "Julius iPhone",
            platform: "ios",
            iosMajorVersion: 18,
            appVersion: "2.4.0",
            bundleId: "com.t3tools.t3code",
            apsEnvironment: "production",
            pushToken: "apns-push-1",
            pushToStartToken: "apns-pts-1",
            preferences: {
              liveActivitiesEnabled: true,
              notificationsEnabled: true,
              notifyOnApproval: true,
              notifyOnInput: true,
              notifyOnCompletion: true,
              notifyOnFailure: true,
            },
          }),
        });
        yield* story.drainApnsQueue();
        const startPushes = story.http.apnsRequests.filter(
          (req) => req.headers["apns-push-type"] === "liveactivity" && decodeJson(req.bodyText).aps,
        );
        expect(
          startPushes.filter(
            (req) =>
              (decodeJson(req.bodyText).aps as { readonly event?: string }).event === "start",
          ),
        ).toHaveLength(0);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "verifies publish signatures, delivers iOS APNs via queue with dynamic bundle/env, deduplicates attempts, handles 410 invalidation, and respects notification/LA preferences",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME);
        const story = yield* make();
        const user = story.clerk.addUser("user_apns");
        const dpopKey = makeTestDpopKey();
        const token = yield* story.exchangeDpopToken(user, dpopKey);
        const host = makeTestHost(EnvironmentId.make("env-apns-1"));
        const linked = yield* story.linkEnvironment(user, host, { managedTunnelsEnabled: false });

        // Device A: production bundle, LA + notifications enabled.
        yield* story.dpopJson(dpopKey, token.access_token, "/v1/mobile/devices", {
          method: "POST",
          body: encodeBody({
            deviceId: "ios-prod",
            label: "Prod iPhone",
            platform: "ios",
            iosMajorVersion: 18,
            bundleId: "com.t3tools.t3code",
            apsEnvironment: "production",
            pushToken: "push-prod-1",
            pushToStartToken: "pts-prod-1",
            preferences: {
              liveActivitiesEnabled: true,
              notificationsEnabled: true,
              notifyOnApproval: true,
              notifyOnInput: true,
              notifyOnCompletion: true,
              notifyOnFailure: true,
            },
          }),
        });
        // Device B: sandbox push-only (LA disabled, notifications enabled).
        yield* story.dpopJson(dpopKey, token.access_token, "/v1/mobile/devices", {
          method: "POST",
          body: encodeBody({
            deviceId: "ios-push-only",
            label: "Push-only iPad",
            platform: "ios",
            iosMajorVersion: 18,
            bundleId: "com.t3tools.t3code.dev",
            apsEnvironment: "sandbox",
            pushToken: "push-only-1",
            preferences: {
              liveActivitiesEnabled: false,
              notificationsEnabled: true,
              notifyOnApproval: true,
              notifyOnInput: true,
              notifyOnCompletion: true,
              notifyOnFailure: true,
            },
          }),
        });
        // Device C: notifications disabled (quiet device).
        yield* story.dpopJson(dpopKey, token.access_token, "/v1/mobile/devices", {
          method: "POST",
          body: encodeBody({
            deviceId: "ios-quiet",
            label: "Quiet iPhone",
            platform: "ios",
            iosMajorVersion: 18,
            pushToken: "push-quiet-1",
            preferences: {
              liveActivitiesEnabled: false,
              notificationsEnabled: false,
              notifyOnApproval: true,
              notifyOnInput: true,
              notifyOnCompletion: true,
              notifyOnFailure: true,
            },
          }),
        });

        // Register ios-prod's active Live Activity token before publishing so updates flow through the APNs queue.
        const regLa = yield* story.dpopJson(
          dpopKey,
          token.access_token,
          "/v1/mobile/live-activities",
          {
            method: "POST",
            body: encodeBody({ deviceId: "ios-prod", activityPushToken: "la-prod-token-1" }),
          },
        );
        expect(regLa.status).toBe(200);
        yield* story.drainApnsQueue();
        story.http.apnsRequests.length = 0;

        // 1. Rejects tampered top-level state and replayed jti and rate-limited publish.
        const runningState = makeActivity(host.environmentId, "thread-1", {
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        });
        const tampered = yield* publishActivity({
          story,
          host,
          environmentCredential: linked.environmentCredential,
          threadId: "thread-1",
          state: runningState,
          overrideBodyState: { ...runningState, headline: "Tampered headline" },
        });
        expect(tampered.status).toBe(401);

        story.rateLimits.allowAgentActivityPublish = () => false;
        const rateLimited = yield* publishActivity({
          story,
          host,
          environmentCredential: linked.environmentCredential,
          threadId: "thread-1",
          state: runningState,
        });
        expect(rateLimited.status).toBe(429);
        story.rateLimits.allowAgentActivityPublish = () => true;

        // 2. Valid publish + replay rejection.
        const fixedJti = NodeCrypto.randomUUID();
        const published = yield* publishActivity({
          story,
          host,
          environmentCredential: linked.environmentCredential,
          threadId: "thread-1",
          state: runningState,
          jti: fixedJti,
        });
        expect(published.status).toBe(200);
        const replayed = yield* publishActivity({
          story,
          host,
          environmentCredential: linked.environmentCredential,
          threadId: "thread-1",
          state: runningState,
          jti: fixedJti,
        });
        expect(replayed.status).toBe(401);

        // Save a copy of the queued signed job to test DeliveryAttempts deduplication after draining.
        const firstBatchCopy = [...story.queues.apnsJobs];
        expect(firstBatchCopy.length).toBeGreaterThan(0);

        yield* story.drainApnsQueue();
        // Device A received a production-host liveactivity update push with its custom bundleId topic.
        const prodUpdate = story.http.apnsRequests.find((req) =>
          req.url.includes("api.push.apple.com/3/device/la-prod-token-1"),
        );
        expect(prodUpdate).toBeDefined();
        expect(prodUpdate?.headers["apns-topic"]).toBe("com.t3tools.t3code.push-type.liveactivity");
        // Quiet device received zero APNs requests.
        expect(
          story.http.apnsRequests.filter((req) => req.url.includes("push-quiet-1")),
        ).toHaveLength(0);

        // Re-delivering the exact same signed queue batch is deduplicated by DeliveryAttempts (0 new APNs calls).
        const apnsCountBeforeDup = story.http.apnsRequests.length;
        yield* story.run(
          Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (deliveries) =>
            deliveries.processBatch(Stream.fromIterable(firstBatchCopy.map((body) => ({ body })))),
          ),
        );
        expect(story.http.apnsRequests.length).toBe(apnsCountBeforeDup);

        // 3. Publish completion -> LA update on ios-prod + push-only alert on ios-push-only.
        story.http.apnsRequests.length = 0;

        yield* TestClock.adjust("5 seconds");
        const doneState = makeActivity(host.environmentId, "thread-1", {
          phase: "completed",
          headline: "All green",
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        });
        const doneRes = yield* publishActivity({
          story,
          host,
          environmentCredential: linked.environmentCredential,
          threadId: "thread-1",
          state: doneState,
        });
        expect(doneRes.status).toBe(200);
        yield* story.drainApnsQueue();

        // Push-only iPad gets a sandbox alert push describing the completed thread.
        const pushOnlyAlert = story.http.apnsRequests.find((req) =>
          req.url.includes("api.sandbox.push.apple.com/3/device/push-only-1"),
        );
        expect(pushOnlyAlert).toBeDefined();
        expect(pushOnlyAlert?.headers["apns-push-type"]).toBe("alert");
        expect(
          story.http.apnsRequests.filter((req) => req.url.includes("push-quiet-1")),
        ).toHaveLength(0);

        // 4. APNs 410 Unregistered invalidates the dead Live Activity token in Postgres.
        story.http.setApnsResponder((req) => {
          if (req.url.includes("la-prod-token-1")) {
            return new Response('{"reason":"Unregistered"}', { status: 410 });
          }
          return new Response("{}", { status: 200, headers: { "apns-id": "ok-id" } });
        });
        yield* TestClock.adjust("5 seconds");
        yield* publishActivity({
          story,
          host,
          environmentCredential: linked.environmentCredential,
          threadId: "thread-2",
          state: makeActivity(host.environmentId, "thread-2", {
            phase: "waiting_for_approval",
            headline: "Need approval",
            updatedAt: DateTime.formatIso(yield* DateTime.now),
          }),
        });
        yield* story.drainApnsQueue();
        story.http.setApnsResponder(undefined);

        const laRows = yield* Effect.promise(() =>
          story.db
            .select()
            .from(relayLiveActivities)
            .where(eq(relayLiveActivities.deviceId, "ios-prod")),
        );
        expect(laRows[0]?.activityPushToken).toBeNull();

        // 5. DeliveryAttempts lease reclaim: an abandoned claim can be reclaimed once its lease expires.
        const claimInput = {
          sourceJobId: "claim-reclaim-1",
          kind: "push_notification",
          userId: user.userId,
          deviceId: "ios-prod",
          environmentId: host.environmentId,
          threadId: "thread-1",
          token: "push-prod-1",
        };
        const firstClaim = yield* story.run(
          Effect.flatMap(DeliveryAttempts.DeliveryAttempts, (attempts) =>
            attempts.claimSourceJob(claimInput),
          ),
        );
        expect(firstClaim).toBe("claimed");
        const secondClaim = yield* story.run(
          Effect.flatMap(DeliveryAttempts.DeliveryAttempts, (attempts) =>
            attempts.claimSourceJob(claimInput),
          ),
        );
        expect(secondClaim).toBe("in_flight");
        yield* TestClock.adjust("11 minutes");
        const reclaimed = yield* story.run(
          Effect.flatMap(DeliveryAttempts.DeliveryAttempts, (attempts) =>
            attempts.claimSourceJob(claimInput),
          ),
        );
        expect(reclaimed).toBe("claimed");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "routes Android activity through real FCM queue + RS256 OAuth client with user_hash, coalescing, silent replays, and rotated-token drops",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME);
        const story = yield* make();
        const user = story.clerk.addUser("user_fcm");
        const dpopKey = makeTestDpopKey();
        const token = yield* story.exchangeDpopToken(user, dpopKey);
        const host = makeTestHost(EnvironmentId.make("env-fcm-1"));
        const linked = yield* story.linkEnvironment(user, host, { managedTunnelsEnabled: false });

        // Publish a running thread first, then register an Android 2.4.0 device to verify silent registration replay.
        yield* publishActivity({
          story,
          host,
          environmentCredential: linked.environmentCredential,
          threadId: "thread-a",
          state: makeActivity(host.environmentId, "thread-a", {
            updatedAt: DateTime.formatIso(yield* DateTime.now),
          }),
        });

        // Register modern Android (2.4.0 -> user_hash), legacy Android (2.3.0 -> user_id), and muted Android (both off).
        yield* story.dpopJson(dpopKey, token.access_token, "/v1/mobile/devices", {
          method: "POST",
          body: encodeBody({
            deviceId: "android-modern",
            label: "Modern Pixel",
            platform: "android",
            androidApiLevel: 35,
            appVersion: "2.4.0",
            pushToken: "fcm-modern-v1",
            preferences: {
              liveActivitiesEnabled: true,
              notificationsEnabled: true,
              notifyOnApproval: true,
              notifyOnInput: true,
              notifyOnCompletion: true,
              notifyOnFailure: true,
            },
          }),
        });
        yield* story.dpopJson(dpopKey, token.access_token, "/v1/mobile/devices", {
          method: "POST",
          body: encodeBody({
            deviceId: "android-legacy",
            label: "Legacy Pixel",
            platform: "android",
            androidApiLevel: 34,
            appVersion: "2.3.0",
            pushToken: "fcm-legacy-v1",
            preferences: {
              liveActivitiesEnabled: true,
              notificationsEnabled: true,
              notifyOnApproval: true,
              notifyOnInput: true,
              notifyOnCompletion: true,
              notifyOnFailure: true,
            },
          }),
        });
        yield* story.dpopJson(dpopKey, token.access_token, "/v1/mobile/devices", {
          method: "POST",
          body: encodeBody({
            deviceId: "android-off",
            label: "Muted Pixel",
            platform: "android",
            androidApiLevel: 35,
            appVersion: "2.4.0",
            pushToken: "fcm-off-v1",
            preferences: {
              liveActivitiesEnabled: false,
              notificationsEnabled: false,
              notifyOnApproval: true,
              notifyOnInput: true,
              notifyOnCompletion: true,
              notifyOnFailure: true,
            },
          }),
        });

        const replayDrain = yield* story.drainFcmQueue();
        expect(replayDrain.acked).toBe(replayDrain.processed);
        expect(replayDrain.retried).toBe(0);

        const fcmPayloads = () =>
          story.http.fcmRequests.map((req) => {
            const parsed = decodeJson(req.bodyText) as {
              readonly message: {
                readonly token: string;
                readonly data: Record<string, string>;
              };
            };
            return parsed.message;
          });

        const replayMessages = fcmPayloads();
        const modernReplay = replayMessages.find((m) => m.token === "fcm-modern-v1");
        const legacyReplay = replayMessages.find((m) => m.token === "fcm-legacy-v1");
        expect(modernReplay).toBeDefined();
        expect(modernReplay?.data.alert_id).toBeUndefined();
        expect(modernReplay?.data.user_hash).toBeDefined();
        expect(modernReplay?.data.user_id).toBeUndefined();
        expect(legacyReplay?.data.user_id).toBe(user.userId);
        // Registration replay for a muted device sends only a silent clear/dismissal (no alert, no activity rows).
        const offReplay = replayMessages.find((m) => m.token === "fcm-off-v1");
        expect(offReplay?.data.alert_id).toBeUndefined();
        expect(offReplay?.data.active).toBe("false");

        // Burst two updates for the same thread before draining: queue batch coalesces to the newest state & alerts on completion!
        // Muted android-off receives zero messages on publish.
        story.http.fcmRequests.length = 0;
        yield* TestClock.adjust("5 seconds");
        yield* publishActivity({
          story,
          host,
          environmentCredential: linked.environmentCredential,
          threadId: "thread-a",
          state: makeActivity(host.environmentId, "thread-a", {
            phase: "running",
            headline: "Step 2",
            updatedAt: DateTime.formatIso(yield* DateTime.now),
          }),
        });
        yield* TestClock.adjust("2 seconds");
        yield* publishActivity({
          story,
          host,
          environmentCredential: linked.environmentCredential,
          threadId: "thread-a",
          state: makeActivity(host.environmentId, "thread-a", {
            phase: "completed",
            headline: "Finished",
            updatedAt: DateTime.formatIso(yield* DateTime.now),
          }),
        });
        yield* story.drainFcmQueue();
        const modernBurst = fcmPayloads().filter((m) => m.token === "fcm-modern-v1");
        expect(modernBurst).toHaveLength(1);
        expect(modernBurst[0]?.data.alert_title).toBeDefined();
        expect(fcmPayloads().filter((m) => m.token === "fcm-off-v1")).toHaveLength(0);

        // Rotate modern device's push token before draining a queued update: stale job is dropped (0 sends to old token).
        story.http.fcmRequests.length = 0;
        yield* TestClock.adjust("5 seconds");
        yield* publishActivity({
          story,
          host,
          environmentCredential: linked.environmentCredential,
          threadId: "thread-b",
          state: makeActivity(host.environmentId, "thread-b", {
            phase: "waiting_for_approval",
            headline: "Approve me",
            updatedAt: DateTime.formatIso(yield* DateTime.now),
          }),
        });
        // Rotate token in DB before queue drains.
        yield* Effect.promise(() =>
          story.db
            .update(relayMobileDevices)
            .set({ pushToken: "fcm-modern-v2" })
            .where(eq(relayMobileDevices.deviceId, "android-modern")),
        );
        yield* story.drainFcmQueue();
        expect(fcmPayloads().filter((m) => m.token === "fcm-modern-v1")).toHaveLength(0);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "prunes expired activity rows, abandoned Live Activities, 30-day tokenless devices, and 30-day revoked links on cron",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME);
        const story = yield* make();
        const daysAgo = (days: number) =>
          DateTime.formatIso(DateTime.makeUnsafe(START_TIME - days * 86_400_000));
        const minutesAgo = (minutes: number) =>
          DateTime.formatIso(DateTime.makeUnsafe(START_TIME - minutes * 60_000));

        // 1. Seed activity rows: old completed (>30m), expired running (>2h), and fresh running.
        const envPrune = EnvironmentId.make("env-prune");
        yield* Effect.promise(() =>
          story.db.insert(relayAgentActivityRows).values([
            {
              environmentId: envPrune,
              environmentPublicKey: "pk-prune",
              threadId: "done-old",
              stateJson: makeActivity(envPrune, "done-old", {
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
              stateJson: makeActivity(envPrune, "active-expired", {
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
              stateJson: makeActivity(envPrune, "active-fresh", {
                phase: "running",
                headline: "Live",
                updatedAt: minutesAgo(2),
              }),
              updatedAt: minutesAgo(2),
              createdAt: minutesAgo(2),
            },
          ]),
        );

        // 2. Seed tokenless device >30 days old (with a Live Activity) vs recent tokenless device & healthy device.
        const allEnabledPrefs = {
          liveActivitiesEnabled: true,
          notificationsEnabled: true,
          notifyOnApproval: true,
          notifyOnInput: true,
          notifyOnCompletion: true,
          notifyOnFailure: true,
        };
        yield* Effect.promise(() =>
          story.db.insert(relayMobileDevices).values([
            {
              userId: "user_prune",
              deviceId: "dev-dead-31d",
              label: "Old Dead",
              platform: "ios",
              iosMajorVersion: 18,
              pushToken: null,
              pushToStartToken: null,
              preferencesJson: allEnabledPrefs,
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
              preferencesJson: allEnabledPrefs,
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
              preferencesJson: allEnabledPrefs,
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
              preferencesJson: allEnabledPrefs,
              createdAt: daysAgo(60),
              updatedAt: daysAgo(45),
            },
          ]),
        );
        yield* Effect.promise(() =>
          story.db.insert(relayLiveActivities).values([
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

        // 3. Seed revoked link >30d vs recent revoked link.
        yield* Effect.promise(() =>
          story.db.insert(relayEnvironmentLinks).values([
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

        yield* story.runCron();

        const remainingActivity = yield* Effect.promise(() =>
          story.db.select().from(relayAgentActivityRows),
        );
        expect(remainingActivity.map((r) => r.threadId)).toEqual(["active-fresh"]);

        const remainingDevices = yield* Effect.promise(() =>
          story.db.select().from(relayMobileDevices),
        );
        expect(remainingDevices.map((d) => d.deviceId).toSorted()).toEqual([
          "dev-armed-31d",
          "dev-healthy",
          "dev-recent-29d",
        ]);

        const healthyLa = yield* Effect.promise(() =>
          story.db
            .select()
            .from(relayLiveActivities)
            .where(eq(relayLiveActivities.deviceId, "dev-healthy")),
        );
        expect(healthyLa[0]?.lastAggregateJson).toBeNull();

        const remainingLinks = yield* Effect.promise(() =>
          story.db.select().from(relayEnvironmentLinks),
        );
        expect(remainingLinks.map((l) => l.environmentId)).toEqual(["env-revoked-recent"]);
      }).pipe(Effect.scoped),
  );
});
