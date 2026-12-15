import { and, eq } from "drizzle-orm";
import {
  RelayAgentActivityState,
  type RelayAgentActivityAggregateRow,
  RelayAgentAwarenessPreferences,
  type RelayDeliveryResult,
} from "@t3tools/contracts/relay";
import * as Digest from "effect/crypto/Digest";
import type * as PlatformError from "effect/PlatformError";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import { relayMobileDevices } from "../persistence/schema.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as AgentActivityRows from "./AgentActivityRows.ts";
import * as LiveActivities from "./LiveActivities.ts";
import * as FcmDeliveryQueueSender from "./FcmDeliveryQueueSender.ts";
import * as FcmClient from "./FcmClient.ts";
import { androidActivityData, androidRecipientData, fitFcmData } from "./fcmPayloads.ts";
import {
  aggregateRowForState,
  makeAggregateState,
  statusForPhase,
} from "./agentActivityAggregate.ts";
import {
  isExpiredAgentActivityState,
  isTerminalPhase,
  notificationForActivity,
} from "./agentActivityPayloads.ts";
import {
  alertForActivityRows,
  attentionTransitionRows,
  isFreshTerminalNotification,
  terminalTransitionRows,
  shouldAlertForActivity,
} from "./agentActivityAlerts.ts";

export const FcmDeliveryJob = Schema.Struct({
  userId: Schema.String,
  deviceId: Schema.String,
  token: Schema.String,
  state: Schema.NullOr(RelayAgentActivityState),
  queuedAt: Schema.Number,
  replay: Schema.optional(Schema.Boolean),
});
export type FcmDeliveryJob = typeof FcmDeliveryJob.Type;
const decodePreferences = Schema.decodeUnknownOption(
  Schema.fromJsonString(RelayAgentAwarenessPreferences),
);
const decodePreviousActivity = Schema.decodeUnknownOption(
  Schema.fromJsonString(LiveActivities.DeliveryBaseline),
);

export class FcmDeliveryError extends Schema.TaggedError<FcmDeliveryError>()("FcmDeliveryError", {
  operation: Schema.Literals(["enqueue", "invalidate-token"]),
  cause: Schema.Defect(),
}) {
  override get message() {
    return `Failed to ${this.operation} Android notification delivery.`;
  }
}

export function androidAlertForState(
  state: RelayAgentActivityState,
  preferences: RelayAgentAwarenessPreferences,
  nowMs: number,
) {
  if (!shouldAlertForActivity({ ...state, preferences, nowMs })) return null;
  const notification = notificationForActivity({ ...state, status: statusForPhase(state.phase) });
  return {
    alert_id: JSON.stringify([state.environmentId, state.threadId, state.phase, state.updatedAt]),
    alert_group: JSON.stringify([state.environmentId, state.threadId]),
    alert_title: notification.title,
    alert_body: notification.body,
    alert_path: notification.deepLink,
  };
}

function resultKey(
  row: Pick<RelayAgentActivityState, "environmentId" | "threadId" | "phase" | "updatedAt">,
) {
  return JSON.stringify([row.environmentId, row.threadId, row.phase, row.updatedAt]);
}

const decodeResultKey = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.String])),
);

// Turning off the card clears its rows without re-reading them. Alerts can still be enabled.
function clearedCardBaseline(stored: typeof LiveActivities.DeliveryBaseline.Type, nowMs: number) {
  const alertedResults = stored.alertedResults?.filter((key) => {
    const result = decodeResultKey(key);
    return Option.isSome(result) && isFreshTerminalNotification(result.value[3], nowMs);
  });
  return alertedResults?.length
    ? { ...stored, activeCount: 0, activities: [], alertedResults }
    : null;
}

function androidAlertForAggregate(activities: ReadonlyArray<RelayAgentActivityAggregateRow>) {
  const first = activities[0];
  const alert = alertForActivityRows(activities);
  if (!first || !alert) return null;
  if (activities.length === 1) {
    const notification = notificationForActivity(first);
    return {
      alert_id: JSON.stringify([first.environmentId, first.threadId, first.phase, first.updatedAt]),
      alert_group: JSON.stringify([first.environmentId, first.threadId]),
      alert_title: notification.title,
      alert_body: notification.body,
      alert_path: notification.deepLink,
    };
  }
  return {
    // Stable group IDs let the native handler deduplicate across jobs, retries, and row orders.
    alert_id: JSON.stringify(
      activities
        .map((row) => [row.environmentId, row.threadId, row.phase, row.updatedAt])
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ),
    alert_title: alert.title,
    alert_body: alert.body,
    // Target the overview so one visible thread cannot suppress other threads' alerts.
    alert_path: "/",
  };
}

// Most Android devices have both alerts and the ongoing card turned off. Processing such a job
// would only re-read the device and stop, so skip it unless it must clear a card or replay.
function showsNothing(input: {
  readonly target: LiveActivities.TargetRow;
  readonly state: RelayAgentActivityState | null;
  readonly replay?: boolean;
}) {
  return Option.match(decodePreferences(input.target.preferences_json), {
    onNone: () => true,
    onSome: (preferences) =>
      !preferences.notificationsEnabled &&
      !preferences.liveActivitiesEnabled &&
      input.state !== null &&
      input.replay !== true &&
      !input.target.last_aggregate_json,
  });
}

export class FcmDeliveries extends Context.Service<
  FcmDeliveries,
  {
    readonly enqueue: (input: {
      readonly target: LiveActivities.TargetRow;
      readonly state: RelayAgentActivityState | null;
      readonly replay?: boolean;
    }) => Effect.Effect<RelayDeliveryResult | null, FcmDeliveryError>;
    readonly process: (
      job: FcmDeliveryJob,
    ) => Effect.Effect<
      void,
      | FcmDeliveryError
      | FcmClient.FcmClientError
      | PlatformError.PlatformError
      | LiveActivities.LiveActivityTargetListPersistenceError
      | LiveActivities.LiveActivityDeliveryMarkPersistenceError
      | AgentActivityRows.AgentActivityRowListPersistenceError
      | EnvironmentLinks.EnvironmentLinkLookupPersistenceError
      | EnvironmentLinks.EnvironmentLinkUserListPersistenceError
    >;
  }
>()("t3code-relay/agentActivity/FcmDeliveries") {}

const make = Effect.gen(function* () {
  const config = yield* RelayConfiguration.RelayConfiguration;
  const crypto = yield* Digest.Digest;
  const sender = yield* FcmDeliveryQueueSender.FcmDeliveryQueueSender;
  const client = yield* FcmClient.FcmClient;
  const devices = yield* LiveActivities.LiveActivities;
  const rows = yield* AgentActivityRows.AgentActivityRows;
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  const db = yield* RelayDb.RelayDb;

  return FcmDeliveries.of({
    enqueue: Effect.fn("relay.fcm.enqueue")(function* (input) {
      if (input.target.platform !== "android" || !input.target.push_token) return null;
      if (showsNothing(input)) return null;
      if (!config.fcmServiceAccount) {
        yield* Effect.logWarning("Android notifications are not configured for this relay");
        return {
          deviceId: input.target.device_id,
          kind: "push_notification",
          ok: false,
          apnsStatus: null,
          apnsReason: null,
          apnsId: null,
        };
      }
      const now = yield* DateTime.now;
      yield* sender
        .send({
          userId: input.target.user_id,
          deviceId: input.target.device_id,
          token: input.target.push_token,
          state: input.state,
          ...(input.replay ? { replay: true } : {}),
          queuedAt: now.epochMilliseconds,
        })
        .pipe(Effect.mapError((cause) => new FcmDeliveryError({ operation: "enqueue", cause })));
      return {
        deviceId: input.target.device_id,
        kind: "push_notification",
        ok: true,
        queued: true,
        apnsStatus: null,
        apnsReason: null,
        apnsId: null,
      };
    }),
    process: Effect.fn("relay.fcm.process")(function* (job) {
      const now = yield* DateTime.now;
      if (now.epochMilliseconds - job.queuedAt > 5 * 60_000) return;
      const targets = yield* devices.listTargets({ userId: job.userId });
      const target = targets.find(
        (device) =>
          device.device_id === job.deviceId &&
          device.platform === "android" &&
          device.push_token === job.token,
      );
      if (!target) return;
      const preferences = decodePreferences(target.preferences_json);
      if (Option.isNone(preferences)) return;

      // Re-read at consumption to honor current links, tokens, preferences, and thread states.
      const states = preferences.value.liveActivitiesEnabled
        ? yield* rows.listForUser({ userId: job.userId })
        : [];
      const aggregate = makeAggregateState({
        activeStates: states,
        terminalState: null,
        nowMs: now.epochMilliseconds,
      });
      // A cleared card still has a delivery timestamp. Compare all queued threads against
      // an empty card so the first job cannot silently acknowledge another thread's alert.
      const stored = target.last_aggregate_json
        ? Option.getOrNull(decodePreviousActivity(target.last_aggregate_json))
        : null;
      const previousAggregate = stored?.activities.length
        ? stored
        : target.last_live_activity_delivery_at && aggregate
          ? { activities: [] }
          : null;
      const alertedResults = new Set(stored?.alertedResults);
      let alert: ReturnType<typeof androidAlertForState | typeof androidAlertForAggregate> = null;
      // Deletions update the card but must not consume another thread's pending completion alert.
      let acknowledgeAggregate = job.state !== null || job.replay === true || aggregate === null;
      if (job.state && preferences.value.notificationsEnabled) {
        const state = yield* rows.getForUserThread({
          userId: job.userId,
          environmentId: job.state.environmentId,
          threadId: job.state.threadId,
        });
        const current = state?.phase === job.state.phase && state.updatedAt === job.state.updatedAt;
        if (!previousAggregate && !current) return;
        const link = yield* links.getForUser({
          userId: job.userId,
          environmentId: job.state.environmentId,
        });
        const deliveryUsers = link
          ? yield* links.listDeliveryUsersForEnvironment({
              environmentId: job.state.environmentId,
              environmentPublicKey: link.environmentPublicKey,
            })
          : [];
        const deliveryUser = deliveryUsers.find((user) => user.userId === job.userId);
        // Notification-only jobs must not acknowledge another environment's pending card transitions.
        acknowledgeAggregate =
          deliveryUser?.liveActivitiesEnabled === true || !preferences.value.liveActivitiesEnabled;
        if (
          deliveryUser?.liveActivitiesEnabled &&
          preferences.value.liveActivitiesEnabled &&
          previousAggregate &&
          aggregate
        ) {
          const environmentIds = [...new Set(aggregate.activities.map((row) => row.environmentId))];
          const allowedEnvironments = new Set<string>();
          for (const environmentId of environmentIds) {
            const environmentLink = yield* links.getForUser({
              userId: job.userId,
              environmentId,
            });
            if (!environmentLink) continue;
            const users = yield* links.listDeliveryUsersForEnvironment({
              environmentId,
              environmentPublicKey: environmentLink.environmentPublicKey,
            });
            if (users.some((user) => user.userId === job.userId && user.notificationsEnabled)) {
              allowedEnvironments.add(environmentId);
            }
          }
          const activities = aggregate.activities.filter((row) =>
            allowedEnvironments.has(row.environmentId),
          );
          // Active rows can fill the card. Still consider this job's result for the alert.
          if (
            deliveryUser.notificationsEnabled &&
            current &&
            isTerminalPhase(state) &&
            !aggregate.activities.some(
              (row) => row.environmentId === state.environmentId && row.threadId === state.threadId,
            )
          ) {
            activities.push(aggregateRowForState(state));
          }
          const transition = {
            previousAggregate,
            nextAggregate: { ...aggregate, activities },
            preferences: preferences.value,
            nowMs: now.epochMilliseconds,
          };
          const attention = attentionTransitionRows(transition);
          const selected =
            attention.length > 0
              ? attention
              : terminalTransitionRows({ ...transition, includeUnobserved: true }).filter(
                  (row) => !alertedResults.has(resultKey(row)),
                );
          alert = androidAlertForAggregate(selected);
          if (alert && attention.length === 0) {
            for (const row of selected) alertedResults.add(resultKey(row));
          }
        } else if (
          deliveryUser?.notificationsEnabled &&
          current &&
          !isExpiredAgentActivityState(state, now.epochMilliseconds)
        ) {
          alert = androidAlertForState(state, preferences.value, now.epochMilliseconds);
        }
      }
      const displayedAggregate = preferences.value.liveActivitiesEnabled ? aggregate : null;
      const active = (displayedAggregate?.activeCount ?? 0) > 0;
      if (!displayedAggregate && !alert && !previousAggregate && job.state !== null) return;
      const data: Record<string, string> = {
        t3_kind: "agent_activity",
        ...androidRecipientData(job.userId, job.deviceId, target.app_version),
        updated_at: String(now.epochMilliseconds),
        ...androidActivityData(displayedAggregate),
        ...alert,
      };
      if (alert) {
        // Hash the full stable group identity to stay within the payload budget.
        const digest = yield* crypto.digest(
          Digest.sha256,
          new TextEncoder().encode(alert.alert_id),
        );
        data.alert_id = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
      }
      const result = yield* client.send({
        token: job.token,
        packageName: target.bundle_id,
        alert: alert !== null,
        data: fitFcmData(data),
      });
      if (result.unregistered) {
        yield* db
          .update(relayMobileDevices)
          .set({ pushToken: null })
          .where(
            and(
              eq(relayMobileDevices.userId, job.userId),
              eq(relayMobileDevices.deviceId, job.deviceId),
              eq(relayMobileDevices.pushToken, job.token),
            ),
          )
          .pipe(
            Effect.mapError(
              (cause) => new FcmDeliveryError({ operation: "invalidate-token", cause }),
            ),
          );
      } else if (acknowledgeAggregate) {
        // A retry can regroup the same results under a different Android alert ID.
        const recent = states
          .filter(
            (row) =>
              isTerminalPhase(row) &&
              isFreshTerminalNotification(row.updatedAt, now.epochMilliseconds),
          )
          .map(resultKey)
          .filter((key) => alertedResults.has(key));
        let baseline: typeof LiveActivities.DeliveryBaseline.Type | null = aggregate;
        if (aggregate && recent.length > 0) {
          baseline = { ...aggregate, alertedResults: recent };
        } else if (
          stored &&
          !preferences.value.liveActivitiesEnabled &&
          preferences.value.notificationsEnabled
        ) {
          baseline = clearedCardBaseline(stored, now.epochMilliseconds);
        }
        yield* devices.markDelivery({
          userId: job.userId,
          deviceId: job.deviceId,
          kind: active ? "live_activity_update" : "live_activity_end",
          // Retain terminal rows as the baseline so finished-card replays cannot alert again.
          aggregate: baseline,
          deliveredAt: DateTime.formatIso(now),
        });
      }
    }),
  });
});

export const layer = Layer.effect(FcmDeliveries, make);
