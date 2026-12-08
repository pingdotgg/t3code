import {
  makeAggregateState,
  TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS,
} from "./agentActivityAggregate.ts";
import type {
  RelayAgentActivityState,
  RelayAgentActivityUpdate,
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
  | AgentActivityRows.AgentActivityRowDeletePersistenceError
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

export class AgentActivityPublisher extends Context.Service<
  AgentActivityPublisher,
  {
    readonly publish: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly updates: ReadonlyArray<RelayAgentActivityUpdate>;
    }) => Effect.Effect<RelayPublishResponse, AgentActivityPublishError>;
    readonly replayForLiveActivityRegistration: (input: {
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
    readonly deliveryUser: EnvironmentLinks.AgentAwarenessDeliveryUserRecord;
    readonly targets: ReadonlyArray<LiveActivities.TargetRow>;
    readonly states: ReadonlyArray<RelayAgentActivityState | null>;
    readonly nowMs: number;
  }) {
    const { targets } = input;
    const newestTerminal =
      input.states
        .filter(
          (state): state is RelayAgentActivityState => state !== null && isTerminalPhase(state),
        )
        .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0] ?? null;
    // Only iOS targets with a running Live Activity read the aggregate, and few users have one,
    // so skip the per-user activity query otherwise.
    const liveActivityAggregate =
      input.deliveryUser.liveActivitiesEnabled &&
      targets.some((target) => target.platform !== "android" && target.activity_push_token)
        ? makeAggregateState({
            activeStates: yield* rows.listForUser({ userId: input.deliveryUser.userId }),
            terminalState: newestTerminal,
            nowMs: input.nowMs,
          })
        : null;
    const notified = (state: RelayAgentActivityState | null) =>
      input.deliveryUser.notificationsEnabled ? state : null;
    const deliveries = yield* Effect.forEach(
      targets,
      Effect.fnUntraced(function* (target) {
        if (target.platform === "android") {
          return yield* Effect.forEach(input.states, (state) =>
            fcmDeliveries.enqueue({ target, state }),
          );
        }
        // A Live Activity shows the user's aggregate, so one update per batch carries every
        // thread's change; its end alert speaks for the newest finished thread.
        if (target.activity_push_token) {
          return [
            yield* apnsDeliveries.sendForTarget({
              target,
              aggregate: liveActivityAggregate,
              state: notified(newestTerminal ?? input.states.at(-1) ?? null),
              nowMs: input.nowMs,
            }),
          ];
        }
        return yield* Effect.forEach(input.states, (state) =>
          apnsDeliveries.sendForTarget({
            target,
            aggregate: liveActivityAggregate,
            state: notified(state),
            nowMs: input.nowMs,
          }),
        );
      }),
      { concurrency: 4 },
    );
    return deliveries.flat();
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
      const now = yield* DateTime.now;
      const aggregate = makeAggregateState({
        activeStates,
        terminalState: null,
        nowMs: now.epochMilliseconds,
      });
      return yield* apnsDeliveries.sendForTarget({
        target,
        aggregate,
        nowMs: now.epochMilliseconds,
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
            const activeStates = yield* rows.listForUser({ userId });
            const aggregate = makeAggregateState({
              activeStates,
              terminalState: null,
              nowMs: now.epochMilliseconds,
            });
            if (aggregate !== null) return;
            const targets = yield* liveActivities.listTargets({ userId });
            const idleDeviceIds = new Set(candidates.map((target) => target.device_id));
            yield* Effect.forEach(
              targets.filter((target) => idleDeviceIds.has(target.device_id)),
              (target) =>
                apnsDeliveries
                  .sendForTarget({
                    target,
                    aggregate: null,
                    nowMs: now.epochMilliseconds,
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
        "relay.agent_activity.batch_size": input.updates.length,
        ...(input.updates.length === 1 && input.updates[0]
          ? {
              "relay.thread_id": input.updates[0].threadId,
              "relay.agent_activity.phase": input.updates[0].state?.phase ?? "deleted",
            }
          : {}),
      });
      // Retain terminal rows until cron pruning so completed threads remain visible alongside active ones.
      yield* rows.upsert({
        environmentId: input.environmentId,
        environmentPublicKey: input.environmentPublicKey,
        states: input.updates.flatMap((update) => (update.state ? [update.state] : [])),
      });
      yield* rows.remove({
        environmentId: input.environmentId,
        environmentPublicKey: input.environmentPublicKey,
        threadIds: input.updates.flatMap((update) => (update.state ? [] : [update.threadId])),
      });

      const deliveryTargets = yield* liveActivities.listDeliveryTargetsForEnvironment({
        environmentId: input.environmentId,
        environmentPublicKey: input.environmentPublicKey,
      });
      const now = yield* DateTime.now;
      const deliveriesByUser = yield* Effect.forEach(
        deliveryTargets,
        ({ deliveryUser, targets }) =>
          publishForDeliveryUser({
            deliveryUser,
            targets,
            states: input.updates.map((update) => update.state),
            nowMs: now.epochMilliseconds,
          }),
        { concurrency: 4 },
      );
      return {
        ok: true,
        deliveries: deliveriesByUser
          .flat()
          .filter((delivery): delivery is RelayDeliveryResult => delivery !== null),
      };
    }),
  });
});

export const layer = Layer.effect(AgentActivityPublisher, make);
