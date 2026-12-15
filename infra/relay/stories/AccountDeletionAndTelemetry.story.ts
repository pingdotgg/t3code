import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { eq } from "drizzle-orm";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as MobileTelemetry from "../src/mobileTelemetry/MobileTelemetry.ts";
import {
  relayAccountDeletions,
  relayAgentActivityRows,
  relayDeliveryAttempts,
  relayEnvironmentCredentials,
  relayEnvironmentLinks,
  relayLiveActivities,
  relayManagedEndpointAllocations,
  relayManagedTunnelLimits,
  relayMobileDevices,
} from "../src/persistence/schema.ts";
import { make, makeTestDpopKey, makeTestHost } from "../testkit/RelayStory.ts";

const START_TIME = Date.parse("2026-11-24T12:00:00.000Z");

const encodeBody = (body: unknown) => JSON.stringify(body);
const decodeJson = (text: string): unknown => JSON.parse(text);

const PROJECT_ID = "d763fcb8-d37c-41ea-a773-b54a0ab4a454";
const UPDATE_ID = "0198e8a4-1111-7000-8000-000000000001";
const BUILD_ID = "0198e8a4-2222-7000-8000-000000000002";
const SOURCE_MAP = JSON.stringify({ version: 3, sources: ["src/App.tsx"], mappings: "AAAA,UAAE" });
const STACK = "Error: x\n    at render (address at index.android.bundle:1:12)";

const otelStr = (key: string, value: string) => ({ key, value: { stringValue: value } });

const exceptionResource = (resource: ReadonlyArray<ReturnType<typeof otelStr>>) => ({
  resource: { attributes: resource },
  scopeLogs: [
    {
      logRecords: [
        {
          attributes: [
            otelStr("expo.error.source", "global"),
            otelStr("exception.stacktrace", STACK),
          ],
        },
      ],
    },
  ],
});

describe("Account deletion and mobile telemetry stories", () => {
  it.effect(
    "verifies Clerk webhooks, tears down all user state + tunnels + T3 Chat on cron, retries until tokens expire, and handles email notice retry/give-up",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME);
        const story = yield* make();
        const doomed = story.clerk.addUser("user_doomed", { email: "doomed@example.test" });
        const survivor = story.clerk.addUser("user_survivor", { email: "survivor@example.test" });

        // Set up real state for both users: linked managed environments, devices, Live Activities, limits, activity rows, T3 Chat link.
        story.http.t3ChatLinks.set(doomed.userId, { email: "doomed@t3.chat", plan: "pro" });
        const doomedHost = makeTestHost(EnvironmentId.make("env-doomed"));
        const survivorHost = makeTestHost(EnvironmentId.make("env-survivor"));
        const doomedLink = yield* story.linkEnvironment(doomed, doomedHost);
        yield* story.linkEnvironment(survivor, survivorHost);
        const doomedTunnelId = doomedLink.endpointRuntime!.tunnelId!;
        // Keep a live connector attached so deletion proves forceDisconnect works!
        story.cloudflare.tunnels.get(doomedTunnelId)!.connections = 1;

        const dpopKey = makeTestDpopKey();
        const doomedToken = yield* story.exchangeDpopToken(doomed, dpopKey);
        yield* story.dpopJson(dpopKey, doomedToken.access_token, "/v1/mobile/devices", {
          method: "POST",
          body: encodeBody({
            deviceId: "doomed-ios",
            label: "Doomed iPhone",
            platform: "ios",
            iosMajorVersion: 18,
            pushToken: "doomed-apns",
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
        yield* story.dpopJson(dpopKey, doomedToken.access_token, "/v1/mobile/live-activities", {
          method: "POST",
          body: encodeBody({ deviceId: "doomed-ios", activityPushToken: "doomed-la" }),
        });

        const nowIso = DateTime.formatIso(yield* DateTime.now);
        yield* Effect.promise(() =>
          story.db.insert(relayManagedTunnelLimits).values({
            userId: doomed.userId,
            maxTunnels: 5,
            createdAt: nowIso,
            updatedAt: nowIso,
          }),
        );
        yield* Effect.promise(() =>
          story.db.insert(relayAgentActivityRows).values({
            environmentId: doomedHost.environmentId,
            environmentPublicKey: doomedHost.publicKeyPem.trim(),
            threadId: ThreadId.make("thread-doomed"),
            stateJson: {
              environmentId: doomedHost.environmentId,
              threadId: ThreadId.make("thread-doomed"),
              projectTitle: "P",
              threadTitle: "T",
              phase: "running",
              headline: "Working",
              modelTitle: "M",
              updatedAt: nowIso,
              deepLink: "/t",
            },
            updatedAt: nowIso,
            createdAt: nowIso,
          }),
        );
        yield* Effect.promise(() =>
          story.db.insert(relayDeliveryAttempts).values({
            id: "att-doomed",
            createdAt: nowIso,
            userId: doomed.userId,
            environmentId: doomedHost.environmentId,
            threadId: "thread-doomed",
            deviceId: "doomed-ios",
            kind: "push_notification",
            sourceJobId: "job-doomed",
          }),
        );

        // 1. Bad Svix signature returns 401; non-deletion event returns 204.
        const badSig = yield* story.fetch("/v1/webhooks/clerk", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "svix-id": "msg_bad",
            "svix-timestamp": String(Math.floor(START_TIME / 1_000)),
            "svix-signature": "v1,invalid",
          },
          body: encodeBody({ type: "user.deleted", data: { id: doomed.userId } }),
        });
        expect(badSig.status).toBe(401);

        const ignoredEvent = yield* story.signClerkWebhook({
          type: "user.updated",
          data: { id: doomed.userId },
        });
        const ignoredRes = yield* story.fetch("/v1/webhooks/clerk", {
          method: "POST",
          headers: ignoredEvent.headers,
          body: ignoredEvent.body,
        });
        expect(ignoredRes.status).toBe(204);

        // 2. Valid user.deleted webhook records the deletion with primary email.
        const deletedEvent = yield* story.signClerkWebhook({
          type: "user.deleted",
          data: {
            id: doomed.userId,
            deleted: true,
            user: {
              primary_email_address_id: "email_1",
              email_addresses: [{ id: "email_1", email_address: "doomed@example.test" }],
            },
          },
        });
        const webhookRes = yield* story.fetch("/v1/webhooks/clerk", {
          method: "POST",
          headers: deletedEvent.headers,
          body: deletedEvent.body,
        });
        expect(webhookRes.status).toBe(200);

        // 3. Immediate cron pass cleans up all user rows, tunnels, inbox, and T3 Chat,
        //    but keeps completedAt null until relay DPoP tokens can no longer be valid.
        yield* story.runCron();
        expect(story.cloudflare.tunnels.get(doomedTunnelId)?.deletedAt).not.toBeNull();
        expect(story.hookInbox.clearedEndpoints.length).toBeGreaterThanOrEqual(1);
        expect(story.http.t3ChatUnlinks).toContain(doomed.userId);
        expect(
          yield* Effect.promise(() =>
            story.db
              .select()
              .from(relayEnvironmentLinks)
              .where(eq(relayEnvironmentLinks.userId, doomed.userId)),
          ),
        ).toEqual([]);
        expect(
          yield* Effect.promise(() =>
            story.db
              .select()
              .from(relayEnvironmentCredentials)
              .where(eq(relayEnvironmentCredentials.environmentId, doomedHost.environmentId)),
          ),
        ).toEqual([]);
        expect(
          yield* Effect.promise(() =>
            story.db
              .select()
              .from(relayAgentActivityRows)
              .where(eq(relayAgentActivityRows.environmentId, doomedHost.environmentId)),
          ),
        ).toEqual([]);
        expect(
          yield* Effect.promise(() =>
            story.db
              .select()
              .from(relayMobileDevices)
              .where(eq(relayMobileDevices.userId, doomed.userId)),
          ),
        ).toEqual([]);
        expect(
          yield* Effect.promise(() =>
            story.db
              .select()
              .from(relayLiveActivities)
              .where(eq(relayLiveActivities.userId, doomed.userId)),
          ),
        ).toEqual([]);
        expect(
          yield* Effect.promise(() =>
            story.db
              .select()
              .from(relayDeliveryAttempts)
              .where(eq(relayDeliveryAttempts.userId, doomed.userId)),
          ),
        ).toEqual([]);
        expect(
          yield* Effect.promise(() =>
            story.db
              .select()
              .from(relayManagedTunnelLimits)
              .where(eq(relayManagedTunnelLimits.userId, doomed.userId)),
          ),
        ).toEqual([]);
        expect(
          yield* Effect.promise(() =>
            story.db
              .select()
              .from(relayManagedEndpointAllocations)
              .where(eq(relayManagedEndpointAllocations.userId, doomed.userId)),
          ),
        ).toEqual([]);

        // Survivor's link and tunnel are untouched.
        expect(
          yield* Effect.promise(() =>
            story.db
              .select()
              .from(relayEnvironmentLinks)
              .where(eq(relayEnvironmentLinks.userId, survivor.userId)),
          ),
        ).toHaveLength(1);

        // Deletion row is not yet marked completed before relay tokens expire.
        const midRow = yield* Effect.promise(() =>
          story.db
            .select()
            .from(relayAccountDeletions)
            .where(eq(relayAccountDeletions.userId, doomed.userId)),
        );
        expect(midRow[0]?.completedAt).toBeNull();
        expect(story.emails.sent).toEqual([]);

        // 4. After tokens expire (+65 minutes), fail the first notice send so retry is verified,
        //    then succeed on the next sweep and verify the email is sent once and never duplicated.
        yield* TestClock.adjust("65 minutes");
        story.emails.failNext(new Error("smtp transient"));
        yield* story.runCron();
        const afterEmailFail = yield* Effect.promise(() =>
          story.db
            .select()
            .from(relayAccountDeletions)
            .where(eq(relayAccountDeletions.userId, doomed.userId)),
        );
        expect(afterEmailFail[0]?.completedAt).not.toBeNull();
        expect(afterEmailFail[0]?.notifyFailedAt).not.toBeNull();
        expect(story.emails.sent).toEqual([]);

        yield* TestClock.adjust("5 minutes");
        yield* story.runCron();
        expect(story.emails.sent).toHaveLength(1);
        expect(story.emails.sent[0]?.to).toBe("doomed@example.test");

        // Next cron run does not resend.
        yield* TestClock.adjust("5 minutes");
        yield* story.runCron();
        expect(story.emails.sent).toHaveLength(1);

        // 5. A notice still failing after 24 hours is abandoned (notifyEmail cleared).
        const staleCompletedAt = DateTime.formatIso(
          DateTime.makeUnsafe(START_TIME - 25 * 60 * 60 * 1_000),
        );
        yield* Effect.promise(() =>
          story.db.insert(relayAccountDeletions).values({
            userId: "user_old_notice",
            requestedAt: staleCompletedAt,
            completedAt: staleCompletedAt,
            notifyEmail: "never@example.test",
            attempts: 1,
          }),
        );
        yield* story.runCron();
        const oldRow = yield* Effect.promise(() =>
          story.db
            .select()
            .from(relayAccountDeletions)
            .where(eq(relayAccountDeletions.userId, "user_old_notice")),
        );
        expect(oldRow[0]?.notifyEmail).toBeNull();
        expect(story.emails.sent.find((m) => m.to === "never@example.test")).toBeUndefined();
      }).pipe(Effect.scoped),
  );

  it.effect(
    "forwards mobile telemetry to Axiom, symbolicates stacktraces from OTA or build source maps, and enforces body/rate limits",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME);
        const story = yield* make();
        story.sourceMaps.set(`android/ota/${UPDATE_ID}.map`, SOURCE_MAP);
        story.sourceMaps.set(`ios/build/${BUILD_ID}.map`, SOURCE_MAP);

        // 1. Forwards metrics, traces, and logs to their respective Axiom datasets with the relay's token.
        const emptyBody = encodeBody({ resourceMetrics: [] });
        for (const signal of ["metrics", "traces", "logs"] as const) {
          const res = yield* story.fetch(`/v1/mobile/observe/${PROJECT_ID}/v1/${signal}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "cf-connecting-ip": "203.0.113.7",
            },
            body: emptyBody,
          });
          expect(res.status).toBe(200);
        }
        expect(
          story.http.axiomRequests.map((req) => ({
            url: req.url,
            authorization: req.headers.authorization,
            dataset: req.headers["x-axiom-dataset"],
          })),
        ).toEqual([
          {
            url: "https://axiom.example.test/v1/metrics",
            authorization: "Bearer axiom-story-token",
            dataset: "mobile-metrics",
          },
          {
            url: "https://axiom.example.test/v1/traces",
            authorization: "Bearer axiom-story-token",
            dataset: "mobile-traces",
          },
          {
            url: "https://axiom.example.test/v1/logs",
            authorization: "Bearer axiom-story-token",
            dataset: "mobile-logs",
          },
        ]);

        // 2. Symbolicates JS exceptions with the OTA update's source map first, falling back to the build's.
        story.http.axiomRequests.length = 0;
        const logsBody = encodeBody({
          resourceLogs: [
            exceptionResource([
              otelStr("os.type", "linux"),
              otelStr("expo.app.update_id", UPDATE_ID),
              otelStr("expo.eas_build.id", BUILD_ID),
            ]),
            exceptionResource([
              otelStr("os.type", "darwin"),
              otelStr("expo.eas_build.id", BUILD_ID),
            ]),
          ],
        });
        const symRes = yield* story.fetch(`/v1/mobile/observe/${PROJECT_ID}/v1/logs`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "203.0.113.7",
          },
          body: logsBody,
        });
        expect(symRes.status).toBe(200);
        const forwarded = decodeJson(story.http.axiomRequests[0]!.bodyText) as {
          readonly resourceLogs: ReadonlyArray<{
            readonly scopeLogs: ReadonlyArray<{
              readonly logRecords: ReadonlyArray<{
                readonly attributes: ReadonlyArray<{
                  readonly key: string;
                  readonly value: { readonly stringValue: string };
                }>;
              }>;
            }>;
          }>;
        };
        const attrs = forwarded.resourceLogs.map((rl) =>
          Object.fromEntries(
            rl.scopeLogs[0]!.logRecords[0]!.attributes.map(({ key, value }) => [
              key,
              value.stringValue,
            ]),
          ),
        );
        expect(attrs).toEqual([
          {
            "expo.error.source": "global",
            "exception.stacktrace": "Error: x\n    at render (src/App.tsx:1:3)",
            "relay.symbolication.source_map": `android/ota/${UPDATE_ID}.map`,
            "relay.symbolication.status": "symbolicated",
            "relay.symbolication.raw_stacktrace": STACK,
          },
          {
            "expo.error.source": "global",
            "exception.stacktrace": "Error: x\n    at render (src/App.tsx:1:3)",
            "relay.symbolication.source_map": `ios/build/${BUILD_ID}.map`,
            "relay.symbolication.status": "symbolicated",
            "relay.symbolication.raw_stacktrace": STACK,
          },
        ]);

        // 3. Oversized body returns 413 without forwarding; rate-limited request returns 429.
        story.http.axiomRequests.length = 0;
        const tooLarge = "x".repeat(MobileTelemetry.MOBILE_TELEMETRY_MAX_BODY_BYTES + 1);
        const bigRes = yield* story.fetch(`/v1/mobile/observe/${PROJECT_ID}/v1/logs`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "203.0.113.7",
          },
          body: tooLarge,
        });
        expect(bigRes.status).toBe(413);
        expect(story.http.axiomRequests).toEqual([]);

        story.rateLimits.allowMobileTelemetry = () => false;
        const limitedRes = yield* story.fetch(`/v1/mobile/observe/${PROJECT_ID}/v1/logs`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "203.0.113.7",
          },
          body: emptyBody,
        });
        expect(limitedRes.status).toBe(429);
        expect(story.http.axiomRequests).toEqual([]);
      }).pipe(Effect.scoped),
  );
});
