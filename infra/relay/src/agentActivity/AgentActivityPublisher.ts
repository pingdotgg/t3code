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
import * as ActivityObjects from "../activity/ActivityObjects.ts";
import * as ActivityShadow from "../activity/ActivityShadow.ts";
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

const OBJECT_ANSWER_TIMEOUT = "6 seconds";
// Hosts hold every thread for this long, then publish each one's latest state once.
export const OBJECT_RETRY_SECONDS = 10;

export class AgentActivityPublishRateLimiter extends Context.Service<
  AgentActivityPublishRateLimiter,
  { readonly allow: (environmentId: string) => Effect.Effect<boolean> }
>()("t3code-relay/agentActivity/AgentActivityPublisher/AgentActivityPublishRateLimiter") {}

export class AgentActivityPublishRateLimited extends Schema.TaggedError<AgentActivityPublishRateLimited>()(
  "AgentActivityPublishRateLimited",
  { retryAfterSeconds: Schema.Int },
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
    /** For accounts whose activity object sends. Nothing about the publish touches Postgres. */
    readonly publishToObject: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly threadId: string;
      readonly state: RelayAgentActivityState | null;
      readonly proofJti: string;
      readonly proofIssuedAtSeconds: number;
      readonly credential: { readonly credentialId: string; readonly userId: string };
    }) => Effect.Effect<
      RelayPublishResponse,
      AgentActivityPublishRateLimited | AgentActivityPublishReplayed
    >;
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
  const shadow = yield* ActivityShadow.ActivityShadow;
  const objects = yield* ActivityObjects.ActivityObjects;

  const publishForDeliveryUser = Effect.fnUntraced(function* (input: {
    readonly deliveryUser: EnvironmentLinks.AgentAwarenessDeliveryUserRecord;
    readonly targets: ReadonlyArray<LiveActivities.TargetRow>;
    readonly state: RelayAgentActivityState | null;
    readonly nowMs: number;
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
    const deliveries = yield* Effect.forEach(
      targets,
      Effect.fnUntraced(function* (target) {
        if (target.platform === "android") {
          return yield* fcmDeliveries.enqueue({ target, state: input.state });
        }
        return yield* apnsDeliveries.sendForTarget({
          target,
          aggregate: liveActivityAggregate,
          state: input.deliveryUser.notificationsEnabled ? input.state : null,
          nowMs: input.nowMs,
        });
      }),
      { concurrency: 4 },
    );
    return {
      deliveryUser: input.deliveryUser,
      targets,
      aggregate: liveActivityAggregate,
      deliveries,
    };
  });

  return AgentActivityPublisher.of({
    publishToObject: Effect.fn("relay.agent_activity_publisher.publish_to_object")(function* ({
      credential,
      ...publish
    }) {
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": publish.environmentId,
        "relay.thread_id": publish.threadId,
        "relay.agent_activity.phase": publish.state?.phase ?? "deleted",
      });
      const answer = yield* objects
        .publish({
          userId: credential.userId,
          publish: { ...publish, credentialId: credential.credentialId },
        })
        .pipe(
          Effect.timeout(OBJECT_ANSWER_TIMEOUT),
          Effect.catch((error) =>
            Effect.logWarning("Activity object did not answer a publish", { error }).pipe(
              Effect.as("retry" as const),
            ),
          ),
        );
      if (answer === "accepted") return { ok: true, deliveries: [] };
      if (answer === "replayed") {
        return yield* new AgentActivityPublishReplayed({
          environmentId: publish.environmentId,
          threadId: publish.threadId,
        });
      }
      // `not_sender` too: the account is moving, and only one side may decide.
      return yield* new AgentActivityPublishRateLimited({
        retryAfterSeconds: OBJECT_RETRY_SECONDS,
      });
    }),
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
        "relay.thread_id": input.threadId,
        "relay.agent_activity.phase": input.state?.phase ?? "deleted",
      });
      // Retain terminal rows until cron pruning so completed threads remain visible alongside active ones.
      const applied = yield* rows.write(input);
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
      const now = yield* DateTime.now;
      const users = yield* Effect.forEach(
        deliveryTargets,
        ({ deliveryUser, targets }) =>
          publishForDeliveryUser({
            deliveryUser,
            targets,
            state: input.state,
            nowMs: now.epochMilliseconds,
          }),
        { concurrency: 4 },
      );
      yield* shadow.observePublish({ ...input, nowMs: now.epochMilliseconds, users });
      const deliveries = users.flatMap((user) => user.deliveries);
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
