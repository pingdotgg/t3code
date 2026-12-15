import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { assert, describe, expect, it } from "@effect/vitest";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Cloudflare from "@alchemy.run/cloudflare";
import * as FcmDeliveryQueueConsumer from "./FcmDeliveryQueueConsumer.ts";

import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as AgentActivityRows from "./AgentActivityRows.ts";
import * as LiveActivities from "./LiveActivities.ts";
import * as FcmDeliveryQueueSender from "./FcmDeliveryQueueSender.ts";
import * as FcmClient from "./FcmClient.ts";
import * as FcmDeliveries from "./FcmDeliveries.ts";
import { androidActivityData, fitFcmData } from "./fcmPayloads.ts";
import { makeAggregateState } from "./agentActivityAggregate.ts";

const aggregateFor = (states: ReadonlyArray<RelayAgentActivityState>) =>
  makeAggregateState({ activeStates: states, terminalState: null, nowMs: 0 })!;

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const state: RelayAgentActivityState = {
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  projectTitle: "Project",
  threadTitle: "Fix notifications",
  phase: "running",
  headline: "Working",
  modelTitle: "Codex",
  updatedAt: "1970-01-01T00:00:00.000Z",
  deepLink: "/threads/env/thread",
};
const preferences = {
  notificationsEnabled: true,
  liveActivitiesEnabled: true,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
};
const target: LiveActivities.TargetRow = {
  user_id: "user",
  device_id: "phone",
  platform: "android",
  ios_major_version: null,
  app_version: null,
  bundle_id: "com.t3tools.t3code.dev",
  aps_environment: null,
  push_token: "fcm-token",
  push_to_start_token: null,
  preferences_json: encodeJson(preferences),
  activity_push_token: null,
  remote_start_queued_at: null,
  remote_started_at: null,
  ended_at: null,
  last_aggregate_json: null,
  last_live_activity_delivery_at: null,
};
const config = {
  relayIssuer: "https://relay.test",
  fcmServiceAccount: Redacted.make("configured"),
  apns: {
    environment: "sandbox",
    teamId: "unused",
    keyId: "unused",
    bundleId: "unused",
    privateKey: Redacted.make("unused"),
  },
  clerkSecretKey: Redacted.make("unused"),
  clerkPublishableKey: "unused",
  clerkJwtAudience: "unused",
  apnsDeliveryJobSigningSecret: Redacted.make("unused"),
  cloudMintPrivateKey: Redacted.make("unused"),
  cloudMintPublicKey: "unused",
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
} satisfies RelayConfiguration.RelayConfiguration["Service"];

function harness() {
  const sent: Array<Parameters<FcmClient.FcmClient["Service"]["send"]>[0]> = [];
  const queued: FcmDeliveries.FcmDeliveryJob[] = [];
  const marked: Array<Parameters<LiveActivities.LiveActivities["Service"]["markDelivery"]>[0]> = [];
  const current = {
    target: { ...target },
    state: { ...state } as RelayAgentActivityState | null,
    otherStates: [] as RelayAgentActivityState[],
    mutedEnvironments: [] as string[],
    notificationOnlyEnvironments: [] as string[],
    revokedEnvironments: [] as string[],
    linked: true,
    deliveryFailure: null as FcmClient.FcmClientError | null,
  };
  const layerServices = Layer.mergeAll(
    NodeCryptoLayer.layer,
    Layer.succeed(RelayConfiguration.RelayConfiguration, config),
    Layer.succeed(FcmDeliveryQueueSender.FcmDeliveryQueueSender, {
      send: (job) =>
        Effect.sync(() => {
          queued.push(job);
        }),
    }),
    Layer.succeed(FcmClient.FcmClient, {
      send: (input) =>
        Effect.suspend(() => {
          const failure = current.deliveryFailure;
          current.deliveryFailure = null;
          return failure
            ? Effect.fail(failure)
            : Effect.sync(() => {
                sent.push(input);
                return { unregistered: false };
              });
        }),
    }),
    Layer.succeed(LiveActivities.LiveActivities, {
      register: () => Effect.void,
      listTargets: () => Effect.sync(() => [current.target]),
      listDeliveryTargetsForEnvironment: () =>
        Effect.die("unused listDeliveryTargetsForEnvironment"),
      listIdleArmedTargets: () => Effect.succeed([]),
      markDelivery: (input) =>
        Effect.sync(() => {
          marked.push(input);
          current.target.last_aggregate_json = input.aggregate ? encodeJson(input.aggregate) : null;
        }),

      invalidateDeliveryToken: () => Effect.void,
      clearExpiredAggregates: Effect.void,
    }),
    Layer.succeed(AgentActivityRows.AgentActivityRows, {
      upsert: () => Effect.void,
      remove: () => Effect.void,
      prune: Effect.void,
      listForUser: () =>
        Effect.sync(() =>
          current.linked
            ? [...(current.state ? [current.state] : []), ...current.otherStates].filter(
                (row) =>
                  !current.revokedEnvironments.includes(row.environmentId) &&
                  !current.notificationOnlyEnvironments.includes(row.environmentId),
              )
            : [],
        ),
      getForUserThread: (input) =>
        Effect.sync(() =>
          current.linked
            ? ([current.state, ...current.otherStates].find(
                (row) =>
                  row?.environmentId === input.environmentId && row.threadId === input.threadId,
              ) ?? null)
            : null,
        ),
    }),
    Layer.succeed(EnvironmentLinks.EnvironmentLinks, {
      upsert: () => Effect.void,
      listDeliveryUsersForEnvironment: (input) =>
        Effect.sync(() =>
          current.linked && !current.revokedEnvironments.includes(input.environmentId)
            ? [
                {
                  userId: "user",
                  notificationsEnabled: !current.mutedEnvironments.includes(input.environmentId),
                  liveActivitiesEnabled: !current.notificationOnlyEnvironments.includes(
                    input.environmentId,
                  ),
                },
              ]
            : [],
        ),
      listForUser: () => Effect.succeed([]),
      findActiveManagedForEnvironment: () => Effect.succeed([]),
      updateLiveActivityPreference: () => Effect.die("unexpected Live Activity preference update"),
      setHoldWebhooksWhileOffline: () => Effect.void,
      revokeForUser: () => Effect.succeed(false),
      pruneRevoked: Effect.succeed(0),
      getForUser: (input) =>
        Effect.sync(() =>
          current.linked && !current.revokedEnvironments.includes(input.environmentId)
            ? {
                environmentId: EnvironmentId.make(input.environmentId),
                label: "Desktop",
                environmentPublicKey: "key",
                linkedAt: state.updatedAt,
                endpoint: {
                  httpBaseUrl: "https://env.test",
                  wsBaseUrl: "wss://env.test",
                  providerKind: "manual",
                },
              }
            : null,
        ),
    }),
    Layer.succeed(RelayDb.RelayDb, {} as RelayDb.RelayDb["Service"]),
  );
  return {
    sent,
    queued,
    firstQueued: () => {
      const [job] = queued;
      assert(job, "no FCM job was queued");
      return job;
    },
    marked,
    current,
    layer: FcmDeliveries.layer.pipe(Layer.provide(layerServices)),
    job: {
      userId: "user",
      deviceId: "phone",
      token: "fcm-token",
      state,
      queuedAt: 0,
    } satisfies FcmDeliveries.FcmDeliveryJob,
  };
}

describe("Android delivery routing", () => {
  const secondState: RelayAgentActivityState = {
    ...state,
    threadId: ThreadId.make("second-thread"),
    threadTitle: "Second thread",
    deepLink: "/threads/env/second-thread",
  };

  it.effect("checks the current device mute before delivering a queued Android alert", () => {
    const h = harness();
    return Effect.gen(function* () {
      const delivery = yield* FcmDeliveries.FcmDeliveries;
      const waiting = { ...state, phase: "waiting_for_input" as const };
      h.current.state = waiting;
      const job = { ...h.job, state: waiting };
      h.current.target.preferences_json = encodeJson({
        ...preferences,
        mutedThreadKeys: [JSON.stringify([state.environmentId, state.threadId])],
      });
      yield* delivery.process(job);
      expect(h.sent).toEqual([]);
      h.current.target.preferences_json = encodeJson(preferences);
      yield* delivery.process(job);
      expect(h.sent.map((message) => message.alert)).toEqual([true]);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect.each([
    {
      firstPhase: "waiting_for_approval",
      secondPhase: "waiting_for_input",
      title: "2 agents need attention",
      active: "true",
    },
    { firstPhase: "completed", secondPhase: "failed", title: "2 agents finished", active: "false" },
  ] as const)(
    "routes grouped $firstPhase and $secondPhase to the overview once across their queued jobs",
    ({ firstPhase, secondPhase, title, active }) => {
      const h = harness();
      h.current.otherStates = [secondState];
      return Effect.gen(function* () {
        const delivery = yield* FcmDeliveries.FcmDeliveries;
        yield* delivery.process(h.job);
        h.current.state = { ...state, phase: firstPhase };
        const second = { ...secondState, phase: secondPhase };
        h.current.otherStates = [second];
        yield* delivery.process({ ...h.job, state: h.current.state });
        yield* delivery.process({ ...h.job, state: second });
        yield* delivery.process({ ...h.job, state: h.current.state });
        const alerts = h.sent.filter((message) => message.alert);
        expect(alerts).toHaveLength(1);
        expect(alerts[0]?.data).toMatchObject({
          alert_title: title,
          alert_body: "Fix notifications, Second thread",
          alert_path: "/",
          active,
        });
        expect(h.marked.at(-1)?.aggregate?.activities).toHaveLength(2);
      }).pipe(Effect.provide(h.layer));
    },
  );

  it.effect.each(["completed", "waiting_for_approval"] as const)(
    "deleting one thread preserves another thread's %s alert",
    (phase) => {
      const h = harness();
      h.current.otherStates = [secondState];
      return Effect.gen(function* () {
        const delivery = yield* FcmDeliveries.FcmDeliveries;
        yield* delivery.process(h.job);
        h.current.otherStates = [];
        h.current.state = { ...state, phase };
        yield* delivery.enqueue({ target, state: null });
        yield* delivery.process(h.firstQueued());
        expect(h.sent.at(-1)?.alert).toBe(false);
        yield* delivery.process({ ...h.job, state: h.current.state });
        expect(h.sent.filter((message) => message.alert)).toHaveLength(1);
        yield* delivery.process({ ...h.job, state: h.current.state });
        expect(h.sent.filter((message) => message.alert)).toHaveLength(1);
      }).pipe(Effect.provide(h.layer));
    },
  );

  it.effect("a mute replay repaints without consuming another thread's pending completion", () => {
    const h = harness();
    h.current.target.last_aggregate_json = encodeJson(aggregateFor([state, secondState]));
    h.current.target.preferences_json = encodeJson({
      ...preferences,
      mutedThreadKeys: [JSON.stringify([secondState.environmentId, secondState.threadId])],
    });
    h.current.state = { ...state, phase: "completed" };
    h.current.otherStates = [secondState];
    return Effect.gen(function* () {
      const delivery = yield* FcmDeliveries.FcmDeliveries;
      yield* delivery.enqueue({ target, state: null, replay: true, restoredThreadKeys: [] });
      yield* delivery.process(h.queued[0]!);
      expect(h.sent[0]?.alert).toBe(false);
      yield* delivery.process({ ...h.job, state: h.current.state });
      expect(h.sent[1]?.alert).toBe(true);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("an unmute replay preserves a completion that arrived after registration", () => {
    const h = harness();
    h.current.target.last_aggregate_json = encodeJson(aggregateFor([secondState]));
    h.current.otherStates = [secondState];
    return Effect.gen(function* () {
      const delivery = yield* FcmDeliveries.FcmDeliveries;
      yield* delivery.enqueue({
        target,
        state: null,
        replay: true,
        restoredRows: aggregateFor([state]).activities,
      });
      h.current.state = { ...state, phase: "completed" };
      yield* delivery.process(h.queued[0]!);
      expect(h.sent[0]?.alert).toBe(false);
      yield* delivery.process({ ...h.job, state: h.current.state });
      expect(h.sent[1]?.alert).toBe(true);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect(
    "keeps a hidden restored completion quiet and delivers its later completion once",
    () => {
      const h = harness();
      const old = { ...state, phase: "completed" as const };
      h.current.state = old;
      h.current.otherStates = Array.from({ length: 5 }, (_, i) => ({
        ...secondState,
        threadId: ThreadId.make(String(i)),
      }));
      h.current.target.preferences_json = encodeJson({
        ...preferences,
        unmutedAtByThread: {
          [JSON.stringify([state.environmentId, state.threadId])]: state.updatedAt,
        },
      });
      return Effect.gen(function* () {
        const delivery = yield* FcmDeliveries.FcmDeliveries;
        yield* delivery.process({ ...h.job, state: null, replay: true, restoredRows: [] });
        h.current.otherStates.pop();
        yield* delivery.process({ ...h.job, state: old });
        expect(h.sent.every((message) => !message.alert)).toBe(true);
        const next = { ...old, updatedAt: "1970-01-01T00:00:01.000Z" };
        h.current.state = next;
        yield* delivery.process({
          ...h.job,
          state: null,
          replay: true,
          restoredRows: aggregateFor([old]).activities,
        });
        yield* delivery.process({
          ...h.job,
          state: null,
          replay: true,
          restoredRows: aggregateFor([next]).activities,
        });
        yield* delivery.process({ ...h.job, state: next });
        yield* delivery.process({ ...h.job, state: next });
        expect(h.sent.filter((message) => message.alert)).toHaveLength(1);
      }).pipe(Effect.provide(h.layer));
    },
  );

  it.effect("registration replay establishes a baseline without alerting", () => {
    const h = harness();
    h.current.state = { ...state, phase: "waiting_for_approval" };
    h.current.otherStates = [{ ...secondState, phase: "waiting_for_input" }];
    return Effect.gen(function* () {
      const delivery = yield* FcmDeliveries.FcmDeliveries;
      yield* delivery.enqueue({ target, state: null, replay: true });
      yield* delivery.process(h.firstQueued());
      yield* delivery.process({ ...h.job, state: h.current.state });
      expect(h.sent.every((message) => !message.alert)).toBe(true);
      expect(h.marked[0]?.aggregate?.activities).toHaveLength(2);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect(
    "a running job still alerts for a queued approval after the old card was cleared",
    () => {
      const h = harness();
      h.current.target.last_live_activity_delivery_at = "1969-12-31T22:00:00.000Z";
      const approval = { ...secondState, phase: "waiting_for_approval" as const };
      h.current.otherStates = [approval];
      return Effect.gen(function* () {
        const delivery = yield* FcmDeliveries.FcmDeliveries;
        yield* delivery.process(h.job);
        yield* delivery.process({ ...h.job, state: approval });
        expect(
          h.sent.filter((message) => message.alert).map((message) => message.data.alert_path),
        ).toEqual([approval.deepLink]);
      }).pipe(Effect.provide(h.layer));
    },
  );

  it.effect.each(["mutedEnvironments"] as const)(
    "excludes %s when forming cross-environment groups",
    (restriction) => {
      const h = harness();
      const other = { ...secondState, environmentId: EnvironmentId.make("other-env") };
      h.current.target.last_aggregate_json = encodeJson(aggregateFor([state, other]));
      h.current.state = { ...state, phase: "waiting_for_approval" };
      h.current.otherStates = [{ ...other, phase: "waiting_for_input" }];
      h.current[restriction] = [other.environmentId];
      return Effect.gen(function* () {
        const delivery = yield* FcmDeliveries.FcmDeliveries;
        yield* delivery.process({ ...h.job, state: h.current.state });
        expect(h.sent[0]?.data).toMatchObject({
          alert_title: "Fix notifications",
          alert_body: "Approval: Project",
        });
      }).pipe(Effect.provide(h.layer));
    },
  );

  it.effect(
    "queues Android devices and sends the latest aggregate instead of a stale running state",
    () => {
      const h = harness();
      return Effect.gen(function* () {
        const delivery = yield* FcmDeliveries.FcmDeliveries;
        yield* delivery.enqueue({ target, state });
        h.current.state = { ...state, phase: "completed" };
        yield* delivery.process(h.firstQueued());
        expect(h.sent).toHaveLength(0);
        yield* delivery.process({ ...h.job, state: h.current.state });
        expect(h.sent[0]?.data).toMatchObject({
          active: "false",
          alert_title: "Fix notifications",
          alert_body: "Done: Project",
          alert_path: "/threads/env/thread",
        });
      }).pipe(Effect.provide(h.layer));
    },
  );

  it.effect("keeps completion alerts working with ongoing activity disabled", () => {
    const h = harness();
    h.current.state = { ...state, phase: "completed" };
    h.current.target.preferences_json = encodeJson({
      ...preferences,
      liveActivitiesEnabled: false,
    });
    return Effect.gen(function* () {
      const delivery = yield* FcmDeliveries.FcmDeliveries;
      yield* delivery.process({ ...h.job, state: h.current.state });
      expect(h.sent[0]?.data).toMatchObject({
        active: "false",
        alert_title: "Fix notifications",
        alert_body: "Done: Project",
      });
      expect(h.sent[0]?.data.user_id).toBe("user");
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("sends a per-device account hash instead of the account id to 2.4.0+ clients", () => {
    const h = harness();
    h.current.target.app_version = "2.4.0";
    return Effect.gen(function* () {
      const delivery = yield* FcmDeliveries.FcmDeliveries;
      yield* delivery.process(h.job);
      expect(h.sent[0]?.data.user_id).toBeUndefined();
      // SHA-256 of "user:phone", which the Android client recomputes.
      expect(h.sent[0]?.data.user_hash).toBe(
        "6d11cb8c16365bd4d82136aef4cf191f7fad3a12047924930a31230fd235adbc",
      );
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("queues nothing for a device with alerts and the card turned off", () => {
    const h = harness();
    const off = {
      ...target,
      preferences_json: encodeJson({
        ...preferences,
        notificationsEnabled: false,
        liveActivitiesEnabled: false,
      }),
    };
    return Effect.gen(function* () {
      const delivery = yield* FcmDeliveries.FcmDeliveries;
      expect(yield* delivery.enqueue({ target: off, state })).toBeNull();
      yield* delivery.enqueue({ target: off, state: null, replay: true });
      yield* delivery.enqueue({
        target: { ...off, last_aggregate_json: encodeJson(aggregateFor([state])) },
        state,
      });
      expect(h.queued).toHaveLength(2);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("drops jobs for rotated tokens, expired jobs, and revoked links", () => {
    const h = harness();
    return Effect.gen(function* () {
      const delivery = yield* FcmDeliveries.FcmDeliveries;
      yield* delivery.process({ ...h.job, token: "old-token" });
      yield* delivery.process({ ...h.job, queuedAt: -400_000 });
      h.current.linked = false;
      yield* delivery.process(h.job);
      expect(h.sent).toHaveLength(0);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("ends an existing ongoing notification when the environment stops publishing", () => {
    const h = harness();
    h.current.target.last_aggregate_json = encodeJson(aggregateFor([state]));
    h.current.state = null;
    return Effect.gen(function* () {
      const delivery = yield* FcmDeliveries.FcmDeliveries;
      yield* delivery.process({ ...h.job, state: null });
      expect(h.sent[0]?.data).toMatchObject({ active: "false" });
      expect(h.sent[0]?.alert).toBe(false);
      expect(h.marked[0]?.kind).toBe("live_activity_end");
    }).pipe(Effect.provide(h.layer));
  });

  it.effect(
    "continues ongoing activity when alerts are disabled, with or without a previous card",
    () => {
      const h = harness();
      h.current.state = { ...state, phase: "waiting_for_approval" };
      h.current.target.preferences_json = encodeJson({
        ...preferences,
        notificationsEnabled: false,
      });
      return Effect.gen(function* () {
        const delivery = yield* FcmDeliveries.FcmDeliveries;
        yield* delivery.process({ ...h.job, state: h.current.state });
        expect(h.sent).toHaveLength(1);
        expect(h.sent[0]?.data.active).toBe("true");
        expect(h.sent[0]?.alert).toBe(false);
        expect(h.sent[0]?.data.alert_id).toBeUndefined();
        h.current.target.preferences_json = encodeJson({ ...preferences, notifyOnApproval: false });
        h.current.target.last_aggregate_json = encodeJson(aggregateFor([state]));
        yield* delivery.process({ ...h.job, state: h.current.state });
        expect(h.sent[1]?.data.active).toBe("true");
        expect(h.sent[1]?.data.alert_id).toBeUndefined();
        expect(h.marked.at(-1)?.kind).toBe("live_activity_update");
      }).pipe(Effect.provide(h.layer));
    },
  );

  it("fits five Unicode rows and a grouped alert in the FCM budget without corrupting text or routes", () => {
    const longTitle = '🤖漢字"\\'.repeat(30);
    const aggregate = aggregateFor(
      Array.from({ length: 5 }, (_, i) => ({
        ...state,
        threadId: ThreadId.make(`thread-${i}`),
        threadTitle: longTitle,
        projectTitle: longTitle,
      })),
    );
    const data = fitFcmData({
      ...androidActivityData(aggregate),
      t3_kind: "agent_activity",
      device_id: "d".repeat(128),
      user_id: "u".repeat(128),
      updated_at: "1788780000000",
      alert_id: "a".repeat(64),
      alert_title: "5 agents finished",
      alert_body: Array(5).fill(longTitle).join(", "),
      alert_path: "/threads/env/thread",
    });
    expect(new TextEncoder().encode(JSON.stringify(data)).length).toBeLessThanOrEqual(3800);
    expect(data.alert_path).toBe("/threads/env/thread");
    expect(data.activity_path).toBe("/threads/env/thread");
    expect(data.alert_id).toBe("a".repeat(64));
    expect(data.activity_line_4).toContain("Working\t");
    for (const value of Object.values(data))
      expect(new TextDecoder().decode(new TextEncoder().encode(value))).toBe(value);
  });
});

describe("delivery policy regressions", () => {
  it.effect("alerts a quick completion even with a previous unrelated card", () => {
    const h = harness();
    const old = { ...state, threadId: ThreadId.make("old"), phase: "completed" as const };
    h.current.target.last_aggregate_json = encodeJson(aggregateFor([old]));
    h.current.otherStates = [old];
    h.current.state = { ...state, phase: "completed" };
    return Effect.gen(function* () {
      const d = yield* FcmDeliveries.FcmDeliveries;
      yield* d.process(h.job);
      yield* d.process({ ...h.job, state: h.current.state });
      expect(h.sent.filter((x) => x.alert)).toHaveLength(1);
    }).pipe(Effect.provide(h.layer));
  });
});

describe("FCM queue batches", () => {
  const message = (
    outcomes: Map<string, "ack" | "retry">,
    id: string,
    body: unknown,
  ): Cloudflare.Queues.Message<unknown> => ({
    id,
    body,
    timestamp: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
    attempts: 1,
    ack: () => {
      if (!outcomes.has(id)) outcomes.set(id, "ack");
    },
    retry: () => {
      if (!outcomes.has(id)) outcomes.set(id, "retry");
    },
  });

  it.effect.each(["invalid-job", "fcm-rejection"] as const)(
    "retries only the %s message and delivers the rest of its batch",
    (failure) => {
      const h = harness();
      const second = { ...state, threadId: ThreadId.make("second-thread") };
      h.current.otherStates = [second];
      if (failure === "fcm-rejection") {
        h.current.deliveryFailure = new FcmClient.FcmClientError({
          operation: "send",
          status: 400,
        });
      }
      const outcomes = new Map<string, "ack" | "retry">();
      const batch = [
        message(outcomes, "failed", failure === "invalid-job" ? {} : h.job),
        message(outcomes, "healthy", { ...h.job, state: second }),
      ];
      return Effect.gen(function* () {
        yield* FcmDeliveryQueueConsumer.processBatch(Stream.fromIterable(batch));
        // Cloudflare ignores Alchemy's final batch acknowledgements for already-retried messages.
        for (const item of batch) item.ack();
        expect([...outcomes]).toEqual([
          ["failed", "retry"],
          ["healthy", "ack"],
        ]);
        expect(h.sent).toHaveLength(1);
        expect(h.marked).toHaveLength(1);
      }).pipe(Effect.provide(h.layer));
    },
  );

  it.effect("runs the newest thread job before a replay queued between its jobs", () => {
    const h = harness();
    const waiting = { ...state, phase: "waiting_for_approval" as const };
    const latest = { ...waiting, updatedAt: "1970-01-01T00:00:01.000Z" };
    h.current.state = latest;
    const outcomes = new Map<string, "ack" | "retry">();
    const batch = [
      message(outcomes, "first", { ...h.job, state: waiting, queuedAt: 1 }),
      message(outcomes, "replay", { ...h.job, state: null, replay: true, queuedAt: 2 }),
      message(outcomes, "latest", { ...h.job, state: latest, queuedAt: 3 }),
    ];
    return Effect.gen(function* () {
      yield* FcmDeliveryQueueConsumer.processBatch(Stream.fromIterable(batch));
      expect(h.sent.filter((sent) => sent.alert)).toHaveLength(1);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("sends only the newest state's job for a device and thread", () => {
    const h = harness();
    const completed = {
      ...state,
      phase: "completed" as const,
      updatedAt: "1970-01-01T00:00:01.000Z",
    };
    h.current.state = completed;
    const outcomes = new Map<string, "ack" | "retry">();
    const batch = [
      message(outcomes, "running", { ...h.job, queuedAt: 1 }),
      message(outcomes, "completed", { ...h.job, state: completed, queuedAt: 2 }),
      // Enqueued last but carries the older state, as when publishes race.
      message(outcomes, "stale", { ...h.job, queuedAt: 3 }),
    ];
    return Effect.gen(function* () {
      yield* FcmDeliveryQueueConsumer.processBatch(Stream.fromIterable(batch));
      expect([...outcomes.values()]).toEqual(["ack", "ack", "ack"]);
      expect(h.sent).toHaveLength(1);
      expect(h.sent[0]?.alert).toBe(true);
    }).pipe(Effect.provide(h.layer));
  });
});
