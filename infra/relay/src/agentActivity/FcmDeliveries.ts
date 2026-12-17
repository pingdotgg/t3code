import { and, eq } from "drizzle-orm";
import {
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
import { makeAggregateState, statusForPhase } from "./agentActivityAggregate.ts";
import { isExpiredAgentActivityState, notificationForActivity } from "./agentActivityPayloads.ts";
import {
  alertForActivityRows,
  attentionTransitionRows,
  terminalTransitionRows,
  shouldAlertForActivity,
} from "./agentActivityAlerts.ts";

export const FcmDeliveryJob = Schema.Struct({
  userId: Schema.String,
  deviceId: Schema.String,
  token: Schema.String,
  environmentId: Schema.optional(Schema.String),
  threadId: Schema.optional(Schema.String),
  state: Schema.NullOr(RelayAgentActivityState),
  queuedAt: Schema.Number,
  replay: Schema.optional(Schema.Boolean),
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

function threadGroupForIds(environmentId: string, threadId: string): string {
  return JSON.stringify([environmentId, threadId]);
}

function workspaceGroupForActivity(activity: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly projectId?: string | undefined;
}): string {
  return JSON.stringify([activity.environmentId, activity.projectId ?? activity.threadId]);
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
    alert_group: threadGroupForIds(state.environmentId, state.threadId),
    ...(preferences.collapseNotificationsByWorkspace === true && state.projectId
      ? { alert_workspace_group: workspaceGroupForActivity(state) }
      : {}),
    alert_title: notification.title,
    alert_body: notification.body,
    alert_path: notification.deepLink,
  };
}

type AndroidAlertPayload = NonNullable<
  ReturnType<typeof androidAlertForState> | ReturnType<typeof androidAlertForAggregate>
>;

function buildAggregateAlert(
  activities: ReadonlyArray<RelayAgentActivityAggregateState["activities"][number]>,
  collapseByWorkspace: boolean,
) {
  const first = activities[0];
  const alert = alertForActivityRows(activities);
  if (!first || !alert) return null;
  if (activities.length === 1) {
    const notification = notificationForActivity(first);
    return {
      alert_id: JSON.stringify([first.environmentId, first.threadId, first.phase, first.updatedAt]),
      alert_group: threadGroupForIds(first.environmentId, first.threadId),
      ...(collapseByWorkspace && first.projectId
        ? { alert_workspace_group: workspaceGroupForActivity(first) }
        : {}),
      alert_title: notification.title,
      alert_body: notification.body,
      alert_path: notification.deepLink,
    };
  }
  const allHaveProjectId = activities.every((row) => row.projectId !== undefined);
  const workspaceGroups = new Set(activities.map(workspaceGroupForActivity));
  const sharedWorkspaceGroup =
    collapseByWorkspace && allHaveProjectId && workspaceGroups.size === 1
      ? [...workspaceGroups][0]
      : undefined;
  return {
    // Stable group IDs let the native handler deduplicate across jobs, retries, and row orders.
    alert_id: JSON.stringify(
      activities
        .map((row) => [row.environmentId, row.threadId, row.phase, row.updatedAt])
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ),
    ...(sharedWorkspaceGroup ? { alert_workspace_group: sharedWorkspaceGroup } : {}),
    alert_thread_groups: activities
      .map((row) => threadGroupForIds(row.environmentId, row.threadId))
      .join("\n"),
    alert_paths: activities.map((row) => row.deepLink).join("\n"),
    alert_title: alert.title,
    alert_body: alert.body,
    // Target the overview so one visible thread cannot suppress other threads' alerts.
    alert_path: "/",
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
  return buildAggregateAlert(
    activities,
    input.preferences.collapseNotificationsByWorkspace === true,
  );
}

export function androidAlertsForAggregate(input: {
  readonly previousAggregate: Pick<RelayAgentActivityAggregateState, "activities">;
  readonly nextAggregate: RelayAgentActivityAggregateState;
  readonly preferences: RelayAgentAwarenessPreferences;
  readonly nowMs: number;
}): ReadonlyArray<AndroidAlertPayload> {
  if (!input.preferences.notificationsEnabled) return [];
  const attention = attentionTransitionRows(input);
  const activities =
    attention.length > 0
      ? attention
      : terminalTransitionRows({ ...input, includeUnobserved: true });
  if (activities.length === 0) return [];
  const collapseByWorkspace = input.preferences.collapseNotificationsByWorkspace === true;
  if (!collapseByWorkspace || activities.length === 1) {
    const single = buildAggregateAlert(activities, collapseByWorkspace);
    return single ? [single] : [];
  }
  // When collapsing by workspace, split mixed-workspace batches into one delivery per workspace
  // so each workspace's existing alert is replaced instead of posting a generic fallback alert.
  const byWorkspace = new Map<
    string,
    Array<RelayAgentActivityAggregateState["activities"][number]>
  >();
  const ungrouped: Array<RelayAgentActivityAggregateState["activities"][number]> = [];
  for (const row of activities) {
    if (!row.projectId) {
      ungrouped.push(row);
      continue;
    }
    const key = workspaceGroupForActivity(row);
    const bucket = byWorkspace.get(key) ?? [];
    bucket.push(row);
    byWorkspace.set(key, bucket);
  }
  const results: Array<AndroidAlertPayload> = [];
  for (const bucket of byWorkspace.values()) {
    const built = buildAggregateAlert(bucket, true);
    if (built) results.push(built);
  }
  if (ungrouped.length > 0) {
    const built = buildAggregateAlert(ungrouped, false);
    if (built) results.push(built);
  }
  return results;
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
      readonly environmentId?: string;
      readonly threadId?: string;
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
      const environmentId = input.environmentId ?? input.state?.environmentId;
      const threadId = input.threadId ?? input.state?.threadId;
      yield* sender
        .send({
          userId: input.target.user_id,
          deviceId: input.target.device_id,
          token: input.target.push_token,
          ...(environmentId ? { environmentId } : {}),
          ...(threadId ? { threadId } : {}),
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
      const previousAggregate = target.last_aggregate_json
        ? Option.getOrNull(decodePreviousActivity(target.last_aggregate_json))
        : target.last_live_activity_delivery_at && aggregate
          ? { activities: [] }
          : null;
      let alerts: ReadonlyArray<AndroidAlertPayload> = [];
      let currentThreadState: RelayAgentActivityState | null | undefined;
      // Deletions update the card but must not consume another thread's pending completion alert.
      let acknowledgeAggregate = job.state !== null || job.replay === true || aggregate === null;
      if (job.state && preferences.value.notificationsEnabled) {
        const state = yield* rows.getForUserThread({
          userId: job.userId,
          environmentId: job.state.environmentId,
          threadId: job.state.threadId,
        });
        currentThreadState = state;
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
          alerts = androidAlertsForAggregate({
            previousAggregate,
            nextAggregate: {
              ...aggregate,
              activities: aggregate.activities.filter((row) =>
                allowedEnvironments.has(row.environmentId),
              ),
            },
            preferences: preferences.value,
            nowMs: now.epochMilliseconds,
          });
        } else if (
          deliveryUser?.notificationsEnabled &&
          state?.phase === job.state.phase &&
          state.updatedAt === job.state.updatedAt &&
          !isExpiredAgentActivityState(state, now.epochMilliseconds)
        ) {
          const single = androidAlertForState(state, preferences.value, now.epochMilliseconds);
          alerts = single ? [single] : [];
        }
      }
      const displayedAggregate = preferences.value.liveActivitiesEnabled ? aggregate : null;
      const active = (displayedAggregate?.activeCount ?? 0) > 0;
      const retractHandled = preferences.value.retractHandledNotifications === true;
      const dismissEnvironmentId = job.state?.environmentId ?? job.environmentId;
      const dismissThreadId = job.state?.threadId ?? job.threadId;
      let dismissThreadGroup: string | undefined;
      if (
        retractHandled &&
        preferences.value.notificationsEnabled &&
        job.replay !== true &&
        dismissEnvironmentId &&
        dismissThreadId &&
        (job.state === null || job.state.phase === "running" || job.state.phase === "starting")
      ) {
        const candidateGroup = threadGroupForIds(dismissEnvironmentId, dismissThreadId);
        const alertedGroups = new Set<string>(
          alerts.flatMap((entry) => [
            ...("alert_group" in entry && entry.alert_group ? [entry.alert_group] : []),
            ...("alert_thread_groups" in entry && entry.alert_thread_groups
              ? entry.alert_thread_groups.split("\n")
              : []),
          ]),
        );
        if (!alertedGroups.has(candidateGroup)) {
          // Revalidate current state so a delayed running/clear job cannot cancel a newer alert.
          const latestState =
            currentThreadState !== undefined
              ? currentThreadState
              : yield* rows.getForUserThread({
                  userId: job.userId,
                  environmentId: dismissEnvironmentId,
                  threadId: dismissThreadId,
                });
          if (
            latestState === null ||
            latestState.phase === "running" ||
            latestState.phase === "starting"
          ) {
            dismissThreadGroup = candidateGroup;
          }
        }
      }
      if (
        !displayedAggregate &&
        alerts.length === 0 &&
        !dismissThreadGroup &&
        !previousAggregate &&
        job.state !== null
      )
        return;
      const deliveries: ReadonlyArray<AndroidAlertPayload | null> =
        alerts.length > 0 ? alerts : [null];
      let unregistered = false;
      for (let index = 0; index < deliveries.length; index += 1) {
        const alert = deliveries[index] ?? null;
        const data: Record<string, string> = {
          t3_kind: "agent_activity",
          ...androidRecipientData(job.userId, job.deviceId, target.app_version),
          updated_at: String(now.epochMilliseconds),
          ...androidActivityData(displayedAggregate),
          ...alert,
          ...(retractHandled ? { retract_handled: "true" } : {}),
          ...(index === 0 && dismissThreadGroup
            ? { dismiss_thread_group: dismissThreadGroup }
            : {}),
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
          collapse: alert === null && !(index === 0 && dismissThreadGroup !== undefined),
          data: fitFcmData(data),
        });
        if (result.unregistered) {
          unregistered = true;
          break;
        }
      }
      if (unregistered) {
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
          aggregate: preferences.value.liveActivitiesEnabled ? aggregate : null,
          deliveredAt: DateTime.formatIso(now),
        });
      }
    }),
  });
});

export const layer = Layer.effect(FcmDeliveries, make);
