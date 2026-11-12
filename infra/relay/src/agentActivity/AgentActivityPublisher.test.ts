import { makeAggregateState } from "./agentActivityAggregate.ts";
import * as AgentWidgetRefresh from "./AgentWidgetRefresh.ts";
import type { RelayAgentActivityState, RelayDeliveryResult } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import { FetchHttpClient } from "effect/http";

import * as RelayConfiguration from "../Config.ts";
import * as ApnsClient from "./ApnsClient.ts";
import * as ApnsProviderTokens from "./ApnsProviderTokens.ts";
import * as ApnsDeliveryQueue from "./ApnsDeliveryQueue.ts";
import * as DeliveryAttempts from "./DeliveryAttempts.ts";
import type { SignedApnsDeliveryJob } from "./apnsDeliveryJobs.ts";

import * as AgentActivityRows from "./AgentActivityRows.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as LiveActivities from "./LiveActivities.ts";
import * as AgentActivityPublisher from "./AgentActivityPublisher.ts";
import * as FcmDeliveries from "./FcmDeliveries.ts";
import * as ApnsDeliveries from "./ApnsDeliveries.ts";

const layerPublisher = AgentActivityPublisher.layer.pipe(
  Layer.provide(
    Layer.succeed(AgentWidgetRefresh.AgentWidgetRefresh, {
      revoke: () => Effect.void,
      refresh: () => Effect.succeed({ aggregate: null }),
      notify: () => Effect.succeed([]),
      process: (job) =>
        Effect.succeed({
          deviceId: job.target.deviceId,
          kind: "widget_refresh",
          ok: true,
          apnsStatus: null,
          apnsReason: null,
          apnsId: null,
        }),
    }),
  ),
  Layer.provide(
    Layer.succeed(FcmDeliveries.FcmDeliveries, {
      enqueue: () => Effect.succeed(null),
      process: () => Effect.void,
    }),
  ),
);

const state: RelayAgentActivityState = {
  environmentId: "env" as RelayAgentActivityState["environmentId"],
  threadId: "thread" as RelayAgentActivityState["threadId"],
  projectTitle: "Project",
  threadTitle: "Thread",
  modelTitle: "gpt-5.4",
  phase: "running",
  headline: "Running",
  updatedAt: "1970-01-01T00:00:00.000Z",
  deepLink: "/threads/env/thread",
};

function target(deviceId: string): LiveActivities.TargetRow {
  return {
    user_id: "dev:julius",
    device_id: deviceId,
    platform: "ios",
    ios_major_version: 18,
    app_version: "1.0.0",
    bundle_id: null,
    aps_environment: null,
    push_token: null,
    push_to_start_token: "start-token",
    preferences_json: "{}",
    activity_push_token: null,
    remote_start_queued_at: null,
    remote_started_at: null,
    ended_at: null,
    last_aggregate_json: null,
    last_live_activity_delivery_at: null,
  };
}

function makeLiveActivities(
  overrides: Partial<LiveActivities.LiveActivities["Service"]> = {},
): LiveActivities.LiveActivities["Service"] {
  return {
    register: () => Effect.void,
    listTargets: () => Effect.succeed([]),
    listIdleArmedTargets: () => Effect.succeed([]),
    markDelivery: () => Effect.void,

    invalidateDeliveryToken: () => Effect.void,
    ...overrides,
  };
}

function makeAgentActivityRows(
  overrides: Partial<AgentActivityRows.AgentActivityRows["Service"]> = {},
): AgentActivityRows.AgentActivityRows["Service"] {
  return {
    upsert: () => Effect.succeed(true),
    acknowledgeDelivery: () => Effect.void,
    remove: () => Effect.void,
    pruneTerminal: () => Effect.void,
    listForUser: () => Effect.succeed([state]),
    getForUserThread: () => Effect.succeed(state),
    ...overrides,
  };
}

function makeEnvironmentLinks(
  overrides: Partial<EnvironmentLinks.EnvironmentLinks["Service"]> = {},
): EnvironmentLinks.EnvironmentLinks["Service"] {
  return {
    upsert: () => Effect.void,
    listDeliveryUsersForEnvironment: () =>
      Effect.succeed([
        {
          userId: "dev:julius",
          notificationsEnabled: true,
          liveActivitiesEnabled: true,
        },
      ]),
    listForUser: () => Effect.succeed([]),
    getForUser: () => Effect.succeed(null),
    findActiveManagedForEnvironment: () => Effect.succeed([]),
    updateLiveActivityPreference: () => Effect.die("unexpected Live Activity preference update"),
    setHoldWebhooksWhileOffline: () => Effect.void,
    revokeForUser: () => Effect.succeed(false),
    ...overrides,
  };
}

function makeApnsDeliveries(
  overrides: Partial<ApnsDeliveries.ApnsDeliveries["Service"]> = {},
): ApnsDeliveries.ApnsDeliveries["Service"] {
  return {
    processBatch: () => Effect.void,
    sendForTarget: () => Effect.succeed(null),
    sendLiveActivity: () =>
      Effect.succeed({
        deviceId: "device",
        kind: "live_activity_start",
        ok: true,
        apnsStatus: 200,
        apnsReason: null,
        apnsId: "apns-id",
      }),
    sendPushNotification: () =>
      Effect.succeed({
        deviceId: "device",
        kind: "push_notification",
        ok: true,
        apnsStatus: 200,
        apnsReason: null,
        apnsId: "apns-id",
      }),
    processSignedJob: () =>
      Effect.succeed({
        deviceId: "device",
        kind: "live_activity_start",
        ok: true,
        apnsStatus: 200,
        apnsReason: null,
        apnsId: "apns-id",
      }),
    ...overrides,
  };
}

describe("AgentActivityPublisher", () => {
  it.effect("repaints backfilled inbox rows without a notification", () => {
    const replays: boolean[] = [];
    const widgetUsers: string[] = [];
    let changed = true;
    let failWidget = true;
    let failFcm = true;
    let configuredFcm = false;
    return Effect.gen(function* () {
      const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
      const publish = publisher.publish({
        environmentId: state.environmentId,
        environmentPublicKey: "key",
        threadId: state.threadId,
        state: { ...state, phase: "completed", retained: true },
        replay: true,
      });
      expect((yield* Effect.flip(publish))._tag).toBe("WidgetRefreshPersistenceError");
      failWidget = false;
      expect((yield* Effect.flip(publish))._tag).toBe("FcmDeliveryError");
      expect(changed).toBe(true);
      failFcm = false;
      yield* publish;
      expect(changed).toBe(true);
      configuredFcm = true;
      yield* publish;
      expect(widgetUsers).toEqual(["dev:julius", "dev:julius", "dev:julius"]);
      changed = false;
      yield* publish;
      expect(widgetUsers).toEqual(["dev:julius", "dev:julius", "dev:julius"]);
      changed = true;
      yield* publish;
      expect(widgetUsers).toEqual(["dev:julius", "dev:julius", "dev:julius", "dev:julius"]);
      expect(replays).toEqual([true, true, true, true]);
    }).pipe(
      Effect.provide(
        AgentActivityPublisher.layer.pipe(
          Layer.provide(
            Layer.succeed(AgentWidgetRefresh.AgentWidgetRefresh, {
              revoke: () => Effect.void,
              refresh: () => Effect.succeed({ aggregate: null }),
              process: () => Effect.die("unused widget job"),
              notify: ({ userId }) =>
                Effect.suspend(() =>
                  failWidget
                    ? Effect.fail(
                        new AgentWidgetRefresh.WidgetRefreshPersistenceError({
                          stage: "test",
                          cause: "queue unavailable",
                        }),
                      )
                    : Effect.sync(() => {
                        widgetUsers.push(userId);
                        return [];
                      }),
                ),
            }),
          ),
          Layer.provide(
            Layer.succeed(FcmDeliveries.FcmDeliveries, {
              enqueue: (input) =>
                Effect.suspend(() => {
                  replays.push(input.replay === true);
                  return failFcm
                    ? Effect.fail(
                        new FcmDeliveries.FcmDeliveryError({
                          operation: "enqueue",
                          cause: "queue unavailable",
                        }),
                      )
                    : Effect.succeed(
                        configuredFcm
                          ? null
                          : {
                              deviceId: "android",
                              kind: "push_notification" as const,
                              ok: false,
                              apnsStatus: null,
                              apnsReason: null,
                              apnsId: null,
                            },
                      );
                }),
              process: () => Effect.void,
            }),
          ),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(
                AgentActivityRows.AgentActivityRows,
                makeAgentActivityRows({
                  upsert: () => Effect.sync(() => changed),
                  acknowledgeDelivery: () =>
                    Effect.sync(() => {
                      changed = false;
                    }),
                }),
              ),
              Layer.succeed(EnvironmentLinks.EnvironmentLinks, makeEnvironmentLinks()),
              Layer.succeed(
                LiveActivities.LiveActivities,
                makeLiveActivities({
                  listTargets: () =>
                    Effect.succeed([{ ...target("android"), platform: "android" }]),
                }),
              ),
              Layer.succeed(
                ApnsDeliveries.ApnsDeliveries,
                makeApnsDeliveries({
                  sendForTarget: (input) =>
                    Effect.sync(() => {
                      replays.push(input.replay === true);
                      return null;
                    }),
                  sendPushNotificationForTarget: () => Effect.die("Backfill must not notify"),
                }),
              ),
            ),
          ),
        ),
      ),
    );
  });
  it.effect.each([true, false])(
    "enqueues the widget refresh independently of notification delivery: enabled=%s",
    (enabled) => {
      const widgetUsers: string[] = [];
      const android = {
        ...target("android"),
        platform: "android" as const,
        ios_major_version: null,
      };
      return Effect.gen(function* () {
        const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
        const publish = publisher.publish({
          environmentId: state.environmentId,
          environmentPublicKey: "key",
          threadId: state.threadId,
          state,
        });
        if (enabled) {
          const error = yield* Effect.flip(publish);
          expect(error._tag).toBe("FcmDeliveryError");
        } else {
          expect(yield* publish).toMatchObject({ ok: true });
        }
        expect(widgetUsers).toEqual([android.user_id]);
      }).pipe(
        Effect.provide(
          AgentActivityPublisher.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(AgentActivityRows.AgentActivityRows, makeAgentActivityRows()),
                Layer.succeed(
                  EnvironmentLinks.EnvironmentLinks,
                  makeEnvironmentLinks({
                    listDeliveryUsersForEnvironment: ({ includeDisabled }) =>
                      Effect.succeed(
                        includeDisabled
                          ? [
                              {
                                userId: android.user_id,
                                notificationsEnabled: enabled,
                                liveActivitiesEnabled: enabled,
                              },
                            ]
                          : [],
                      ),
                  }),
                ),
                Layer.succeed(
                  LiveActivities.LiveActivities,
                  makeLiveActivities({ listTargets: () => Effect.succeed([android]) }),
                ),
                Layer.succeed(ApnsDeliveries.ApnsDeliveries, makeApnsDeliveries()),
                Layer.succeed(FcmDeliveries.FcmDeliveries, {
                  enqueue: () =>
                    Effect.fail(
                      new FcmDeliveries.FcmDeliveryError({
                        operation: "enqueue",
                        cause: "test failure",
                      }),
                    ),
                  process: () => Effect.void,
                }),
                Layer.succeed(AgentWidgetRefresh.AgentWidgetRefresh, {
                  revoke: () => Effect.void,
                  refresh: () => Effect.succeed({ aggregate: null }),
                  notify: ({ userId }) =>
                    Effect.sync(() => {
                      widgetUsers.push(userId);
                      return [];
                    }),
                  process: () => Effect.die("unused"),
                }),
              ),
            ),
          ),
        ),
      );
    },
  );
  it.effect("routes Android publication and registration replay to FCM alongside iOS", () => {
    const android = { ...target("android"), platform: "android" as const, ios_major_version: null };
    const ios = target("ios");
    const fcmCalls: Array<Parameters<FcmDeliveries.FcmDeliveries["Service"]["enqueue"]>[0]> = [];
    const appleDevices: string[] = [];
    return Effect.gen(function* () {
      const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
      yield* publisher.publish({
        environmentId: state.environmentId,
        environmentPublicKey: "key",
        threadId: state.threadId,
        state,
      });
      yield* publisher.replayForLiveActivityRegistration({
        userId: android.user_id,
        deviceId: android.device_id,
      });
      expect(fcmCalls).toEqual([
        { target: android, state, replay: false },
        { target: android, state: null, replay: true },
      ]);
      expect(appleDevices).toEqual(["ios"]);
    }).pipe(
      Effect.provide(
        AgentActivityPublisher.layer.pipe(
          Layer.provide(
            Layer.succeed(AgentWidgetRefresh.AgentWidgetRefresh, {
              revoke: () => Effect.void,
              refresh: () => Effect.succeed({ aggregate: null }),
              notify: () => Effect.succeed([]),
              process: (job) =>
                Effect.succeed({
                  deviceId: job.target.deviceId,
                  kind: "widget_refresh",
                  ok: true,
                  apnsStatus: null,
                  apnsReason: null,
                  apnsId: null,
                }),
            }),
          ),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AgentActivityRows.AgentActivityRows, makeAgentActivityRows()),
              Layer.succeed(EnvironmentLinks.EnvironmentLinks, makeEnvironmentLinks()),
              Layer.succeed(
                LiveActivities.LiveActivities,
                makeLiveActivities({ listTargets: () => Effect.succeed([android, ios]) }),
              ),
              Layer.succeed(
                ApnsDeliveries.ApnsDeliveries,
                makeApnsDeliveries({
                  sendForTarget: (input) =>
                    Effect.sync(() => {
                      appleDevices.push(input.target.device_id);
                      return null;
                    }),
                }),
              ),
              Layer.succeed(FcmDeliveries.FcmDeliveries, {
                enqueue: (input) =>
                  Effect.sync(() => {
                    fcmCalls.push(input);
                    return null;
                  }),
                process: () => Effect.void,
              }),
            ),
          ),
        ),
      ),
    );
  });

  it.effect.each([
    {
      name: "skips the activity query without a running iOS Live Activity",
      activityToken: null,
      listCalls: 0,
    },
    {
      name: "aggregates activity for a running iOS Live Activity",
      activityToken: "activity-token",
      listCalls: 1,
    },
  ])("$name", ({ activityToken, listCalls }) => {
    const android = { ...target("android"), platform: "android" as const, ios_major_version: null };
    const ios = { ...target("ios"), activity_push_token: activityToken };
    let listed = 0;
    const hasAggregate: boolean[] = [];
    return Effect.gen(function* () {
      const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
      yield* publisher.publish({
        environmentId: state.environmentId,
        environmentPublicKey: "key",
        threadId: state.threadId,
        state,
      });
      expect(listed).toBe(listCalls);
      expect(hasAggregate).toEqual([listCalls > 0]);
    }).pipe(
      Effect.provide(
        AgentActivityPublisher.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(
                AgentActivityRows.AgentActivityRows,
                makeAgentActivityRows({
                  listForUser: () =>
                    Effect.sync(() => {
                      listed += 1;
                      return [state];
                    }),
                }),
              ),
              Layer.succeed(EnvironmentLinks.EnvironmentLinks, makeEnvironmentLinks()),
              Layer.succeed(
                LiveActivities.LiveActivities,
                makeLiveActivities({ listTargets: () => Effect.succeed([android, ios]) }),
              ),
              Layer.succeed(
                ApnsDeliveries.ApnsDeliveries,
                makeApnsDeliveries({
                  sendForTarget: (input) =>
                    Effect.sync(() => {
                      hasAggregate.push(input.aggregate !== null);
                      return null;
                    }),
                }),
              ),
              Layer.succeed(FcmDeliveries.FcmDeliveries, {
                enqueue: () => Effect.succeed(null),
                process: () => Effect.void,
              }),
            ),
          ),
        ),
      ),
    );
  });

  it.effect("replays the latest aggregate when a Live Activity token registers", () => {
    const registeredTarget: LiveActivities.TargetRow = {
      ...target("device-1"),
      push_to_start_token: null,
      activity_push_token: "activity-token",
      remote_start_queued_at: null,
      remote_started_at: "1970-01-01T00:00:01.000Z",
    };
    const sent: Array<Parameters<ApnsDeliveries.ApnsDeliveries["Service"]["sendForTarget"]>[0]> =
      [];
    const deliveryResult: RelayDeliveryResult = {
      deviceId: "device-1",
      kind: "live_activity_update",
      ok: true,
      apnsStatus: null,
      apnsReason: null,
      apnsId: "queued",
    };

    return Effect.gen(function* () {
      const result = yield* Effect.gen(function* () {
        const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
        return yield* publisher.replayForLiveActivityRegistration({
          userId: "dev:julius",
          deviceId: "device-1",
        });
      }).pipe(
        Effect.provide(
          layerPublisher.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(AgentActivityRows.AgentActivityRows, makeAgentActivityRows()),
                Layer.succeed(EnvironmentLinks.EnvironmentLinks, makeEnvironmentLinks()),
                Layer.succeed(
                  LiveActivities.LiveActivities,
                  makeLiveActivities({
                    listTargets: () => Effect.succeed([registeredTarget, target("device-2")]),
                  }),
                ),
                Layer.succeed(
                  ApnsDeliveries.ApnsDeliveries,
                  makeApnsDeliveries({
                    sendForTarget: (input) =>
                      Effect.sync(() => {
                        sent.push(input);
                        return deliveryResult;
                      }),
                  }),
                ),
              ),
            ),
          ),
        ),
      );

      expect(result).toEqual(deliveryResult);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.target.device_id).toBe("device-1");
      expect(sent[0]?.aggregate).toMatchObject({
        activeCount: 1,
        activities: [
          {
            environmentId: state.environmentId,
            threadId: state.threadId,
            status: "Working",
          },
        ],
      });
    });
  });

  it.effect.each([
    { phase: "waiting_for_input", pushToStartToken: null, body: "Input: Project" },
    { phase: "waiting_for_approval", pushToStartToken: "start-token", body: "Approval: Project" },
  ] as const)(
    "queues $phase notifications for notification-only links and respects link opt-out",
    ({ phase, pushToStartToken, body }) => {
      const publishedState: RelayAgentActivityState = { ...state, phase };
      const queuedJobs: Array<SignedApnsDeliveryJob> = [];
      let notificationsEnabled = true;
      let liveActivitiesEnabled = false;
      const dependencies = Layer.mergeAll(
        Layer.succeed(
          AgentActivityRows.AgentActivityRows,
          makeAgentActivityRows({
            listForUser: () =>
              liveActivitiesEnabled
                ? Effect.succeed([publishedState])
                : Effect.die("Notification-only delivery must not read rows"),
          }),
        ),
        Layer.succeed(
          EnvironmentLinks.EnvironmentLinks,
          makeEnvironmentLinks({
            listDeliveryUsersForEnvironment: () =>
              Effect.succeed([
                { userId: "dev:julius", notificationsEnabled, liveActivitiesEnabled },
              ]),
          }),
        ),
        Layer.succeed(
          LiveActivities.LiveActivities,
          makeLiveActivities({
            listTargets: () =>
              Effect.succeed([
                {
                  ...target("device-1"),
                  push_token: "apns-device-token",
                  push_to_start_token: pushToStartToken,
                  preferences_json: JSON.stringify({
                    liveActivitiesEnabled: true,
                    notificationsEnabled: true,
                    notifyOnApproval: true,
                    notifyOnInput: true,
                    notifyOnCompletion: true,
                    notifyOnFailure: true,
                  }),
                },
              ]),
          }),
        ),
        Layer.succeed(ApnsDeliveryQueue.ApnsDeliveryQueueSender, {
          send: (job) =>
            Effect.sync(() => {
              queuedJobs.push(job);
            }),
        }),
        Layer.succeed(DeliveryAttempts.DeliveryAttempts, {
          pruneExpired: Effect.succeed(0),
          claimSourceJob: () => Effect.succeed("claimed" as const),
          completeSourceJob: () => Effect.void,
        }),
        RelayConfiguration.layer({
          relayIssuer: "https://relay.example.test",
          apns: {
            environment: "sandbox",
            teamId: "team-id",
            keyId: "key-id",
            privateKey: Redacted.make("unused-key"),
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
        }),
      );
      const deliveriesLayer = ApnsDeliveries.layer.pipe(
        Layer.provide(NodeCryptoLayer.layerMac),
        Layer.provide(
          ApnsClient.layer.pipe(
            Layer.provide(ApnsProviderTokens.layer),
            Layer.provide(FetchHttpClient.layer),
          ),
        ),
        Layer.provide(ApnsDeliveryQueue.layer.pipe(Layer.provide(NodeCryptoLayer.layer))),
      );

      return Effect.gen(function* () {
        const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
        const publish = () =>
          publisher.publish({
            environmentId: state.environmentId,
            environmentPublicKey: "environment-public-key",
            threadId: state.threadId,
            state: publishedState,
          });
        expect((yield* publish()).deliveries).toMatchObject([
          { deviceId: "device-1", kind: "push_notification", queued: true },
        ]);
        expect(queuedJobs.map((job) => job.payload)).toMatchObject([
          { kind: "push_notification", notification: { body, threadId: state.threadId } },
        ]);

        notificationsEnabled = false;
        liveActivitiesEnabled = true;
        expect((yield* publish()).deliveries).toEqual([]);
        expect(queuedJobs).toHaveLength(1);
      }).pipe(
        Effect.provide(
          layerPublisher.pipe(Layer.provide(deliveriesLayer), Layer.provide(dependencies)),
        ),
      );
    },
  );
});

describe("isExpiredAgentActivityState", () => {
  it("treats rows with unparseable timestamps as expired", () => {
    expect(
      AgentActivityPublisher.isExpiredAgentActivityState({ ...state, updatedAt: "not-a-date" }, 0),
    ).toBe(true);
  });
});

describe("makeAggregateState", () => {
  const hourMs = 60 * 60 * 1_000;

  it("drops expired rows from the aggregate", () => {
    const fresh: RelayAgentActivityState = {
      ...state,
      threadId: "thread-fresh" as RelayAgentActivityState["threadId"],
      updatedAt: "1970-01-01T03:00:00.000Z",
    };
    const aggregate = makeAggregateState({
      activeStates: [state, fresh],
      terminalState: null,
      nowMs: 3 * hourMs,
    });

    expect(aggregate?.activeCount).toBe(1);
    expect(aggregate?.activities).toMatchObject([{ threadId: "thread-fresh" }]);
  });

  it("returns null when every row has expired and nothing terminal remains", () => {
    expect(
      makeAggregateState({
        activeStates: [state],
        terminalState: null,
        nowMs: 3 * hourMs,
      }),
    ).toBeNull();
  });

  it("still reports the terminal state when active rows have expired", () => {
    const terminalState: RelayAgentActivityState = {
      ...state,
      phase: "completed",
      updatedAt: "1970-01-01T03:00:00.000Z",
    };
    const aggregate = makeAggregateState({
      activeStates: [state],
      terminalState,
      nowMs: 3 * hourMs,
    });

    expect(aggregate?.activeCount).toBe(0);
    expect(aggregate?.activities).toMatchObject([{ phase: "completed" }]);
  });

  it("keeps a recently finished thread visible as Done beside active agents", () => {
    const active: RelayAgentActivityState = {
      ...state,
      threadId: "thread-active" as RelayAgentActivityState["threadId"],
      updatedAt: "1970-01-01T00:58:00.000Z",
    };
    const justCompleted: RelayAgentActivityState = {
      ...state,
      threadId: "thread-done" as RelayAgentActivityState["threadId"],
      phase: "completed",
      updatedAt: "1970-01-01T00:59:00.000Z",
    };
    const aggregate = makeAggregateState({
      activeStates: [active, justCompleted],
      terminalState: null,
      nowMs: hourMs,
    });

    expect(aggregate?.activeCount).toBe(1);
    expect(aggregate?.subtitle).toBe("Agent work in progress");
    expect(aggregate?.activities).toMatchObject([
      { threadId: "thread-active", phase: "running" },
      { threadId: "thread-done", phase: "completed", status: "Done" },
    ]);
    expect(aggregate?.updatedAt).toBe("1970-01-01T00:59:00.000Z");
  });

  it("keeps showing recently finished work when nothing is active", () => {
    const lingeringCompleted: RelayAgentActivityState = {
      ...state,
      phase: "completed",
      updatedAt: "1970-01-01T00:59:00.000Z",
    };
    const aggregate = makeAggregateState({
      activeStates: [lingeringCompleted],
      terminalState: null,
      nowMs: hourMs,
    });

    expect(aggregate).toMatchObject({
      activeCount: 0,
      subtitle: "Agent work completed",
      activities: [{ phase: "completed", status: "Done" }],
    });
    expect(
      makeAggregateState({
        activeStates: [{ ...lingeringCompleted, updatedAt: "1970-01-01T00:44:00.000Z" }],
        terminalState: null,
        nowMs: hourMs,
      }),
    ).toBeNull();
  });

  it("keeps older inbox completions and exact counts beyond the row cap", () => {
    const oldRows = Array.from({ length: 8 }, (_, index): RelayAgentActivityState => ({
      ...state,
      threadId: `old-${index}` as RelayAgentActivityState["threadId"],
      phase: "completed",
      retained: true,
    }));
    const aggregate = makeAggregateState({
      activeStates: [
        { ...state, updatedAt: "1970-01-02T00:00:00.000Z" },
        {
          ...state,
          threadId: "input" as RelayAgentActivityState["threadId"],
          phase: "waiting_for_input",
          updatedAt: "1970-01-02T00:00:00.000Z",
        },
        ...oldRows,
      ],
      terminalState: null,
      nowMs: 24 * hourMs,
    });
    expect(aggregate).toMatchObject({
      activeCount: 2,
      workingCount: 1,
      attentionCount: 1,
      totalCount: 10,
    });
    expect(aggregate?.activities).toHaveLength(5);
    expect(aggregate?.activities.map((row) => row.phase)).toEqual([
      "waiting_for_input",
      "running",
      "completed",
      "completed",
      "completed",
    ]);
  });

  it("gives active agents the display slots before finished ones", () => {
    const mkActive = (id: string): RelayAgentActivityState => ({
      ...state,
      threadId: id as RelayAgentActivityState["threadId"],
      updatedAt: "1970-01-01T00:58:00.000Z",
    });
    const justCompleted: RelayAgentActivityState = {
      ...state,
      threadId: "thread-done" as RelayAgentActivityState["threadId"],
      phase: "completed",
      updatedAt: "1970-01-01T00:59:00.000Z",
    };
    const aggregate = makeAggregateState({
      activeStates: [
        mkActive("a-1"),
        mkActive("a-2"),
        mkActive("a-3"),
        mkActive("a-4"),
        mkActive("a-5"),
        justCompleted,
      ],
      terminalState: null,
      nowMs: hourMs,
    });

    expect(aggregate?.activeCount).toBe(5);
    expect(aggregate?.activities).toMatchObject([
      { threadId: "a-1" },
      { threadId: "a-2" },
      { threadId: "a-3" },
      { threadId: "a-4" },
      { threadId: "a-5" },
    ]);
  });
});
