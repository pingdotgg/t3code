import { deviceThreadKey } from "@t3tools/shared/deviceThreadMute";
import { and, eq } from "drizzle-orm";
import {
  RelayAgentActivityAggregateRow,
  RelayAgentActivityState,
  RelayAgentActivityAggregateState,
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
  isMutedForDevice,
  makeAggregateState,
  preferenceReplayBaseline,
  statusForPhase,
} from "./agentActivityAggregate.ts";
import { isExpiredAgentActivityState, notificationForActivity } from "./agentActivityPayloads.ts";
import {
  parsePreferences,
  alertForActivityRows,
  attentionTransitionRows,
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
  restoredRows: Schema.optional(Schema.Array(RelayAgentActivityAggregateRow)),
  restoredThreadKeys: Schema.optional(Schema.Array(Schema.String)),
});
export type FcmDeliveryJob = typeof FcmDeliveryJob.Type;
const decodePreferences = Schema.decodeUnknownOption(
  Schema.fromJsonString(RelayAgentAwarenessPreferences),
);
const decodePreviousActivity = Schema.decodeUnknownOption(
  Schema.fromJsonString(RelayAgentActivityAggregateState),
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

export function androidAlertForAggregate(input: {
  readonly previousAggregate: Pick<RelayAgentActivityAggregateState, "activities">;
  readonly nextAggregate: RelayAgentActivityAggregateState;
  readonly preferences: RelayAgentAwarenessPreferences;
  readonly nowMs: number;
}) {
  if (!input.preferences.notificationsEnabled) return null;
  const attention = attentionTransitionRows(input);
  const activities =
    attention.length > 0
      ? attention
      : terminalTransitionRows({ ...input, includeUnobserved: true });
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
      readonly restoredRows?: ReadonlyArray<RelayAgentActivityAggregateRow> | undefined;
      readonly restoredThreadKeys?: ReadonlyArray<string> | undefined;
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
          ...(input.restoredRows ? { restoredRows: input.restoredRows } : {}),
          ...(input.restoredThreadKeys ? { restoredThreadKeys: input.restoredThreadKeys } : {}),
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
      const preferences = parsePreferences(target.preferences_json);
      if (preferences === null) return;

      // Re-read at consumption to honor current links, tokens, preferences, and thread states.
      const states = preferences.liveActivitiesEnabled
        ? yield* rows.listForUser({ userId: job.userId })
        : [];
      const aggregate = makeAggregateState({
        mutedThreadKeys: preferences.mutedThreadKeys,
        activeStates: states,
        terminalState: null,
        nowMs: now.epochMilliseconds,
      });
      // A cleared card still has a delivery timestamp. Compare all queued threads against
      // an empty card so the first job cannot silently acknowledge another thread's alert.
      const previousAggregate = target.last_aggregate_json
        ? Option.getOrNull(decodePreviousActivity(target.last_aggregate_json))
        : target.last_live_activity_delivery_at && aggregate
          ? { activities: [] }
          : null;
      const canAlertAfterUnmute = (
        row: Pick<RelayAgentActivityState, "phase" | "updatedAt" | "threadId" | "environmentId">,
      ) => {
        if (row.phase !== "completed" && row.phase !== "failed") return true;
        const cutoff =
          preferences.unmutedAtByThread?.[deviceThreadKey(row.environmentId, row.threadId)];
        return !cutoff || Date.parse(row.updatedAt) > Date.parse(cutoff);
      };
      let alert: ReturnType<typeof androidAlertForState | typeof androidAlertForAggregate> = null;
      // Deletions update the card but must not consume another thread's pending completion alert.
      let acknowledgeAggregate =
        (job.state !== null && !isMutedForDevice(preferences.mutedThreadKeys, job.state)) ||
        job.replay === true ||
        aggregate === null;
      if (
        job.state &&
        !isMutedForDevice(preferences.mutedThreadKeys, job.state) &&
        preferences.notificationsEnabled
      ) {
        const state = yield* rows.getForUserThread({
          userId: job.userId,
          environmentId: job.state.environmentId,
          threadId: job.state.threadId,
        });
        if (
          !previousAggregate &&
          (!state || state.phase !== job.state.phase || state.updatedAt !== job.state.updatedAt)
        )
          return;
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
          deliveryUser?.liveActivitiesEnabled === true || !preferences.liveActivitiesEnabled;
        if (
          deliveryUser?.liveActivitiesEnabled &&
          preferences.liveActivitiesEnabled &&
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
          alert = androidAlertForAggregate({
            previousAggregate: {
              activities: previousAggregate.activities.filter(canAlertAfterUnmute),
            },
            nextAggregate: {
              ...aggregate,
              activities: aggregate.activities.filter(
                (row) => allowedEnvironments.has(row.environmentId) && canAlertAfterUnmute(row),
              ),
            },
            preferences: preferences,
            nowMs: now.epochMilliseconds,
          });
        } else if (
          deliveryUser?.notificationsEnabled &&
          state?.phase === job.state.phase &&
          canAlertAfterUnmute(state) &&
          state.updatedAt === job.state.updatedAt &&
          !isExpiredAgentActivityState(state, now.epochMilliseconds)
        ) {
          alert = androidAlertForState(state, preferences, now.epochMilliseconds);
        }
      }
      const displayedAggregate = preferences.liveActivitiesEnabled ? aggregate : null;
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
        yield* devices.markDelivery({
          userId: job.userId,
          deviceId: job.deviceId,
          kind: active ? "live_activity_update" : "live_activity_end",
          // Retain terminal rows as the baseline so finished-card replays cannot alert again.
          aggregate: preferenceReplayBaseline(
            previousAggregate,
            displayedAggregate,
            job.restoredThreadKeys,
            // The durable cutoff already silences pre-unmute completions. A replay may
            // read a newer terminal row before its notification job has run.
            job.restoredRows?.filter(
              (row) =>
                (row.phase !== "completed" && row.phase !== "failed") ||
                !preferences.unmutedAtByThread?.[deviceThreadKey(row.environmentId, row.threadId)],
            ) ??
              (job.restoredThreadKeys
                ? displayedAggregate?.activities.filter(
                    (row) =>
                      isMutedForDevice(job.restoredThreadKeys, row) &&
                      Date.parse(row.updatedAt) <= job.queuedAt,
                  )
                : undefined),
          ),
          deliveredAt: DateTime.formatIso(now),
        });
      }
    }),
  });
});

export const layer = Layer.effect(FcmDeliveries, make);
