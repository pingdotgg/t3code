import {
  makeAggregateState,
  TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS,
} from "./agentActivityAggregate.ts";
import type {
  RelayAgentActivityState,
  RelayDeliveryResult,
  RelayPublishResponse,
} from "@t3tools/contracts/relay";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { isTerminalPhase } from "./agentActivityPayloads.ts";

export { isExpiredAgentActivityState } from "./agentActivityPayloads.ts";
import * as AgentActivityRows from "./AgentActivityRows.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as LiveActivities from "./LiveActivities.ts";
import * as ApnsDeliveries from "./ApnsDeliveries.ts";
import * as FcmDeliveries from "./FcmDeliveries.ts";

export type AgentActivityPublishError =
  | FcmDeliveries.FcmDeliveryError
  | AgentActivityRows.AgentActivityRowUpsertPersistenceError
  | AgentActivityPublishReplayed
  | AgentActivityRows.AgentActivityRowListPersistenceError
  | LiveActivities.LiveActivityEnvironmentTargetListPersistenceError
  | LiveActivities.LiveActivityTargetListPersistenceError
  | ApnsDeliveries.ApnsDeliveryError;

// Per environment. Normal hosts stay under ~50 publishes a minute (p99); this sheds retry storms
// before they reach Postgres. Hosts retry rejected publishes with backoff, so state still converges.
export const AGENT_ACTIVITY_PUBLISH_RATE_LIMIT = { limit: 120, periodSeconds: 60 } as const;

export class AgentActivityPublishRateLimiter extends Context.Service<
  AgentActivityPublishRateLimiter,
  { readonly allow: (environmentId: string) => Effect.Effect<boolean> }
>()("t3code-relay/agentActivity/AgentActivityPublisher/AgentActivityPublishRateLimiter") {}

export class AgentActivityPublishRateLimited extends Schema.TaggedError<AgentActivityPublishRateLimited>()(
  "AgentActivityPublishRateLimited",
  {},
) {
  override get message(): string {
    return "Too many agent activity publishes for this environment";
  }
}

/** The proof was already applied to the thread. */
export class AgentActivityPublishReplayed extends Schema.TaggedError<AgentActivityPublishReplayed>()(
  "AgentActivityPublishReplayed",
  { environmentId: Schema.String, threadId: Schema.String },
) {
  override get message(): string {
    return `Environment '${this.environmentId}' replayed a publish for thread '${this.threadId}'`;
  }
}

export class AgentActivityPublisher extends Context.Service<
  AgentActivityPublisher,
  {
    readonly publish: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly threadId: string;
      readonly state: RelayAgentActivityState | null;
      readonly proofJti: string;
    }) => Effect.Effect<RelayPublishResponse, AgentActivityPublishError>;
    readonly replayForLiveActivityRegistration: (input: {
      readonly registeredAt: DateTime.DateTime;
      readonly userId: string;
      readonly deviceId: string;
    }) => Effect.Effect<RelayDeliveryResult | null, AgentActivityPublishError>;
    readonly endIdleLiveActivities: Effect.Effect<
      void,
      LiveActivities.LiveActivityIdleTargetListPersistenceError
    >;
  }
>()("t3code-relay/agentActivity/AgentActivityPublisher") {}

const make = Effect.gen(function* () {
  const rows = yield* AgentActivityRows.AgentActivityRows;
  const liveActivities = yield* LiveActivities.LiveActivities;
  const apnsDeliveries = yield* ApnsDeliveries.ApnsDeliveries;
  const fcmDeliveries = yield* FcmDeliveries.FcmDeliveries;

  const publishForDeliveryUser = Effect.fnUntraced(function* (input: {
    readonly environmentId: string;
    readonly deliveryUser: EnvironmentLinks.AgentAwarenessDeliveryUserRecord;
    readonly targets: ReadonlyArray<LiveActivities.TargetRow>;
    readonly state: RelayAgentActivityState | null;
    readonly nowMs: number;
  }) {
    // One read for all armed iOS devices, with at most two aggregates (all or this environment).
    const aggregates = new Map<string | undefined, ReturnType<typeof makeAggregateState>>();
    let activeStates: ReadonlyArray<RelayAgentActivityState> | undefined;
    for (const target of input.targets) {
      if (target.platform === "android" || !target.activity_push_token) continue;
      const environmentId = ApnsDeliveries.liveActivityEnvironmentId(target);
      if (environmentId && environmentId !== input.environmentId) continue;
      if (aggregates.has(environmentId) || !input.deliveryUser.liveActivitiesEnabled) continue;
      activeStates ??= yield* rows.listForUser({ userId: input.deliveryUser.userId });
      aggregates.set(
        environmentId,
        makeAggregateState({
          environmentId,
          activeStates,
          terminalState: input.state && isTerminalPhase(input.state) ? input.state : null,
          nowMs: input.nowMs,
        }),
      );
    }
    return yield* Effect.forEach(
      input.targets,
      Effect.fnUntraced(function* (target) {
        if (target.platform === "android") {
          return yield* fcmDeliveries.enqueue({ target, state: input.state });
        }
        const environmentId = target.activity_push_token
          ? ApnsDeliveries.liveActivityEnvironmentId(target)
          : undefined;
        // An excluded publish can still send a normal notification without ending the card.
        const excluded = environmentId && environmentId !== input.environmentId;
        return yield* apnsDeliveries.sendForTarget({
          target: excluded ? { ...target, activity_push_token: null } : target,
          aggregate: aggregates.get(environmentId) ?? null,
          state: input.deliveryUser.notificationsEnabled ? input.state : null,
          nowMs: input.nowMs,
        });
      }),
      { concurrency: 4 },
    );
  });

  return AgentActivityPublisher.of({
    replayForLiveActivityRegistration: Effect.fn(
      "relay.agent_activity_publisher.replay_for_live_activity_registration",
    )(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.mobile.device_id": input.deviceId,
        "relay.operation": "replayForLiveActivityRegistration",
      });
      const { activeStates, targets } = yield* Effect.all(
        {
          activeStates: rows.listForUser({ userId: input.userId }),
          targets: liveActivities.listTargets({ userId: input.userId }),
        },
        { concurrency: 2 },
      );
      const target = targets.find((row) => row.device_id === input.deviceId) ?? null;
      if (target === null) {
        return null;
      }
      if (target.platform === "android") {
        return yield* fcmDeliveries.enqueue({ target, state: null, replay: true });
      }
      const nowMs = input.registeredAt.epochMilliseconds;
      const aggregate = makeAggregateState({
        environmentId: ApnsDeliveries.liveActivityEnvironmentId(target),
        activeStates,
        terminalState: null,
        nowMs,
      });
      return yield* apnsDeliveries.sendForTarget({
        target,
        aggregate,
        nowMs,
        replay: true,
      });
    }),
    // An idle card receives no more publishes to clear its expired finished rows.
    endIdleLiveActivities: Effect.gen(function* () {
      const now = yield* DateTime.now;
      const idleTargets = yield* liveActivities.listIdleArmedTargets({
        deliveredBefore: DateTime.formatIso(
          DateTime.subtract(now, { milliseconds: TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS }),
        ),
      });
      yield* Effect.annotateCurrentSpan({ "relay.live_activities.idle_count": idleTargets.length });
      yield* Effect.forEach(
        Object.entries(Arr.groupBy(idleTargets, (target) => target.user_id)),
        ([userId, candidates]) =>
          Effect.gen(function* () {
            const nowMs = Date.parse(candidates[0].selected_at);
            const activeStates = yield* rows.listForUser({ userId });
            const targets = yield* liveActivities.listTargets({ userId });
            const idleDeviceIds = new Set(candidates.map((target) => target.device_id));
            yield* Effect.forEach(
              targets.filter(
                (target) =>
                  idleDeviceIds.has(target.device_id) &&
                  makeAggregateState({
                    environmentId: ApnsDeliveries.liveActivityEnvironmentId(target),
                    activeStates,
                    terminalState: null,
                    nowMs,
                  }) === null,
              ),
              (target) =>
                apnsDeliveries
                  .sendForTarget({
                    target,
                    aggregate: null,
                    nowMs,
                    replay: true,
                  })
                  .pipe(
                    Effect.catch((error) =>
                      Effect.logWarning("Failed to end idle Live Activity", {
                        deviceId: target.device_id,
                        error,
                      }),
                    ),
                  ),
              { discard: true },
            );
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Failed to list idle Live Activity content or targets", {
                userId,
                error,
              }),
            ),
          ),
        { concurrency: 4, discard: true },
      );
    }).pipe(Effect.withSpan("relay.agent_activity_publisher.end_idle_live_activities")),
    publish: Effect.fn("relay.agent_activity_publisher.publish")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": input.environmentId,
        "relay.thread_id": input.threadId,
        "relay.agent_activity.phase": input.state?.phase ?? "deleted",
      });
      const now = yield* DateTime.now;
      // Bound a fast host's heartbeat once. Clamping it on every delivery lets an unrelated
      // thread advance the deadline without any new work.
      const state =
        (input.state?.phase === "running" || input.state?.phase === "starting") &&
        Date.parse(input.state.updatedAt) > now.epochMilliseconds
          ? { ...input.state, updatedAt: DateTime.formatIso(now) }
          : input.state;
      // Retain terminal rows until cron pruning so completed threads remain visible alongside active ones.
      const applied = yield* rows.write({ ...input, state });
      if (!applied) {
        return yield* new AgentActivityPublishReplayed({
          environmentId: input.environmentId,
          threadId: input.threadId,
        });
      }

      const deliveryTargets = yield* liveActivities.listDeliveryTargetsForEnvironment({
        environmentId: input.environmentId,
        environmentPublicKey: input.environmentPublicKey,
      });
      const deliveriesByUser = yield* Effect.forEach(
        deliveryTargets,
        ({ deliveryUser, targets }) =>
          publishForDeliveryUser({
            environmentId: input.environmentId,
            deliveryUser,
            targets,
            state,
            nowMs: now.epochMilliseconds,
          }),
        { concurrency: 4 },
      );
      const deliveries = deliveriesByUser.flat();
      return {
        ok: true,
        deliveries: deliveries.filter(
          (delivery): delivery is RelayDeliveryResult => delivery !== null,
        ),
      };
    }),
  });
});

export const layer = Layer.effect(AgentActivityPublisher, make);
