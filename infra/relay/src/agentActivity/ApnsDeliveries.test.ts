import * as AgentActivityAlerts from "./agentActivityAlerts.ts";
import { ThreadId } from "@t3tools/contracts";
import type {
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import {
  makeApnsDeliveryJobPayload,
  signApnsDeliveryJob,
  type SignedApnsDeliveryJob,
} from "./apnsDeliveryJobs.ts";
import * as DeliveryAttempts from "./DeliveryAttempts.ts";
import * as LiveActivities from "./LiveActivities.ts";
import * as RelayConfiguration from "../Config.ts";
import * as ApnsDeliveryQueue from "./ApnsDeliveryQueue.ts";
import * as AgentActivityRows from "./AgentActivityRows.ts";
import * as ApnsDeliveries from "./ApnsDeliveries.ts";
import * as ApnsClient from "./ApnsClient.ts";
import * as ApnsProviderTokens from "./ApnsProviderTokens.ts";

const config = RelayConfiguration.RelayConfiguration.of({
  relayIssuer: "https://relay.example.test",
  apns: {
    environment: "sandbox",
    teamId: "team-id",
    keyId: "key-id",
    privateKey: Redacted.make("not-a-private-key"),
    bundleId: "com.t3tools.t3code.dev",
  },
  apnsDeliveryJobSigningSecret: Redacted.make("job-signing-secret"),
  clerkSecretKey: Redacted.make("clerk-secret"),
  clerkPublishableKey: "pk_test_test",
  clerkJwtAudience: "t3-code-relay",
  cloudMintPrivateKey: Redacted.make("cloud-private-key"),
  cloudMintPublicKey: "cloud-public-key",
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
});

const apnsSigningKeyPair = NodeCrypto.generateKeyPairSync("ec", {
  namedCurve: "P-256",
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});

const signingConfig = RelayConfiguration.RelayConfiguration.of({
  ...config,
  apns: {
    ...config.apns!,
    privateKey: Redacted.make(apnsSigningKeyPair.privateKey),
  },
});

const state: RelayAgentActivityState = {
  environmentId: "env" as RelayAgentActivityState["environmentId"],
  threadId: "thread" as RelayAgentActivityState["threadId"],
  projectTitle: "Project",
  threadTitle: "Thread",
  modelTitle: "gpt-5.4",
  phase: "running",
  headline: "Running",
  updatedAt: "1970-01-01T00:00:00.000Z",
  deepLink: "/",
};

const aggregate: RelayAgentActivityAggregateState = {
  title: "T3 Code",
  subtitle: "Agent work in progress",
  activeCount: 1,
  updatedAt: state.updatedAt,
  activities: [
    {
      environmentId: state.environmentId,
      threadId: state.threadId,
      projectTitle: state.projectTitle,
      threadTitle: state.threadTitle,
      modelTitle: state.modelTitle,
      phase: state.phase,
      status: "Working",
      updatedAt: state.updatedAt,
      deepLink: state.deepLink,
    },
  ],
};

const enabledPreferences = JSON.stringify({
  liveActivitiesEnabled: true,
  notificationsEnabled: true,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
});

const disabledPreferences = JSON.stringify({
  liveActivitiesEnabled: false,
  notificationsEnabled: true,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
});

const notificationsDisabledPreferences = JSON.stringify({
  liveActivitiesEnabled: false,
  notificationsEnabled: false,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
});

const target: LiveActivities.TargetRow = {
  user_id: "dev:julius",
  device_id: "device-1",
  platform: "ios",
  ios_major_version: 18,
  app_version: "1.0.0",
  bundle_id: null,
  aps_environment: null,
  push_token: null,
  push_to_start_token: "start-token",
  preferences_json: enabledPreferences,
  activity_push_token: "activity-token",
  remote_start_queued_at: null,
  remote_started_at: "1970-01-01T00:00:00.000Z",
  ended_at: null,
  last_aggregate_json: null,
  last_live_activity_delivery_at: null,
};

function layerFor(input: {
  readonly attempts: Array<DeliveryAttempts.DeliveryAttemptInput>;
  readonly sourceJobClaims?: ReadonlyMap<string, DeliveryAttempts.DeliverySourceJobClaimResult>;
  readonly queuedJobs?: Array<SignedApnsDeliveryJob>;
  readonly markedDeliveries?: Array<
    Parameters<LiveActivities.LiveActivities["Service"]["markDelivery"]>[0]
  >;
  readonly invalidatedTokens?: Array<
    Parameters<LiveActivities.LiveActivities["Service"]["invalidateDeliveryToken"]>[0]
  >;
  readonly currentTargets?: ReadonlyArray<LiveActivities.TargetRow>;
  readonly listTargets?: LiveActivities.LiveActivities["Service"]["listTargets"];
  readonly config?: RelayConfiguration.RelayConfiguration["Service"];
  readonly activityStates?: ReadonlyArray<RelayAgentActivityState>;
  readonly listActivityStates?: AgentActivityRows.AgentActivityRows["Service"]["listForUser"];
  readonly currentActivityStates?: ReadonlyArray<RelayAgentActivityState>;
  readonly activityRecheckFails?: boolean;
  readonly execute?: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;
}) {
  let claimCount = 0;
  const currentClaims = new Map<string, string>();
  return ApnsDeliveries.layer.pipe(
    Layer.provideMerge(NodeCryptoLayer.layerMac),
    Layer.provide(ApnsClient.layer),
    Layer.provide(ApnsProviderTokens.layer),
    Layer.provide(ApnsDeliveryQueue.layer.pipe(Layer.provide(NodeCryptoLayer.layer))),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(AgentActivityRows.AgentActivityRows, {
          upsert: () => Effect.void,
          remove: () => Effect.void,
          prune: Effect.void,
          listForUser:
            input.listActivityStates ??
            (() =>
              input.activityStates !== undefined
                ? Effect.succeed([...input.activityStates])
                : Effect.succeed([state])),
          getForUserThread: ({ userId, environmentId, threadId }) =>
            input.activityRecheckFails
              ? Effect.fail(
                  new AgentActivityRows.AgentActivityRowListPersistenceError({
                    userId,
                    cause: new Error("database unavailable"),
                  }),
                )
              : Effect.succeed(
                  (input.currentActivityStates ?? input.activityStates ?? [state]).find(
                    (current) =>
                      current.environmentId === environmentId && current.threadId === threadId,
                  ) ?? null,
                ),
        } satisfies AgentActivityRows.AgentActivityRows["Service"]),
        Layer.succeed(ApnsDeliveryQueue.ApnsDeliveryQueueSender, {
          send: (body) =>
            Effect.sync(() => {
              input.queuedJobs?.push(body);
            }),
        }),
        Layer.succeed(DeliveryAttempts.DeliveryAttempts, {
          pruneExpired: Effect.succeed(0),
          claimSourceJob: (attempt) =>
            Effect.sync(() => {
              const claim = input.sourceJobClaims?.get(attempt.sourceJobId);
              if (claim) {
                return claim;
              }
              const existing = input.attempts.find(
                (row) => row.sourceJobId === attempt.sourceJobId,
              );
              if (existing) {
                const completed =
                  existing.apnsStatus !== undefined ||
                  existing.apnsReason !== undefined ||
                  existing.apnsId !== undefined ||
                  existing.transportError !== undefined;
                return completed ? "completed" : "in_flight";
              }
              input.attempts.push(attempt);
              const claimedAt = `claim-${(claimCount += 1)}`;
              currentClaims.set(attempt.sourceJobId, claimedAt);
              return { sourceJobId: attempt.sourceJobId, claimedAt };
            }),
          completeSourceJob: (completion) =>
            Effect.sync(() => {
              const attempt = input.attempts.find(
                (row) => row.sourceJobId === completion.sourceJobId,
              );
              if (attempt) {
                Object.assign(attempt, completion);
              }
            }),
          releaseSourceJob: ({ sourceJobId, claimedAt }) =>
            Effect.sync(() => {
              if (currentClaims.get(sourceJobId) !== claimedAt) return;
              const index = input.attempts.findIndex(
                (row) =>
                  row.sourceJobId === sourceJobId &&
                  row.apnsStatus === undefined &&
                  row.apnsReason === undefined &&
                  row.apnsId === undefined &&
                  row.transportError === undefined,
              );
              if (index !== -1) {
                input.attempts.splice(index, 1);
              }
            }),
        }),
        Layer.succeed(LiveActivities.LiveActivities, {
          register: () => Effect.void,
          listTargets:
            input.listTargets ?? (() => Effect.succeed(input.currentTargets ?? [target])),
          listDeliveryTargetsForEnvironment: () =>
            Effect.die("unused listDeliveryTargetsForEnvironment"),
          listIdleArmedTargets: () => Effect.succeed([]),
          markDelivery: (delivery) =>
            Effect.sync(() => {
              input.markedDeliveries?.push(delivery);
            }),
          invalidateDeliveryToken: (invalidated) =>
            Effect.sync(() => {
              input.invalidatedTokens?.push(invalidated);
            }),
          clearExpiredAggregates: Effect.void,
        }),
        RelayConfiguration.layer(input.config ?? config),
        input.execute
          ? Layer.succeed(HttpClient.HttpClient, HttpClient.make(input.execute))
          : FetchHttpClient.layer,
      ),
    ),
  );
}

describe("ApnsDeliveries", () => {
  it.effect.each([
    {
      label: "connecting becomes working",
      previousRows: [{ ...aggregate.activities[0]!, phase: "starting", status: "Connecting" }],
    },
    {
      label: "a settled terminal row leaves",
      previousRows: [
        aggregate.activities[0]!,
        {
          ...aggregate.activities[0]!,
          threadId: ThreadId.make("finished"),
          phase: "completed",
          status: "Done",
        },
      ],
    },
  ] as const)("queues an update inside the throttle window when $label", ({ previousRows }) => {
    const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
    const queuedJobs: Array<SignedApnsDeliveryJob> = [];
    const previousAggregate: RelayAgentActivityAggregateState = {
      ...aggregate,
      activities: previousRows,
    };

    return Effect.gen(function* () {
      const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
      const result = yield* deliveries.sendForTarget({
        target: {
          ...target,
          last_aggregate_json: JSON.stringify(previousAggregate),
          last_live_activity_delivery_at: "1970-01-01T00:00:04.000Z",
        },
        aggregate,
        nowMs: 5_000,
      });

      expect(result?.kind).toBe("live_activity_update");
      expect(queuedJobs).toMatchObject([{ payload: { kind: "live_activity_update", aggregate } }]);
      expect(queuedJobs[0]?.payload.alert ?? null).toBeNull();
      expect(attempts).toEqual([]);
    }).pipe(Effect.provide(layerFor({ attempts, queuedJobs })));
  });

  it.effect.each([
    { label: "inside", nowMs: 5_000, queued: false },
    { label: "after", nowMs: 19_000, queued: true },
  ])("throttles timestamp-only updates $label the window", ({ nowMs, queued }) => {
    const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
    const queuedJobs: Array<SignedApnsDeliveryJob> = [];
    const changedAggregate: RelayAgentActivityAggregateState = {
      ...aggregate,
      updatedAt: "1970-01-01T00:00:04.000Z",
      activities: [{ ...aggregate.activities[0]!, updatedAt: "1970-01-01T00:00:04.000Z" }],
    };
    const previousAggregateJson = JSON.stringify(aggregate);

    return Effect.gen(function* () {
      const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
      const result = yield* deliveries.sendForTarget({
        target: {
          ...target,
          last_aggregate_json: previousAggregateJson,
          last_live_activity_delivery_at: "1970-01-01T00:00:04.000Z",
        },
        aggregate: changedAggregate,
        nowMs,
      });

      expect(result?.kind ?? null).toBe(queued ? "live_activity_update" : null);
      expect(queuedJobs).toHaveLength(queued ? 1 : 0);
    }).pipe(Effect.provide(layerFor({ attempts, queuedJobs })));
  });

  it.effect(
    "queues an alert while ending an active Live Activity when only Live Activities are disabled",
    () => {
      const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
      const queuedJobs: Array<SignedApnsDeliveryJob> = [];
      const inputAggregate: RelayAgentActivityAggregateState = {
        ...aggregate,
        activities: [
          {
            ...aggregate.activities[0]!,
            phase: "waiting_for_input",
            status: "Input",
          },
        ],
      };

      return Effect.gen(function* () {
        const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
        const result = yield* deliveries.sendForTarget({
          target: {
            ...target,
            push_token: "apns-device-token",
            preferences_json: disabledPreferences,
          },
          aggregate: inputAggregate,
          state: { ...state, phase: "waiting_for_input" },
          nowMs: 5_000,
        });

        expect(result?.kind).toBe("live_activity_end");
        expect(queuedJobs).toMatchObject([
          {
            payload: {
              kind: "live_activity_end",
              target: {
                token: "activity-token",
              },
            },
          },
          {
            payload: {
              kind: "push_notification",
              target: {
                token: "apns-device-token",
              },
              notification: {
                title: "Thread",
                body: "Input: Project",
                environmentId: "env",
                threadId: "thread",
                deepLink: "/",
                phase: "waiting_for_input",
                updatedAt: state.updatedAt,
              },
            },
          },
        ]);
        expect(attempts).toEqual([]);
      }).pipe(Effect.provide(layerFor({ attempts, queuedJobs })));
    },
  );

  it.effect("does not queue alert pushes when notification permission is disabled", () => {
    const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
    const queuedJobs: Array<SignedApnsDeliveryJob> = [];
    const inputAggregate: RelayAgentActivityAggregateState = {
      ...aggregate,
      activities: [
        {
          ...aggregate.activities[0]!,
          phase: "waiting_for_input",
          status: "Input",
        },
      ],
    };

    return Effect.gen(function* () {
      const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
      const result = yield* deliveries.sendForTarget({
        target: {
          ...target,
          push_token: "apns-device-token",
          preferences_json: notificationsDisabledPreferences,
        },
        aggregate: inputAggregate,
        state: { ...state, phase: "waiting_for_input" },
        nowMs: 5_000,
      });

      expect(result?.kind).toBe("live_activity_end");
      expect(queuedJobs).toMatchObject([
        {
          payload: {
            kind: "live_activity_end",
            target: {
              token: "activity-token",
            },
          },
        },
      ]);
      expect(attempts).toEqual([]);
    }).pipe(Effect.provide(layerFor({ attempts, queuedJobs })));
  });

  it.effect(
    "queues a push notification for approval and input states when no Live Activity delivery is available",
    () => {
      const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
      const queuedJobs: Array<SignedApnsDeliveryJob> = [];
      const inputAggregate: RelayAgentActivityAggregateState = {
        ...aggregate,
        activities: [
          {
            ...aggregate.activities[0]!,
            phase: "waiting_for_input",
            status: "Input",
          },
        ],
      };

      return Effect.gen(function* () {
        const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
        const result = yield* deliveries.sendForTarget({
          target: {
            ...target,
            push_token: "apns-device-token",
            push_to_start_token: null,
            activity_push_token: null,
            remote_started_at: null,
          },
          aggregate: inputAggregate,
          state: { ...state, phase: "waiting_for_input" },
          nowMs: 5_000,
        });

        expect(result?.kind).toBe("push_notification");
        expect(result?.ok).toBe(true);
        expect(queuedJobs).toMatchObject([
          {
            payload: {
              kind: "push_notification",
              target: {
                token: "apns-device-token",
              },
              notification: {
                title: "Thread",
                body: "Input: Project",
                environmentId: "env",
                threadId: "thread",
                deepLink: "/",
              },
            },
          },
        ]);
        expect(attempts).toEqual([]);
      }).pipe(Effect.provide(layerFor({ attempts, queuedJobs })));
    },
  );

  it.effect("push-only alerts describe the published thread, never a stale aggregate row", () => {
    const queuedJobs: Array<SignedApnsDeliveryJob> = [];
    const pushOnly = {
      ...target,
      push_token: "apns-device-token",
      push_to_start_token: null,
      activity_push_token: null,
      remote_started_at: null,
    };
    const completed = { ...state, phase: "completed" as const };
    const doneAggregate: RelayAgentActivityAggregateState = {
      ...aggregate,
      activeCount: 0,
      activities: [{ ...aggregate.activities[0]!, phase: "completed", status: "Done" }],
    };

    return Effect.gen(function* () {
      const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
      yield* deliveries.sendForTarget({
        target: pushOnly,
        aggregate: doneAggregate,
        state: completed,
        nowMs: 5_000,
      });
      yield* deliveries.sendForTarget({
        target: pushOnly,
        aggregate: doneAggregate,
        state: null,
        nowMs: 6_000,
      });
      const unrelated: RelayAgentActivityState = {
        ...state,
        threadId: "other-thread" as RelayAgentActivityState["threadId"],
        threadTitle: "Other thread",
        projectTitle: "Other project",
        deepLink: "/threads/env/other-thread",
      };
      yield* deliveries.sendForTarget({
        target: pushOnly,
        aggregate: doneAggregate,
        state: unrelated,
        nowMs: 7_000,
      });
      yield* deliveries.sendForTarget({
        target: pushOnly,
        aggregate: doneAggregate,
        state: { ...unrelated, phase: "waiting_for_input" },
        nowMs: 8_000,
      });

      expect(queuedJobs.map((job) => job.payload)).toMatchObject([
        {
          kind: "push_notification",
          notification: { title: "Thread", body: "Done: Project", threadId: "thread" },
        },
        {
          kind: "push_notification",
          notification: {
            title: "Other thread",
            body: "Input: Other project",
            threadId: "other-thread",
            deepLink: "/threads/env/other-thread",
          },
        },
      ]);
    }).pipe(Effect.provide(layerFor({ attempts: [], queuedJobs })));
  });

  it.effect.each([
    { phase: "running", updatedAt: state.updatedAt, disabled: false, sends: false },
    { phase: "completed", updatedAt: state.updatedAt, disabled: false, sends: false },
    { phase: "completed", updatedAt: "1969-12-31T23:44:00.000Z", disabled: false, sends: true },
    { phase: "running", updatedAt: state.updatedAt, disabled: true, sends: true },
  ] as const)(
    "rechecks a queued contentless end: $phase at $updatedAt, disabled=$disabled",
    ({ phase, updatedAt, disabled, sends }) => {
      const requests: HttpClientRequest.HttpClientRequest[] = [];
      const signedEnd = signApnsDeliveryJob({
        secret: config.apnsDeliveryJobSigningSecret,
        payload: makeApnsDeliveryJobPayload({
          kind: "live_activity_end",
          userId: target.user_id,
          deviceId: target.device_id,
          token: "activity-token",
          aggregate: null,
          createdAt: state.updatedAt,
          expiresAt: "1970-01-01T00:10:00.000Z",
          jobId: "job-end-1",
        }),
      });
      return Effect.gen(function* () {
        const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
        const result = yield* deliveries.processSignedJob(yield* signedEnd);
        expect(result.ok).toBe(true);
        expect(requests).toHaveLength(sends ? 1 : 0);
        if (sends) {
          const request = requests[0]!;
          expect(request.url).toBe("https://api.sandbox.push.apple.com/3/device/activity-token");
          expect(request.body._tag).toBe("Uint8Array");
          if (request.body._tag === "Uint8Array") {
            const { aps } = JSON.parse(new TextDecoder().decode(request.body.body));
            expect(aps.event).toBe("end");
            expect(aps.alert).toBeUndefined();
            expect(aps.sound).toBeUndefined();
          }
        }
      }).pipe(
        Effect.provide(
          layerFor({
            attempts: [],
            config: signingConfig,
            currentTargets: [
              { ...target, preferences_json: disabled ? disabledPreferences : enabledPreferences },
            ],
            activityStates: [{ ...state, phase, updatedAt }],
            execute: (request) =>
              Effect.sync(() => {
                requests.push(request);
                return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
              }),
          }),
        ),
      );
    },
  );

  it.effect.each([{ name: "records the APNs attempt", activityRecheckFails: false }])(
    "processes signed push notification jobs: $name",
    ({ activityRecheckFails }) => {
      const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
      let apnsRequests = 0;
      const waiting = { ...state, phase: "waiting_for_input" as const };
      const payload = makeApnsDeliveryJobPayload({
        kind: "push_notification",
        userId: target.user_id,
        deviceId: target.device_id,
        token: "apns-device-token",
        aggregate: null,
        notification: {
          title: "Thread",
          body: "Input: Project",
          environmentId: "env",
          threadId: "thread",
          deepLink: "/",
          phase: waiting.phase,
          updatedAt: waiting.updatedAt,
        },
        createdAt: "1970-01-01T00:00:00.000Z",
        expiresAt: "1970-01-01T00:10:00.000Z",
        jobId: "job-push-1",
      });
      const signed = signApnsDeliveryJob({
        secret: config.apnsDeliveryJobSigningSecret,
        payload,
      });
      const execute = (request: HttpClientRequest.HttpClientRequest) =>
        Effect.sync(() => {
          apnsRequests += 1;
          return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
        });

      return Effect.gen(function* () {
        const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
        const result = yield* deliveries.processSignedJob(yield* signed);

        expect(result.kind).toBe("push_notification");
        expect(result.ok).toBe(true);
        expect(apnsRequests).toBe(activityRecheckFails ? 0 : 1);
        expect(attempts).toMatchObject([
          {
            kind: "push_notification",
            sourceJobId: "job-push-1",
            token: "apns-device-token",
            environmentId: "env",
            threadId: "thread",
            deviceId: target.device_id,
            ...(activityRecheckFails
              ? { apnsReason: "Stale agent activity state skipped." }
              : { apnsStatus: 200 }),
          },
        ]);
      }).pipe(
        Effect.provide(
          layerFor({
            attempts,
            currentTargets: [
              {
                ...target,
                push_token: "apns-device-token",
              },
            ],
            config: signingConfig,
            currentActivityStates: [waiting],
            activityRecheckFails,
            execute,
          }),
        ),
      );
    },
  );

  it.effect("delivers to other devices without reordering a device's queued jobs", () =>
    Effect.gen(function* () {
      const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
      const requests: Array<string> = [];
      let firstDeviceRequest = true;
      const firstStarted = yield* Deferred.make<void>();
      const otherDeviceDelivered = yield* Deferred.make<void>();
      const devices = [
        { ...target, push_token: "first-token" },
        { ...target, device_id: "device-2", push_token: "other-token" },
      ];
      const jobs = yield* Effect.forEach([devices[0]!, devices[0]!, devices[1]!], (device, i) =>
        signApnsDeliveryJob({
          secret: signingConfig.apnsDeliveryJobSigningSecret,
          payload: makeApnsDeliveryJobPayload({
            kind: "push_notification",
            userId: device.user_id,
            deviceId: device.device_id,
            token: device.push_token,
            aggregate: null,
            notification: {
              title: "Thread",
              body: "Done",
              environmentId: "env",
              threadId: `thread-${i}`,
              deepLink: "/",
            },
            createdAt: "1970-01-01T00:00:00.000Z",
            expiresAt: "1970-01-01T00:10:00.000Z",
            jobId: `job-${i}`,
          }),
        }),
      );
      const batch = yield* Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (deliveries) =>
        deliveries.processBatch(Stream.fromIterable(jobs.map((body) => ({ body })))),
      ).pipe(
        Effect.provide(
          layerFor({
            attempts,
            currentTargets: devices,
            config: signingConfig,
            execute: (request) =>
              Effect.gen(function* () {
                const token = request.url.split("/").at(-1)!;
                requests.push(token);
                if (request.url.endsWith("/other-token")) {
                  yield* Deferred.succeed(otherDeviceDelivered, undefined);
                } else if (firstDeviceRequest) {
                  firstDeviceRequest = false;
                  yield* Deferred.succeed(firstStarted, undefined);
                  yield* Deferred.await(otherDeviceDelivered);
                }
                return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
              }),
          }),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(firstStarted);
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(batch);

      expect(requests).toHaveLength(3);
      expect(requests.filter((token) => token === "first-token")).toHaveLength(2);
      expect(requests.indexOf("other-token")).toBeLessThan(requests.lastIndexOf("first-token"));
      expect(attempts).toHaveLength(3);
      expect(
        attempts
          .filter((attempt) => attempt.deviceId === target.device_id)
          .map((attempt) => attempt.sourceJobId),
      ).toEqual(["job-0", "job-1"]);
      expect(attempts.every((attempt) => attempt.apnsStatus === 200)).toBe(true);
    }).pipe(Effect.provide(NodeCryptoLayer.layerMac)),
  );

  it.effect("skips duplicate signed queue jobs before calling APNs", () => {
    const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
    let executeCount = 0;
    const payload = makeApnsDeliveryJobPayload({
      kind: "push_notification",
      userId: target.user_id,
      deviceId: target.device_id,
      token: "apns-device-token",
      aggregate: null,
      notification: {
        title: "Thread",
        body: "Input: Project",
        environmentId: "env",
        threadId: "thread",
        deepLink: "/",
      },
      createdAt: "1970-01-01T00:00:00.000Z",
      expiresAt: "1970-01-01T00:10:00.000Z",
      jobId: "job-push-duplicate",
    });
    const signed = signApnsDeliveryJob({
      secret: config.apnsDeliveryJobSigningSecret,
      payload,
    });
    const execute = (request: HttpClientRequest.HttpClientRequest) =>
      Effect.sync(() => {
        executeCount += 1;
        return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
      });

    return Effect.gen(function* () {
      const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
      const result = yield* deliveries.processSignedJob(yield* signed);

      expect(result).toMatchObject({
        kind: "push_notification",
        ok: true,
        apnsStatus: null,
        apnsReason: "Duplicate APNs delivery job skipped.",
      });
      expect(executeCount).toBe(0);
      expect(attempts).toEqual([]);
    }).pipe(
      Effect.provide(
        layerFor({
          attempts,
          sourceJobClaims: new Map([["job-push-duplicate", "completed"]]),
          config: signingConfig,
          execute,
        }),
      ),
    );
  });

  it.effect("skips stale signed Live Activity jobs when the registered token changed", () => {
    const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
    let executeCount = 0;
    const payload = makeApnsDeliveryJobPayload({
      kind: "live_activity_update",
      userId: target.user_id,
      deviceId: target.device_id,
      token: "stale-activity-token",
      aggregate,
      createdAt: "1970-01-01T00:00:00.000Z",
      expiresAt: "1970-01-01T00:10:00.000Z",
      jobId: "job-update-stale-token",
    });
    const signed = signApnsDeliveryJob({
      secret: config.apnsDeliveryJobSigningSecret,
      payload,
    });
    const execute = (request: HttpClientRequest.HttpClientRequest) =>
      Effect.sync(() => {
        executeCount += 1;
        return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
      });

    return Effect.gen(function* () {
      const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
      const result = yield* deliveries.processSignedJob(yield* signed);

      expect(result).toMatchObject({
        kind: "live_activity_update",
        ok: true,
        apnsStatus: null,
        apnsReason: "Stale APNs delivery job skipped.",
      });
      expect(executeCount).toBe(0);
      expect(attempts).toMatchObject([
        {
          kind: "live_activity_update",
          sourceJobId: "job-update-stale-token",
          token: "stale-activity-token",
          apnsReason: "Stale APNs delivery job skipped.",
        },
      ]);
    }).pipe(
      Effect.provide(
        layerFor({
          attempts,
          config: signingConfig,
          execute,
        }),
      ),
    );
  });

  it.effect("invalidates dead Live Activity tokens after APNs unregisters them", () => {
    const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
    const invalidatedTokens: Array<
      Parameters<LiveActivities.LiveActivities["Service"]["invalidateDeliveryToken"]>[0]
    > = [];
    const payload = makeApnsDeliveryJobPayload({
      kind: "live_activity_update",
      userId: target.user_id,
      deviceId: target.device_id,
      token: target.activity_push_token ?? "activity-token",
      aggregate,
      createdAt: "1970-01-01T00:00:00.000Z",
      expiresAt: "1970-01-01T00:10:00.000Z",
      jobId: "job-update-unregistered",
    });
    const signed = signApnsDeliveryJob({
      secret: config.apnsDeliveryJobSigningSecret,
      payload,
    });
    const execute = (request: HttpClientRequest.HttpClientRequest) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ reason: "Unregistered" }, { status: 410 }),
        ),
      );

    return Effect.gen(function* () {
      const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
      const result = yield* deliveries.processSignedJob(yield* signed);

      expect(result.kind).toBe("live_activity_update");
      expect(result.ok).toBe(false);
      expect(result.apnsStatus).toBe(410);
      expect(result.apnsReason).toBe("Unregistered");
      expect(invalidatedTokens).toMatchObject([
        {
          userId: target.user_id,
          deviceId: target.device_id,
          kind: "live_activity_update",
        },
      ]);
    }).pipe(
      Effect.provide(layerFor({ attempts, invalidatedTokens, config: signingConfig, execute })),
    );
  });

  it.effect.each([
    {
      label: "push notification 503",
      kind: "push_notification" as const,
      failure: { type: "http" as const, status: 503, reason: "ServiceUnavailable" },
      expectedTag: "ApnsDeliveryTransientError",
    },
    {
      label: "push notification transport error",
      kind: "push_notification" as const,
      failure: { type: "transport" as const },
      expectedTag: "ApnsDeliveryTransportError",
    },
    {
      label: "live activity update 429",
      kind: "live_activity_update" as const,
      failure: { type: "http" as const, status: 429, reason: "TooManyRequests" },
      expectedTag: "ApnsDeliveryTransientError",
    },
  ])(
    "fails and releases the claim on $label so queue redelivery succeeds",
    ({ kind, failure, expectedTag }) => {
      const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
      const markedDeliveries: Array<
        Parameters<LiveActivities.LiveActivities["Service"]["markDelivery"]>[0]
      > = [];
      let callCount = 0;
      const waiting = { ...state, phase: "waiting_for_approval" as const };
      const payload = makeApnsDeliveryJobPayload({
        kind,
        userId: target.user_id,
        deviceId: target.device_id,
        token: kind === "push_notification" ? "apns-device-token" : "activity-token",
        aggregate: kind === "live_activity_update" ? aggregate : null,
        ...(kind === "push_notification"
          ? {
              notification: {
                title: "Thread",
                body: "Approval: Project",
                environmentId: "env",
                threadId: "thread",
                deepLink: "/",
                phase: waiting.phase,
                updatedAt: waiting.updatedAt,
              },
            }
          : {}),
        createdAt: "1970-01-01T00:00:00.000Z",
        expiresAt: "1970-01-01T00:10:00.000Z",
        jobId: `job-retry-${kind}-${failure.type === "http" ? failure.status : failure.type}`,
      });
      const signed = signApnsDeliveryJob({
        secret: config.apnsDeliveryJobSigningSecret,
        payload,
      });
      const execute = (request: HttpClientRequest.HttpClientRequest) => {
        callCount += 1;
        if (callCount === 1) {
          if (failure.type === "transport") {
            return Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  cause: new Error("connection reset"),
                }),
              }),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ reason: failure.reason }, { status: failure.status }),
            ),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response("", { status: 200 })),
        );
      };

      return Effect.gen(function* () {
        const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
        const job = yield* signed;

        const firstExit = yield* Effect.exit(deliveries.processSignedJob(job));
        expect(Exit.isFailure(firstExit)).toBe(true);
        if (Exit.isFailure(firstExit)) {
          const failureError = firstExit.cause.reasons.find((reason) => reason._tag === "Fail");
          expect(failureError?.error._tag).toBe(expectedTag);
        }
        expect(attempts).toEqual([]);
        expect(markedDeliveries).toEqual([]);

        const secondResult = yield* deliveries.processSignedJob(job);
        expect(secondResult.ok).toBe(true);
        expect(secondResult.apnsStatus).toBe(200);
        expect(callCount).toBe(2);
        expect(attempts).toMatchObject([{ sourceJobId: payload.jobId, apnsStatus: 200 }]);
        expect(markedDeliveries).toHaveLength(kind === "live_activity_update" ? 1 : 0);

        const thirdResult = yield* deliveries.processSignedJob(job);
        expect(thirdResult.apnsReason).toBe("Duplicate APNs delivery job skipped.");
        expect(callCount).toBe(2);
      }).pipe(
        Effect.provide(
          layerFor({
            attempts,
            markedDeliveries,
            currentTargets: [{ ...target, push_token: "apns-device-token" }],
            currentActivityStates: [waiting],
            activityStates: [state],
            config: signingConfig,
            execute,
          }),
        ),
      );
    },
  );

  it.effect("releases the claim when listTargets fails after claiming so retries succeed", () => {
    const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
    let listTargetsCalls = 0;
    let apnsCalls = 0;
    const waiting = { ...state, phase: "waiting_for_approval" as const };
    const payload = makeApnsDeliveryJobPayload({
      kind: "push_notification",
      userId: target.user_id,
      deviceId: target.device_id,
      token: "apns-device-token",
      aggregate: null,
      notification: {
        title: "Thread",
        body: "Approval: Project",
        environmentId: "env",
        threadId: "thread",
        deepLink: "/",
        phase: waiting.phase,
        updatedAt: waiting.updatedAt,
      },
      createdAt: "1970-01-01T00:00:00.000Z",
      expiresAt: "1970-01-01T00:10:00.000Z",
      jobId: "job-list-targets-retry",
    });
    const signed = signApnsDeliveryJob({
      secret: config.apnsDeliveryJobSigningSecret,
      payload,
    });

    return Effect.gen(function* () {
      const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
      const job = yield* signed;

      const firstExit = yield* Effect.exit(deliveries.processSignedJob(job));
      expect(Exit.isFailure(firstExit)).toBe(true);
      expect(attempts).toEqual([]);
      expect(apnsCalls).toBe(0);

      yield* TestClock.adjust("30 seconds");
      const secondResult = yield* deliveries.processSignedJob(job);
      expect(secondResult.ok).toBe(true);
      expect(secondResult.apnsStatus).toBe(200);
      expect(apnsCalls).toBe(1);
    }).pipe(
      Effect.provide(
        layerFor({
          attempts,
          listTargets: ({ userId }) => {
            listTargetsCalls += 1;
            if (listTargetsCalls === 1) {
              return Effect.fail(
                new LiveActivities.LiveActivityTargetListPersistenceError({
                  userId,
                  cause: new Error("transient db error"),
                }),
              );
            }
            return Effect.succeed([{ ...target, push_token: "apns-device-token" }]);
          },
          currentActivityStates: [waiting],
          config: signingConfig,
          execute: (request) =>
            Effect.sync(() => {
              apnsCalls += 1;
              return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
            }),
        }),
      ),
    );
  });

  it.effect(
    "keeps sending a device's later jobs after one fails transiently and acks only those that succeed",
    () =>
      Effect.gen(function* () {
        const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
        const acked: Array<string> = [];
        const device = { ...target, push_token: "apns-device-token" };
        let apnsCalls = 0;
        const jobs = yield* Effect.forEach([0, 1], (i) =>
          signApnsDeliveryJob({
            secret: signingConfig.apnsDeliveryJobSigningSecret,
            payload: makeApnsDeliveryJobPayload({
              kind: "push_notification",
              userId: device.user_id,
              deviceId: device.device_id,
              token: device.push_token,
              aggregate: null,
              notification: {
                title: "Thread",
                body: "Done",
                environmentId: "env",
                threadId: `thread-${i}`,
                deepLink: "/",
              },
              createdAt: "1970-01-01T00:00:00.000Z",
              expiresAt: "1970-01-01T00:10:00.000Z",
              jobId: `job-batch-${i}`,
            }),
          }),
        );

        const exit = yield* Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (deliveries) =>
          Effect.exit(
            deliveries.processBatch(
              Stream.fromIterable(
                jobs.map((body) => ({
                  body,
                  ack: () => {
                    acked.push(body.payload.jobId);
                  },
                })),
              ),
            ),
          ),
        ).pipe(
          Effect.provide(
            layerFor({
              attempts,
              currentTargets: [device],
              config: signingConfig,
              execute: (request) =>
                Effect.sync(() =>
                  HttpClientResponse.fromWeb(
                    request,
                    (apnsCalls += 1) === 1
                      ? Response.json({ reason: "ServiceUnavailable" }, { status: 503 })
                      : new Response("", { status: 200 }),
                  ),
                ),
            }),
          ),
        );

        expect(Exit.isFailure(exit)).toBe(true);
        expect(acked).toEqual(["job-batch-1"]);
        expect(attempts).toMatchObject([{ sourceJobId: "job-batch-1", apnsStatus: 200 }]);
      }).pipe(Effect.provide(NodeCryptoLayer.layerMac)),
  );
  it.effect("skips a retried Live Activity snapshot once a later-queued one reached the card", () =>
    Effect.gen(function* () {
      const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
      const markedDeliveries: Array<
        Parameters<LiveActivities.LiveActivities["Service"]["markDelivery"]>[0]
      > = [];
      const acked: Array<string> = [];
      let apnsCalls = 0;
      const waitingB: RelayAgentActivityState = {
        ...state,
        threadId: "thread-b" as RelayAgentActivityState["threadId"],
        phase: "waiting_for_approval",
        updatedAt: "1970-01-01T00:00:01.000Z",
      };
      const aggregateAB: RelayAgentActivityAggregateState = {
        ...aggregate,
        activeCount: 2,
        updatedAt: waitingB.updatedAt,
        activities: [
          ...aggregate.activities,
          {
            ...aggregate.activities[0]!,
            threadId: waitingB.threadId,
            phase: waitingB.phase,
            status: "Needs approval",
            updatedAt: waitingB.updatedAt,
          },
        ],
      };
      yield* TestClock.adjust("2 seconds");
      const jobs = yield* Effect.forEach(
        // Same-millisecond queue timestamps prove supersession does not rely on createdAt ordering.
        [aggregate, aggregateAB],
        (snapshot, i) =>
          signApnsDeliveryJob({
            secret: signingConfig.apnsDeliveryJobSigningSecret,
            payload: makeApnsDeliveryJobPayload({
              kind: "live_activity_update",
              userId: target.user_id,
              deviceId: target.device_id,
              token: "activity-token",
              aggregate: snapshot,
              createdAt: "1970-01-01T00:00:00.000Z",
              expiresAt: "1970-01-01T00:10:00.000Z",
              jobId: `job-snapshot-${i}`,
            }),
          }),
      );
      const runBatch = (bodies: ReadonlyArray<SignedApnsDeliveryJob>) =>
        Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (deliveries) =>
          Effect.exit(
            deliveries.processBatch(
              Stream.fromIterable(
                bodies.map((body) => ({ body, ack: () => acked.push(body.payload.jobId) })),
              ),
            ),
          ),
        );

      let currentStates: ReadonlyArray<RelayAgentActivityState> = [state];
      const layer = layerFor({
        attempts,
        markedDeliveries,
        listActivityStates: () => Effect.succeed(currentStates),
        listTargets: () => {
          const last = markedDeliveries.at(-1);
          return Effect.succeed([
            last
              ? {
                  ...target,
                  last_aggregate_json: JSON.stringify(last.aggregate),
                  last_live_activity_delivery_at: last.deliveredAt,
                }
              : target,
          ]);
        },
        config: signingConfig,
        execute: (request) =>
          Effect.sync(() => {
            apnsCalls += 1;
            if (apnsCalls === 1) {
              currentStates = [state, waitingB];
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ reason: "ServiceUnavailable" }, { status: 503 }),
              );
            }
            return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
          }),
      });

      const first = yield* runBatch(jobs).pipe(Effect.provide(layer));
      expect(Exit.isFailure(first)).toBe(true);
      expect(acked).toEqual(["job-snapshot-1"]);

      yield* TestClock.adjust("30 seconds");
      const retry = yield* runBatch([jobs[0]!]).pipe(Effect.provide(layer));
      expect(Exit.isSuccess(retry)).toBe(true);
      expect(acked).toEqual(["job-snapshot-1", "job-snapshot-0"]);
      expect(apnsCalls).toBe(2);
      expect(markedDeliveries.map((delivery) => delivery.aggregate)).toEqual([aggregateAB]);
      // deliveredAt remains the actual delivery time so the 15s update throttle stays accurate.
      expect(markedDeliveries[0]?.deliveredAt).toBe("1970-01-01T00:00:02.000Z");
    }).pipe(Effect.provide(NodeCryptoLayer.layerMac)),
  );
});

describe("live activity alert decisions", () => {
  const preferences = {
    liveActivitiesEnabled: true,
    notificationsEnabled: true,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
  };

  const attentionRow = {
    ...aggregate.activities[0]!,
    threadId: "thread-2" as RelayAgentActivityState["threadId"],
    threadTitle: "Blocked thread",
    phase: "waiting_for_approval" as const,
    status: "Approval",
  };

  it("alerts when a thread newly enters an attention phase", () => {
    const alert = AgentActivityAlerts.alertForAttentionTransition({
      previousAggregate: aggregate,
      nextAggregate: {
        ...aggregate,
        activeCount: 2,
        activities: [...aggregate.activities, attentionRow],
      },
      preferences,
    });
    expect(alert).toEqual({ title: "Blocked thread", body: "Approval: Project" });
  });

  it("stays silent without a delivered baseline so replays cannot buzz", () => {
    expect(
      AgentActivityAlerts.alertForAttentionTransition({
        previousAggregate: null,
        nextAggregate: { ...aggregate, activities: [attentionRow] },
        preferences,
      }),
    ).toBeNull();
  });

  it("alerts when a previously active thread finishes mid-flight", () => {
    const doneRow = {
      ...aggregate.activities[0]!,
      phase: "completed" as const,
      status: "Done",
    };
    const next = {
      ...aggregate,
      activeCount: 0,
      activities: [attentionRow, doneRow],
    };
    expect(
      AgentActivityAlerts.alertForNewlyTerminal({
        previousAggregate: aggregate,
        nextAggregate: next,
        preferences,
        nowMs: 0,
      }),
    ).toEqual({ title: "Thread", body: "Done: Project" });
    expect(
      AgentActivityAlerts.alertForNewlyTerminal({
        previousAggregate: aggregate,
        nextAggregate: next,
        preferences: { ...preferences, notifyOnCompletion: false },
        nowMs: 0,
      }),
    ).toBeNull();
    expect(
      AgentActivityAlerts.alertForNewlyTerminal({
        previousAggregate: null,
        nextAggregate: next,
        preferences,
        nowMs: 0,
      }),
    ).toBeNull();
    expect(
      AgentActivityAlerts.alertForNewlyTerminal({
        previousAggregate: next,
        nextAggregate: next,
        preferences,
        nowMs: 0,
      }),
    ).toBeNull();
    expect(
      AgentActivityAlerts.alertForNewlyTerminal({
        previousAggregate: { ...aggregate, activities: [attentionRow] },
        nextAggregate: next,
        preferences,
        nowMs: 0,
      }),
    ).toBeNull();
  });
});

describe("fast completion delivery", () => {
  it.effect("keeps a completion alert when work finishes before running delivery", () => {
    const queuedJobs: SignedApnsDeliveryJob[] = [];
    const old = {
      ...aggregate,
      activeCount: 0,
      activities: [
        {
          ...aggregate.activities[0]!,
          threadId: "old" as RelayAgentActivityState["threadId"],
          phase: "completed" as const,
        },
      ],
    };
    const device = { ...target, last_aggregate_json: JSON.stringify(old) };
    const done = {
      ...aggregate,
      activeCount: 0,
      activities: [{ ...aggregate.activities[0]!, phase: "completed" as const }],
    };
    return Effect.gen(function* () {
      const d = yield* ApnsDeliveries.ApnsDeliveries;
      yield* d.sendForTarget({ target: device, aggregate, nowMs: 0 });
      yield* d.sendForTarget({ target: device, aggregate: done, nowMs: 0 });
      expect(
        queuedJobs.some((x) => x.payload.alert !== null && x.payload.alert !== undefined),
      ).toBe(true);
    }).pipe(Effect.provide(layerFor({ attempts: [], queuedJobs, currentTargets: [device] })));
  });
  it.effect("replays a newly visible completion without alerting", () => {
    const queuedJobs: SignedApnsDeliveryJob[] = [];
    const done = {
      ...aggregate,
      activeCount: 0,
      activities: [{ ...aggregate.activities[0]!, phase: "completed" as const }],
    };
    const previous = {
      ...aggregate,
      activities: [
        { ...aggregate.activities[0]!, threadId: "other" as RelayAgentActivityState["threadId"] },
      ],
    };
    const device = { ...target, last_aggregate_json: JSON.stringify(previous) };
    return Effect.gen(function* () {
      const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
      yield* deliveries.sendForTarget({
        target: device,
        aggregate: done,
        nowMs: 0,
        replay: true,
      });
      expect(queuedJobs).toHaveLength(1);
      expect(queuedJobs[0]?.payload.alert).toBeUndefined();
    }).pipe(Effect.provide(layerFor({ attempts: [], queuedJobs })));
  });
});

describe("signed APNs registration metadata", () => {
  it.effect.each(
    (["live_activity_update", "push_notification"] as const).flatMap((kind) =>
      (["bundle", "environment", "legacy"] as const).map((changed) => ({ kind, changed })),
    ),
  )("routes $kind using current registration with $changed job metadata", ({ kind, changed }) => {
    const attempts: DeliveryAttempts.DeliveryAttemptInput[] = [];
    const requests: HttpClientRequest.HttpClientRequest[] = [];
    const payload = makeApnsDeliveryJobPayload({
      kind,
      userId: target.user_id,
      deviceId: target.device_id,
      token: "unchanged-token",
      ...(changed === "legacy"
        ? {}
        : { bundleId: "com.t3tools.t3code.dev", apsEnvironment: "sandbox" as const }),
      aggregate: kind === "live_activity_update" ? aggregate : null,
      ...(kind === "push_notification"
        ? {
            notification: {
              title: "Thread",
              body: "Input: Project",
              environmentId: "env",
              threadId: "thread",
              deepLink: "/",
            },
          }
        : {}),
      createdAt: "1970-01-01T00:00:00.000Z",
      expiresAt: "1970-01-01T00:10:00.000Z",
      jobId: `metadata-${kind}-${changed}`,
    });
    const signed = signApnsDeliveryJob({
      secret: config.apnsDeliveryJobSigningSecret,
      payload,
    });
    return Effect.gen(function* () {
      const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
      const result = yield* deliveries.processSignedJob(yield* signed);
      expect(result.ok).toBe(true);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.url).toBe(
        `${changed === "environment" ? "https://api.push.apple.com" : "https://api.sandbox.push.apple.com"}/3/device/unchanged-token`,
      );
      expect(requests[0]?.headers["apns-topic"]).toBe(
        `${changed === "bundle" ? "com.t3tools.t3code.preview" : "com.t3tools.t3code.dev"}${kind === "live_activity_update" ? ".push-type.liveactivity" : ""}`,
      );
    }).pipe(
      Effect.provide(
        layerFor({
          attempts,
          config: signingConfig,
          currentTargets: [
            {
              ...target,
              push_token: "unchanged-token",
              activity_push_token: "unchanged-token",
              bundle_id:
                changed === "bundle" ? "com.t3tools.t3code.preview" : "com.t3tools.t3code.dev",
              aps_environment: changed === "environment" ? "production" : "sandbox",
            },
          ],
          execute: (request) =>
            Effect.sync(() => {
              requests.push(request);
              return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
            }),
        }),
      ),
    );
  });
});
