import { describe, expect, it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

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
import {
  Cloudflare,
  Device,
  External,
  Host,
  makeActivityState,
  Story,
  Telemetry,
  User,
  Webhook,
} from "../testkit/story/Story.ts";

const START_TIME_ISO = "2026-11-24T12:00:00.000Z";
const START_TIME = Date.parse(START_TIME_ISO);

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

const decodeJson = (text: string): unknown => JSON.parse(text);

describe("Spec: Account Deletion and Mobile Telemetry", () => {
  const story = Story.make({ name: "account-deletion-and-telemetry", startTime: START_TIME });

  it.effect(
    "verifies Clerk webhooks, tears down all user resources + active tunnels + T3 Chat, waits for token expiry, and retries or abandons email notices",
    () => {
      const doomed = User.ref("user_doomed", { email: "doomed@example.test" });
      const survivor = User.ref("user_survivor", { email: "survivor@example.test" });
      const doomedBox = Host.ref("env-doomed");
      const survivorBox = Host.ref("env-survivor");
      const doomedPhone = Device.ios("doomed-ios", {
        label: "Doomed iPhone",
        pushToken: "doomed-apns",
      });

      return story(
        External.setT3ChatLink(doomed, { email: "doomed@t3.chat", plan: "pro" }),
        User.link(doomed, doomedBox),
        User.link(survivor, survivorBox),
        // Keep an active connector attached to prove deletion force-disconnects tunnels.
        Cloudflare.setConnections(doomedBox, 1),
        User.registerDevice(doomed, doomedPhone),
        Story.ok(),
        User.registerLiveActivity(doomed, doomedPhone, "doomed-la"),
        Story.ok(),
        Story.do("seed tunnel limit, activity row, and delivery attempt for doomed user", (state) =>
          Effect.gen(function* () {
            const pubKey = state.ensureHost(doomedBox).publicKeyPem.trim();
            yield* Effect.promise(() =>
              state.ctx.db.insert(relayManagedTunnelLimits).values({
                userId: doomed.userId,
                maxTunnels: 5,
                createdAt: START_TIME_ISO,
                updatedAt: START_TIME_ISO,
              }),
            );
            yield* Effect.promise(() =>
              state.ctx.db.insert(relayAgentActivityRows).values({
                environmentId: doomedBox.id,
                environmentPublicKey: pubKey,
                threadId: "thread-doomed",
                stateJson: makeActivityState(doomedBox.id, "thread-doomed", {
                  updatedAt: START_TIME_ISO,
                }),
                updatedAt: START_TIME_ISO,
                createdAt: START_TIME_ISO,
              }),
            );
            yield* Effect.promise(() =>
              state.ctx.db.insert(relayDeliveryAttempts).values({
                id: "att-doomed",
                createdAt: START_TIME_ISO,
                userId: doomed.userId,
                environmentId: doomedBox.id,
                threadId: "thread-doomed",
                deviceId: "doomed-ios",
                kind: "push_notification",
                sourceJobId: "job-doomed",
              }),
            );
          }),
        ),

        // Bad Svix signature returns 401; non-deletion event returns 204.
        Webhook.clerk(
          { type: "user.deleted", data: { id: doomed.userId } },
          { invalidSignature: true },
        ),
        Story.status(401),
        Webhook.clerk({ type: "user.updated", data: { id: doomed.userId } }),
        Story.status(204),

        // Valid user.deleted records the deletion with primary email.
        Webhook.clerk({
          type: "user.deleted",
          data: {
            id: doomed.userId,
            deleted: true,
            user: {
              primary_email_address_id: "email_1",
              email_addresses: [{ id: "email_1", email_address: "doomed@example.test" }],
            },
          },
        }),
        Story.ok(),

        // Immediate cron deletes all user rows, tunnels, inbox, and T3 Chat, leaving survivor intact,
        // while keeping completedAt null until DPoP tokens expire.
        Story.cron(),
        Story.expect(
          "doomed state wiped, survivor intact, completion waits for token TTL",
          (state) =>
            Effect.gen(function* () {
              const tunnelId = state.getLinkedHost(doomedBox).tunnelId!;
              expect(state.ctx.cloudflare.tunnels.get(tunnelId)?.deletedAt).not.toBeNull();
              expect(state.ctx.hookInbox.clearedEndpoints.length).toBeGreaterThanOrEqual(1);
              expect(state.ctx.http.t3ChatUnlinks).toContain(doomed.userId);

              const emptyChecks = yield* Effect.promise(() =>
                Promise.all([
                  state.ctx.db
                    .select()
                    .from(relayEnvironmentLinks)
                    .where(eq(relayEnvironmentLinks.userId, doomed.userId)),
                  state.ctx.db
                    .select()
                    .from(relayEnvironmentCredentials)
                    .where(eq(relayEnvironmentCredentials.environmentId, doomedBox.id)),
                  state.ctx.db
                    .select()
                    .from(relayAgentActivityRows)
                    .where(eq(relayAgentActivityRows.environmentId, doomedBox.id)),
                  state.ctx.db
                    .select()
                    .from(relayMobileDevices)
                    .where(eq(relayMobileDevices.userId, doomed.userId)),
                  state.ctx.db
                    .select()
                    .from(relayLiveActivities)
                    .where(eq(relayLiveActivities.userId, doomed.userId)),
                  state.ctx.db
                    .select()
                    .from(relayDeliveryAttempts)
                    .where(eq(relayDeliveryAttempts.userId, doomed.userId)),
                  state.ctx.db
                    .select()
                    .from(relayManagedTunnelLimits)
                    .where(eq(relayManagedTunnelLimits.userId, doomed.userId)),
                  state.ctx.db
                    .select()
                    .from(relayManagedEndpointAllocations)
                    .where(eq(relayManagedEndpointAllocations.userId, doomed.userId)),
                ]),
              );
              for (const rows of emptyChecks) expect(rows).toEqual([]);

              const survivorLinks = yield* Effect.promise(() =>
                state.ctx.db
                  .select()
                  .from(relayEnvironmentLinks)
                  .where(eq(relayEnvironmentLinks.userId, survivor.userId)),
              );
              expect(survivorLinks).toHaveLength(1);

              const deletionRow = yield* Effect.promise(() =>
                state.ctx.db
                  .select()
                  .from(relayAccountDeletions)
                  .where(eq(relayAccountDeletions.userId, doomed.userId)),
              );
              expect(deletionRow[0]?.completedAt).toBeNull();
              expect(state.ctx.emails.sent).toEqual([]);
            }),
        ),

        // After tokens expire (+65m), transient email error records notifyFailedAt and retries once.
        Story.advance("65 minutes"),
        External.failNextEmail("smtp transient"),
        Story.cron(),
        Story.expect("completedAt and notifyFailedAt set after email failure", ({ ctx }) =>
          Effect.promise(() =>
            ctx.db
              .select()
              .from(relayAccountDeletions)
              .where(eq(relayAccountDeletions.userId, doomed.userId)),
          ).pipe(
            Effect.map((rows) => {
              expect(rows[0]?.completedAt).not.toBeNull();
              expect(rows[0]?.notifyFailedAt).not.toBeNull();
              expect(ctx.emails.sent).toEqual([]);
            }),
          ),
        ),

        Story.advance("5 minutes"),
        Story.cron(),
        Story.expect("notice sent once", ({ ctx }) => {
          expect(ctx.emails.sent).toHaveLength(1);
          expect(ctx.emails.sent[0]?.to).toBe("doomed@example.test");
        }),

        // Subsequent cron does not duplicate the notice.
        Story.advance("5 minutes"),
        Story.cron(),
        Story.expect("notice not duplicated", ({ ctx }) => {
          expect(ctx.emails.sent).toHaveLength(1);
        }),

        // Notice still failing after 24 hours is abandoned (notifyEmail cleared).
        Story.do("seed 25h-old unnotified deletion", ({ ctx }) => {
          const staleAt = DateTime.formatIso(
            DateTime.makeUnsafe(START_TIME - 25 * 60 * 60 * 1_000),
          );
          return Effect.promise(() =>
            ctx.db.insert(relayAccountDeletions).values({
              userId: "user_old_notice",
              requestedAt: staleAt,
              completedAt: staleAt,
              notifyEmail: "never@example.test",
              attempts: 1,
            }),
          );
        }),
        Story.cron(),
        Story.expect("25h-old notice abandoned without sending", ({ ctx }) =>
          Effect.promise(() =>
            ctx.db
              .select()
              .from(relayAccountDeletions)
              .where(eq(relayAccountDeletions.userId, "user_old_notice")),
          ).pipe(
            Effect.map((rows) => {
              expect(rows[0]?.notifyEmail).toBeNull();
              expect(ctx.emails.sent.find((m) => m.to === "never@example.test")).toBeUndefined();
            }),
          ),
        ),
      );
    },
  );

  it.effect(
    "forwards mobile telemetry to Axiom, symbolicates stacktraces from OTA or build source maps, and enforces body/rate limits",
    () =>
      story(
        External.setSourceMap(`android/ota/${UPDATE_ID}.map`, SOURCE_MAP),
        External.setSourceMap(`ios/build/${BUILD_ID}.map`, SOURCE_MAP),

        // 1. Routes metrics, traces, and logs to their respective Axiom datasets.
        Telemetry.send(PROJECT_ID, "metrics", { resourceMetrics: [] }),
        Story.ok(),
        Telemetry.send(PROJECT_ID, "traces", { resourceMetrics: [] }),
        Story.ok(),
        Telemetry.send(PROJECT_ID, "logs", { resourceMetrics: [] }),
        Story.ok(),
        Story.expect("forwarded all 3 OTLP signals to Axiom datasets", ({ ctx }) => {
          expect(
            ctx.http.axiomRequests.map((req) => ({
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
        }),

        // 2. Symbolicates JS exceptions using OTA update source map first, falling back to build map.
        External.clearRecorded("axiom"),
        Telemetry.send(PROJECT_ID, "logs", {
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
        }),
        Story.ok(),
        Story.expect("both exceptions symbolicated with expected source maps", ({ ctx }) => {
          const forwarded = decodeJson(ctx.http.axiomRequests[0]!.bodyText) as {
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
        }),

        // 3. Oversized body returns 413 and rate-limited request returns 429 without calling Axiom.
        External.clearRecorded("axiom"),
        Telemetry.send(
          PROJECT_ID,
          "logs",
          "x".repeat(MobileTelemetry.MOBILE_TELEMETRY_MAX_BODY_BYTES + 1),
        ),
        Story.status(413),
        External.setRateLimit("allowMobileTelemetry", () => false),
        Telemetry.send(PROJECT_ID, "logs", { resourceLogs: [] }),
        Story.status(429),
        Story.expect("rejected telemetry never reaches Axiom", ({ ctx }) => {
          expect(ctx.http.axiomRequests).toEqual([]);
        }),
      ),
  );
});
