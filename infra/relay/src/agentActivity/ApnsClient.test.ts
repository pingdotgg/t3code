// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Tracer from "effect/Tracer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import type { ApnsCredentials } from "../Config.ts";
import * as ApnsClient from "./ApnsClient.ts";
import { sanitizeAgentActivityAggregateState } from "./agentActivityPayloads.ts";
import * as ApnsProviderTokens from "./ApnsProviderTokens.ts";

const layerTest = ApnsClient.layer.pipe(
  Layer.provide(ApnsProviderTokens.layer),
  Layer.provide(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("unexpected APNs HTTP request")),
    ),
  ),
);

describe("ApnsClient", () => {
  const now = DateTime.makeUnsafe(0);
  const state: RelayAgentActivityAggregateState = {
    title: "T3 Code",
    subtitle: "Agent work in progress",
    activeCount: 1,
    updatedAt: DateTime.formatIso(now),
    activities: [
      {
        environmentId: EnvironmentId.make("env"),
        threadId: ThreadId.make("thread"),
        projectTitle: "Project",
        threadTitle: "Thread",
        modelTitle: "gpt-5.4",
        phase: "running" as const,
        status: "Working",
        updatedAt: DateTime.formatIso(now),
        deepLink: "/",
      },
    ],
  };

  it.effect("builds a high-priority alerting update payload when an alert is attached", () =>
    Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const request = apns.makeLiveActivityRequest({
        event: "update",
        token: "token",
        state,
        alert: { title: "Thread", body: "Approval: Project" },
        nowEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
        nowIso: DateTime.formatIso(now),
      });

      expect(request.priority).toBe("10");
      expect(request.payload).toMatchObject({
        aps: {
          event: "update",
          alert: {
            title: "Thread",
            body: "Approval: Project",
            sound: "default",
          },
        },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps a waiting card current, and lets a working one go stale without its host", () =>
    Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const staleDate = (
        phases: ReadonlyArray<RelayAgentActivityAggregateState["activities"][number]["phase"]>,
      ) =>
        apns.makeLiveActivityRequest({
          event: "update",
          token: "token",
          state: {
            ...state,
            activities: phases.map((phase) => ({ ...state.activities[0]!, phase })),
          },
          nowEpochSeconds: 0,
          nowIso: DateTime.formatIso(now),
        }).payload;

      // Nothing re-publishes a waiting thread, so its first push has to cover the whole wait.
      expect(staleDate(["waiting_for_input"])).toMatchObject({
        aps: { "stale-date": 24 * 60 * 60 },
      });
      expect(staleDate(["running"])).toMatchObject({ aps: { "stale-date": 10 * 60 } });
      expect(staleDate(["waiting_for_approval", "running"])).toMatchObject({
        aps: { "stale-date": 10 * 60 },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("puts remote routing metadata only in Expo's body field", () =>
    Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const request = apns.makePushNotificationRequest({
        token: "push-token",
        notification: {
          title: "Thread",
          body: "Input: Project",
          environmentId: "env",
          threadId: "thread",
          deepLink: "/threads/env/thread",
        },
      });

      expect(request.priority).toBe("10");
      expect(request.payload).toEqual({
        aps: {
          alert: {
            title: "Thread",
            body: "Input: Project",
          },
          sound: "default",
          "thread-id": "env/thread",
        },
        body: {
          environmentId: "env",
          threadId: "thread",
          deepLink: "/threads/env/thread",
        },
      });
      expect(request.collapseId).toBeUndefined();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("collapses push notifications per workspace only when opted in", () =>
    Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const defaultRequest = apns.makePushNotificationRequest({
        token: "push-token",
        notification: {
          title: "First thread",
          body: "Done: Project",
          environmentId: "env",
          projectId: "proj-1",
          threadId: "thread-1",
          deepLink: "/threads/env/thread-1",
        },
      });
      const first = apns.makePushNotificationRequest({
        token: "push-token",
        notification: {
          title: "First thread",
          body: "Done: Project",
          environmentId: "env",
          projectId: "proj-1",
          threadId: "thread-1",
          deepLink: "/threads/env/thread-1",
          collapseByWorkspace: true,
          retractHandled: true,
        },
      });
      const second = apns.makePushNotificationRequest({
        token: "push-token",
        notification: {
          title: "Second thread",
          body: "Done: Project",
          environmentId: "env",
          projectId: "proj-1",
          threadId: "thread-2",
          deepLink: "/threads/env/thread-2",
          collapseByWorkspace: true,
        },
      });
      const otherProject = apns.makePushNotificationRequest({
        token: "push-token",
        notification: {
          title: "Other project",
          body: "Done: Other",
          environmentId: "env",
          projectId: "proj-2",
          threadId: "thread-3",
          deepLink: "/threads/env/thread-3",
          collapseByWorkspace: true,
        },
      });

      expect(defaultRequest.collapseId).toBeUndefined();
      expect(defaultRequest.payload).toMatchObject({
        aps: { "thread-id": "env/thread-1" },
      });
      expect(first.collapseId).toBeDefined();
      expect(first.collapseId).toBe(second.collapseId);
      expect(first.collapseId).not.toBe(otherProject.collapseId);
      expect(first.collapseId!.length).toBeLessThanOrEqual(64);
      expect(first.payload).toMatchObject({
        aps: { "thread-id": "env/proj-1" },
        body: { projectId: "proj-1", threadId: "thread-1", retractHandled: true },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("shortens multibyte row titles so Live Activity updates fit within 4096 bytes", () =>
    Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const longState = sanitizeAgentActivityAggregateState({
        ...state,
        activeCount: 5,
        activities: ["a", "b", "c", "d", "e"].map((id) => ({
          ...state.activities[0]!,
          threadId: ThreadId.make(id),
          projectTitle: "界".repeat(200),
          threadTitle: "界".repeat(200),
        })),
      });
      const request = apns.makeLiveActivityRequest({
        event: "update",
        token: "token",
        state: longState,
        alert: { title: "界".repeat(120), body: "界".repeat(120) },
        nowEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
        nowIso: DateTime.formatIso(now),
      });

      expect(
        new TextEncoder().encode(JSON.stringify(request.payload)).byteLength,
      ).toBeLessThanOrEqual(4096);
      const payload = request.payload as { aps: { "content-state": { props: string } } };
      const sent = JSON.parse(payload.aps["content-state"].props) as typeof longState;
      expect(sent.activities.map((row) => row.threadId)).toEqual(["a", "b", "c", "d", "e"]);
      expect(sent.activities[0]?.threadTitle).toMatch(/^界+\.\.\.$/);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps device tokens out of spans, for delivered and failed requests", () => {
    ApnsProviderTokens.__resetApnsProviderTokenCacheForTest();
    const { privateKey } = NodeCrypto.generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const credentials = {
      teamId: "team-spans",
      keyId: "key-spans",
      privateKey: Redacted.make(privateKey),
      bundleId: "com.t3tools.test",
      environment: "sandbox",
    } satisfies ApnsCredentials;
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const urls: Array<string> = [];
    let reachable = true;
    const httpClient = HttpClient.make((request) => {
      urls.push(request.url);
      return reachable
        ? Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 200 })))
        : Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, cause: new Error("reset") }),
            }),
          );
    });
    const layer = ApnsClient.layer.pipe(
      Layer.provide(ApnsProviderTokens.layer),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient)),
      Layer.provideMerge(Layer.succeed(Tracer.Tracer, tracer)),
    );

    return Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const sendBoth = Effect.all(
        [
          apns.sendLiveActivityRequest({
            credentials,
            request: apns.makeLiveActivityRequest({
              event: "update",
              token: "live-activity-device-token",
              state,
              nowEpochSeconds: 0,
              nowIso: DateTime.formatIso(now),
            }),
            issuedAtUnixSeconds: 0,
          }),
          apns.sendPushNotificationRequest({
            credentials,
            request: apns.makePushNotificationRequest({
              token: "push-notification-device-token",
              notification: {
                title: "Thread",
                body: "Input: Project",
                environmentId: "env",
                threadId: "thread",
                deepLink: "/threads/env/thread",
              },
            }),
            issuedAtUnixSeconds: 0,
          }),
        ],
        { mode: "result" },
      );

      yield* sendBoth;
      reachable = false;
      yield* sendBoth;

      expect(urls).toHaveLength(4);
      expect(urls[0]).toContain("live-activity-device-token");
      expect(urls[1]).toContain("push-notification-device-token");
      const recorded = spans
        .flatMap((span) => [
          span.name,
          ...Array.from(span.attributes.values(), String),
          ...(span.status._tag === "Ended" && Exit.isFailure(span.status.exit)
            ? [Cause.pretty(span.status.exit.cause)]
            : []),
        ])
        .join("\n");
      expect(recorded).toContain("relay.apns.send_live_activity_request");
      expect(recorded).toContain("ApnsHttpRequestError");
      expect(recorded).not.toContain("device-token");
      ApnsProviderTokens.__resetApnsProviderTokenCacheForTest();
    }).pipe(Effect.provide(layer));
  });
});
