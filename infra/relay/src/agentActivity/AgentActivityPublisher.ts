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
      readonly threadId: string;
      readonly state: RelayAgentActivityState | null;
      readonly replay?: boolean;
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
    readonly state: RelayAgentActivityState | null;
    readonly nowMs: number;
    readonly replay?: boolean;
  }) {
    const { targets } = input;
    // Only iOS targets with a running Live Activity read the aggregate, and few users have one,
    // so skip the per-user activity query otherwise.
    const liveActivityAggregate =
      input.deliveryUser.liveActivitiesEnabled &&
      targets.some((target) => target.platform !== "android" && target.activity_push_token)
        ? makeAggregateState({
            activeStates: yield* rows.listForUser({ userId: input.deliveryUser.userId }),
            terminalState: input.state && isTerminalPhase(input.state) ? input.state : null,
            nowMs: input.nowMs,
          })
        : null;
    const notificationOnlyAggregate =
      !input.replay &&
      input.deliveryUser.notificationsEnabled &&
      input.state !== null &&
      (!input.deliveryUser.liveActivitiesEnabled ||
        !liveActivityAggregate?.activities.some(
          (row) =>
            row.environmentId === input.state?.environmentId &&
            row.threadId === input.state.threadId,
        ))
        ? makeAggregateState({
            activeStates: isTerminalPhase(input.state) ? [] : [input.state],
            terminalState: isTerminalPhase(input.state) ? input.state : null,
            nowMs: input.nowMs,
          })
        : null;
    const deliveriesByTarget = yield* Effect.forEach(
      targets,
      Effect.fnUntraced(function* (target) {
        if (target.platform === "android") {
          return [
            yield* fcmDeliveries.enqueue({
              target,
              state: input.state,
              replay: input.replay ?? false,
            }),
          ];
        }
        return yield* Effect.all(
          [
            apnsDeliveries.sendForTarget({
              target,
              aggregate: liveActivityAggregate,
              ...(input.replay && input.state
                ? {
                    replayThread: {
                      environmentId: input.state.environmentId,
                      threadId: input.state.threadId,
                    },
                  }
                : {}),
              nowMs: input.nowMs,
              replay: input.replay ?? false,
            }),
            notificationOnlyAggregate === null
              ? Effect.succeed(null)
              : apnsDeliveries.sendPushNotificationForTarget({
                  target,
                  aggregate: notificationOnlyAggregate,
                }),
          ],
          { concurrency: 2 },
        );
      }),
      { concurrency: 4 },
    );
    return deliveriesByTarget.flat();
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
            if (aggregate !== null && aggregate.pendingCount !== 0) return;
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
        "relay.thread_id": input.threadId,
        "relay.agent_activity.phase": input.state?.phase ?? "deleted",
      });
      if (input.state) {
        // Inbox rows are removed by settlement or archival, not by elapsed time.
        yield* rows.upsert({
          environmentPublicKey: input.environmentPublicKey,
          state: input.state,
        });
      } else {
        yield* rows.remove({
          environmentId: input.environmentId,
          environmentPublicKey: input.environmentPublicKey,
          threadId: input.threadId,
        });
      }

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
            state: input.state,
            replay: input.replay ?? false,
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
