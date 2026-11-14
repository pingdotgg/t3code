import type {
  RelayAgentActivityAggregateState,
  RelayDeliveryKind,
  RelayLiveActivityRegistrationRequest,
} from "@t2code/contracts/relay";
import {
  RelayAgentActivityAggregateState as RelayAgentActivityAggregateStateSchema,
  RelayDeliveryKind as RelayDeliveryKindSchema,
} from "@t2code/contracts/relay";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { and, eq, gte, isNotNull, lt, or, sql } from "drizzle-orm";

import * as RelayDb from "../db.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import {
  relayEnvironmentLinks,
  relayLiveActivities,
  relayMobileDevices,
} from "../persistence/schema.ts";
import { MAX_AGENT_ACTIVITY_ROW_TTL_MS } from "./agentActivityPayloads.ts";

export class LiveActivityRegistrationPersistenceError extends Schema.TaggedError<LiveActivityRegistrationPersistenceError>()(
  "LiveActivityRegistrationPersistenceError",
  {
    userId: Schema.String,
    deviceId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to persist Live Activity registration for user ${this.userId} and device ${this.deviceId}.`;
  }
}

export class LiveActivityTargetListPersistenceError extends Schema.TaggedError<LiveActivityTargetListPersistenceError>()(
  "LiveActivityTargetListPersistenceError",
  {
    userId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to list Live Activity delivery targets for user ${this.userId}.`;
  }
}

export class LiveActivityEnvironmentTargetListPersistenceError extends Schema.TaggedError<LiveActivityEnvironmentTargetListPersistenceError>()(
  "LiveActivityEnvironmentTargetListPersistenceError",
  {
    environmentId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to list agent activity delivery targets for environment ${this.environmentId}.`;
  }
}

export class LiveActivityIdleTargetListPersistenceError extends Schema.TaggedError<LiveActivityIdleTargetListPersistenceError>()(
  "LiveActivityIdleTargetListPersistenceError",
  {
    deliveredBefore: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to list idle Live Activities delivered before ${this.deliveredBefore}.`;
  }
}

export class LiveActivityDeliveryMarkPersistenceError extends Schema.TaggedError<LiveActivityDeliveryMarkPersistenceError>()(
  "LiveActivityDeliveryMarkPersistenceError",
  {
    operation: Schema.Literals([
      "mark-delivery",
      "mark-start-queued",
      "clear-start-queued",
      "invalidate-delivery-token",
    ]),
    userId: Schema.String,
    deviceId: Schema.String,
    kind: Schema.NullOr(RelayDeliveryKindSchema),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to persist Live Activity state during ${this.operation} for user ${this.userId} and device ${this.deviceId}.`;
  }
}

// Pruned or unregistered devices must register again, or listTargets never sees their Live Activity.
export class LiveActivityDeviceNotRegisteredError extends Schema.TaggedError<LiveActivityDeviceNotRegisteredError>()(
  "LiveActivityDeviceNotRegisteredError",
  {
    deviceId: Schema.String,
  },
) {
  override get message(): string {
    return `Mobile device ${this.deviceId} is not registered.`;
  }
}

export class LiveActivityAggregatePrunePersistenceError extends Schema.TaggedError<LiveActivityAggregatePrunePersistenceError>()(
  "LiveActivityAggregatePrunePersistenceError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to clear expired Live Activity aggregates.";
  }
}

// Outlasts the finished-row display window, the only time an ended baseline still suppresses a replayed alert.
export const ENDED_LIVE_ACTIVITY_AGGREGATE_RETENTION_MINUTES = 60;

export interface DeviceRow {
  readonly user_id: string;
  readonly device_id: string;
  readonly platform: "ios" | "android";
  readonly ios_major_version: number | null;
  readonly app_version: string | null;
  readonly bundle_id: string | null;
  readonly aps_environment: "sandbox" | "production" | null;
  readonly push_token: string | null;
  readonly push_to_start_token: string | null;
  readonly preferences_json: string;
}

export interface LiveActivityRow {
  readonly activity_push_token: string | null;
  readonly remote_start_queued_at: string | null;
  readonly remote_started_at: string | null;
  readonly ended_at: string | null;
  readonly last_aggregate_json: string | null;
  readonly last_live_activity_delivery_at: string | null;
}

export type TargetRow = DeviceRow & LiveActivityRow;

export interface DeliveryTargetsForUser {
  readonly deliveryUser: EnvironmentLinks.AgentAwarenessDeliveryUserRecord;
  readonly targets: ReadonlyArray<TargetRow>;
}

export class LiveActivities extends Context.Service<
  LiveActivities,
  {
    readonly register: (input: {
      readonly userId: string;
      readonly registration: RelayLiveActivityRegistrationRequest;
    }) => Effect.Effect<
      void,
      LiveActivityRegistrationPersistenceError | LiveActivityDeviceNotRegisteredError
    >;
    readonly listTargets: (input: {
      readonly userId: string;
    }) => Effect.Effect<ReadonlyArray<TargetRow>, LiveActivityTargetListPersistenceError>;
    /** One query for publish fan-out: linked users who want agent activity, with their devices. */
    readonly listDeliveryTargetsForEnvironment: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
    }) => Effect.Effect<
      ReadonlyArray<DeliveryTargetsForUser>,
      LiveActivityEnvironmentTargetListPersistenceError
    >;
    readonly listIdleArmedTargets: (input: {
      readonly deliveredBefore: string;
    }) => Effect.Effect<
      ReadonlyArray<{ readonly user_id: string; readonly device_id: string }>,
      LiveActivityIdleTargetListPersistenceError
    >;
    readonly markDelivery: (input: {
      readonly userId: string;
      readonly deviceId: string;
      readonly kind: RelayDeliveryKind;
      readonly aggregate: RelayAgentActivityAggregateState | null;
      readonly deliveredAt: string;
    }) => Effect.Effect<void, LiveActivityDeliveryMarkPersistenceError>;
    readonly markStartQueued: (input: {
      readonly userId: string;
      readonly deviceId: string;
      readonly queuedAt: string;
    }) => Effect.Effect<void, LiveActivityDeliveryMarkPersistenceError>;
    readonly clearStartQueued: (input: {
      readonly userId: string;
      readonly deviceId: string;
    }) => Effect.Effect<void, LiveActivityDeliveryMarkPersistenceError>;
    readonly invalidateDeliveryToken: (input: {
      readonly userId: string;
      readonly deviceId: string;
      readonly kind: RelayDeliveryKind;
      readonly invalidatedAt: string;
    }) => Effect.Effect<void, LiveActivityDeliveryMarkPersistenceError>;
    readonly clearExpiredAggregates: Effect.Effect<
      void,
      LiveActivityAggregatePrunePersistenceError
    >;
  }
>()("t2code-relay/agentActivity/LiveActivities") {}

const decodeJsonString = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJsonValue = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const encodeRelayAgentActivityAggregateStateJson = Schema.encodeEffect(
  Schema.fromJsonString(RelayAgentActivityAggregateStateSchema),
);

const targetColumns = {
  device_id: relayMobileDevices.deviceId,
  user_id: relayMobileDevices.userId,
  platform: relayMobileDevices.platform,
  ios_major_version: relayMobileDevices.iosMajorVersion,
  app_version: relayMobileDevices.appVersion,
  bundle_id: relayMobileDevices.bundleId,
  aps_environment: relayMobileDevices.apsEnvironment,
  push_token: relayMobileDevices.pushToken,
  push_to_start_token: relayMobileDevices.pushToStartToken,
  preferences_json: relayMobileDevices.preferencesJson,
  activity_push_token: relayLiveActivities.activityPushToken,
  remote_start_queued_at: relayLiveActivities.remoteStartQueuedAt,
  remote_started_at: relayLiveActivities.remoteStartedAt,
  ended_at: relayLiveActivities.endedAt,
  last_aggregate_json: relayLiveActivities.lastAggregateJson,
  last_live_activity_delivery_at: relayLiveActivities.lastLiveActivityDeliveryAt,
};

const liveActivityJoin = and(
  eq(relayLiveActivities.userId, relayMobileDevices.userId),
  eq(relayLiveActivities.deviceId, relayMobileDevices.deviceId),
);

const normalizeTargetRows = <
  Row extends { preferences_json: unknown; last_aggregate_json: unknown },
>(
  rows: ReadonlyArray<Row>,
) =>
  Effect.forEach(
    rows,
    (row) =>
      Effect.all({
        preferences_json: encodeJsonValue(row.preferences_json),
        last_aggregate_json:
          row.last_aggregate_json === null
            ? Effect.succeed(null)
            : encodeJsonValue(row.last_aggregate_json),
      }).pipe(Effect.map((json) => ({ ...row, ...json }))),
    { concurrency: "unbounded" },
  );

function groupDeliveryTargetsByUser(
  rows: ReadonlyArray<
    TargetRow & {
      readonly notifications_enabled: boolean;
      readonly live_activities_enabled: boolean;
    }
  >,
): ReadonlyArray<DeliveryTargetsForUser> {
  const byUser = new Map<
    string,
    { deliveryUser: EnvironmentLinks.AgentAwarenessDeliveryUserRecord; targets: Array<TargetRow> }
  >();
  for (const { notifications_enabled, live_activities_enabled, ...target } of rows) {
    let entry = byUser.get(target.user_id);
    if (entry === undefined) {
      entry = {
        deliveryUser: {
          userId: target.user_id,
          notificationsEnabled: notifications_enabled,
          liveActivitiesEnabled: live_activities_enabled,
        },
        targets: [],
      };
      byUser.set(target.user_id, entry);
    }
    entry.targets.push(target);
  }
  return [...byUser.values()];
}

export const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;

  return LiveActivities.of({
    register: Effect.fn("relay.live_activities.register")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.mobile.device_id": input.registration.deviceId,
      });
      const registered = yield* Effect.gen(function* () {
        const updatedAt = DateTime.formatIso(yield* DateTime.now);
        const registration = input.registration;
        const [current] = yield* db
          .select({
            activityPushToken: relayLiveActivities.activityPushToken,
            remoteStartedAt: relayLiveActivities.remoteStartedAt,
          })
          .from(relayLiveActivities)
          .where(
            and(
              eq(relayLiveActivities.userId, input.userId),
              eq(relayLiveActivities.deviceId, registration.deviceId),
            ),
          );
        // Foreground token refresh must retain the original arming time or grace can swallow an owed end event.
        const armedAt =
          (current?.activityPushToken === registration.activityPushToken
            ? current.remoteStartedAt
            : null) ?? updatedAt;

        yield* db
          .update(relayLiveActivities)
          .set({
            activityPushToken: null,
            remoteStartQueuedAt: null,
            remoteStartedAt: null,
            endedAt: updatedAt,
            updatedAt,
          })
          .where(eq(relayLiveActivities.activityPushToken, registration.activityPushToken));

        yield* db
          .insert(relayLiveActivities)
          .values({
            userId: input.userId,
            deviceId: registration.deviceId,
            activityPushToken: registration.activityPushToken,
            remoteStartQueuedAt: null,
            remoteStartedAt: armedAt,
            endedAt: null,
            lastAggregateJson: null,
            lastLiveActivityDeliveryAt: null,
            createdAt: updatedAt,
            updatedAt,
          })
          .onConflictDoUpdate({
            target: [relayLiveActivities.userId, relayLiveActivities.deviceId],
            set: {
              activityPushToken: registration.activityPushToken,
              remoteStartQueuedAt: null,
              remoteStartedAt: armedAt,
              endedAt: null,
              lastAggregateJson: null,
              lastLiveActivityDeliveryAt: null,
              updatedAt,
            },
          });
        // Checked after the write, since the device prune skips devices with an armed card. That
        // narrows the race to a prune delete already running as this row commits; not a guarantee.
        const [device] = yield* db
          .select({ deviceId: relayMobileDevices.deviceId })
          .from(relayMobileDevices)
          .where(
            and(
              eq(relayMobileDevices.userId, input.userId),
              eq(relayMobileDevices.deviceId, registration.deviceId),
            ),
          );
        if (device) return true;
        yield* db
          .delete(relayLiveActivities)
          .where(
            and(
              eq(relayLiveActivities.userId, input.userId),
              eq(relayLiveActivities.deviceId, registration.deviceId),
              eq(relayLiveActivities.activityPushToken, registration.activityPushToken),
            ),
          );
        return false;
      }).pipe(
        Effect.mapError(
          (cause) =>
            new LiveActivityRegistrationPersistenceError({
              userId: input.userId,
              deviceId: input.registration.deviceId,
              cause,
            }),
        ),
      );
      if (!registered) {
        return yield* new LiveActivityDeviceNotRegisteredError({
          deviceId: input.registration.deviceId,
        });
      }
    }),

    listTargets: Effect.fn("relay.live_activities.list_targets")(function* (input) {
      return yield* db
        .select(targetColumns)
        .from(relayMobileDevices)
        .leftJoin(relayLiveActivities, liveActivityJoin)
        .where(eq(relayMobileDevices.userId, input.userId))
        .pipe(
          Effect.flatMap(normalizeTargetRows),
          Effect.mapError(
            (cause) =>
              new LiveActivityTargetListPersistenceError({
                userId: input.userId,
                cause,
              }),
          ),
        );
    }),

    listDeliveryTargetsForEnvironment: Effect.fn(
      "relay.live_activities.list_delivery_targets_for_environment",
    )(function* (input) {
      yield* Effect.annotateCurrentSpan({ "relay.environment_id": input.environmentId });
      return yield* db
        .select({
          ...targetColumns,
          notifications_enabled: relayEnvironmentLinks.notificationsEnabled,
          live_activities_enabled: relayEnvironmentLinks.liveActivitiesEnabled,
        })
        .from(relayEnvironmentLinks)
        .innerJoin(relayMobileDevices, eq(relayMobileDevices.userId, relayEnvironmentLinks.userId))
        .leftJoin(relayLiveActivities, liveActivityJoin)
        .where(EnvironmentLinks.agentAwarenessDeliveryUserKeyCondition(input))
        .pipe(
          Effect.flatMap(normalizeTargetRows),
          Effect.map(groupDeliveryTargetsByUser),
          Effect.mapError(
            (cause) =>
              new LiveActivityEnvironmentTargetListPersistenceError({
                environmentId: input.environmentId,
                cause,
              }),
          ),
        );
    }),

    listIdleArmedTargets: Effect.fn("relay.live_activities.list_idle_armed_targets")(
      function* (input) {
        return yield* db
          .select({
            user_id: relayLiveActivities.userId,
            device_id: relayLiveActivities.deviceId,
          })
          .from(relayLiveActivities)
          .where(
            and(
              isNotNull(relayLiveActivities.activityPushToken),
              sql`coalesce(${relayLiveActivities.lastLiveActivityDeliveryAt}, ${relayLiveActivities.remoteStartedAt}, ${relayLiveActivities.updatedAt}) < ${input.deliveredBefore}`,
            ),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new LiveActivityIdleTargetListPersistenceError({
                  deliveredBefore: input.deliveredBefore,
                  cause,
                }),
            ),
          );
      },
    ),

    markDelivery: Effect.fn("relay.live_activities.mark_delivery")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.mobile.device_id": input.deviceId,
        "relay.delivery.kind": input.kind,
      });
      yield* Effect.gen(function* () {
        const aggregateJson =
          input.aggregate === null
            ? null
            : yield* encodeRelayAgentActivityAggregateStateJson(input.aggregate).pipe(
                Effect.flatMap(decodeJsonString),
                Effect.map(Function.cast<unknown, RelayAgentActivityAggregateState>),
              );

        yield* db
          .insert(relayLiveActivities)
          .values({
            userId: input.userId,
            deviceId: input.deviceId,
            remoteStartedAt: input.kind === "live_activity_start" ? input.deliveredAt : null,
            remoteStartQueuedAt: null,
            endedAt: input.kind === "live_activity_end" ? input.deliveredAt : null,
            lastAggregateJson: aggregateJson,
            lastLiveActivityDeliveryAt: input.deliveredAt,
            createdAt: input.deliveredAt,
            updatedAt: input.deliveredAt,
          })
          .onConflictDoUpdate({
            target: [relayLiveActivities.userId, relayLiveActivities.deviceId],
            set: {
              // Starts create new activity generations; only plain updates can reuse the previous update token.
              activityPushToken:
                input.kind === "live_activity_update"
                  ? sql`${relayLiveActivities.activityPushToken}`
                  : null,
              remoteStartedAt:
                input.kind === "live_activity_start"
                  ? input.deliveredAt
                  : sql`coalesce(
                      ${relayLiveActivities.remoteStartedAt},
                      excluded.remote_started_at
                    )`,
              remoteStartQueuedAt: null,
              endedAt:
                input.kind === "live_activity_start"
                  ? null
                  : input.kind === "live_activity_end"
                    ? input.deliveredAt
                    : relayLiveActivities.endedAt,
              lastAggregateJson: aggregateJson,
              lastLiveActivityDeliveryAt: input.deliveredAt,
              updatedAt: input.deliveredAt,
            },
          });
      }).pipe(
        Effect.mapError(
          (cause) =>
            new LiveActivityDeliveryMarkPersistenceError({
              operation: "mark-delivery",
              userId: input.userId,
              deviceId: input.deviceId,
              kind: input.kind,
              cause,
            }),
        ),
      );
    }),

    markStartQueued: Effect.fn("relay.live_activities.mark_start_queued")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.mobile.device_id": input.deviceId,
      });
      yield* db
        .insert(relayLiveActivities)
        .values({
          userId: input.userId,
          deviceId: input.deviceId,
          remoteStartQueuedAt: input.queuedAt,
          remoteStartedAt: null,
          endedAt: null,
          createdAt: input.queuedAt,
          updatedAt: input.queuedAt,
        })
        .onConflictDoUpdate({
          target: [relayLiveActivities.userId, relayLiveActivities.deviceId],
          set: {
            remoteStartQueuedAt: sql`coalesce(
              ${relayLiveActivities.remoteStartQueuedAt},
              excluded.remote_start_queued_at
            )`,
            endedAt: null,
            updatedAt: input.queuedAt,
          },
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new LiveActivityDeliveryMarkPersistenceError({
                operation: "mark-start-queued",
                userId: input.userId,
                deviceId: input.deviceId,
                kind: null,
                cause,
              }),
          ),
        );
    }),

    clearStartQueued: Effect.fn("relay.live_activities.clear_start_queued")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.mobile.device_id": input.deviceId,
      });
      yield* db
        .update(relayLiveActivities)
        .set({ remoteStartQueuedAt: null })
        .where(
          and(
            eq(relayLiveActivities.userId, input.userId),
            eq(relayLiveActivities.deviceId, input.deviceId),
          ),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new LiveActivityDeliveryMarkPersistenceError({
                operation: "clear-start-queued",
                userId: input.userId,
                deviceId: input.deviceId,
                kind: null,
                cause,
              }),
          ),
        );
    }),

    invalidateDeliveryToken: Effect.fn("relay.live_activities.invalidate_delivery_token")(
      function* (input) {
        yield* Effect.annotateCurrentSpan({
          "relay.mobile.device_id": input.deviceId,
          "relay.delivery.kind": input.kind,
        });
        yield* Effect.gen(function* () {
          if (input.kind === "push_notification") {
            yield* db
              .update(relayMobileDevices)
              .set({
                pushToken: null,
                updatedAt: input.invalidatedAt,
              })
              .where(
                and(
                  eq(relayMobileDevices.userId, input.userId),
                  eq(relayMobileDevices.deviceId, input.deviceId),
                ),
              );
            return;
          }

          if (input.kind === "live_activity_start") {
            yield* db
              .update(relayMobileDevices)
              .set({
                pushToStartToken: null,
                updatedAt: input.invalidatedAt,
              })
              .where(
                and(
                  eq(relayMobileDevices.userId, input.userId),
                  eq(relayMobileDevices.deviceId, input.deviceId),
                ),
              );
            yield* db
              .update(relayLiveActivities)
              .set({
                remoteStartQueuedAt: null,
                updatedAt: input.invalidatedAt,
              })
              .where(
                and(
                  eq(relayLiveActivities.userId, input.userId),
                  eq(relayLiveActivities.deviceId, input.deviceId),
                ),
              );
            return;
          }

          yield* db
            .update(relayLiveActivities)
            .set({
              activityPushToken: null,
              remoteStartQueuedAt: null,
              remoteStartedAt: null,
              endedAt: input.invalidatedAt,
              updatedAt: input.invalidatedAt,
            })
            .where(
              and(
                eq(relayLiveActivities.userId, input.userId),
                eq(relayLiveActivities.deviceId, input.deviceId),
              ),
            );
        }).pipe(
          Effect.mapError(
            (cause) =>
              new LiveActivityDeliveryMarkPersistenceError({
                operation: "invalidate-delivery-token",
                userId: input.userId,
                deviceId: input.deviceId,
                kind: input.kind,
                cause,
              }),
          ),
        );
      },
    ),

    clearExpiredAggregates: Effect.gen(function* () {
      const now = yield* DateTime.now;
      const endedBefore = DateTime.formatIso(
        DateTime.subtract(now, { minutes: ENDED_LIVE_ACTIVITY_AGGREGATE_RETENTION_MINUTES }),
      );
      const expiredBefore = DateTime.formatIso(
        DateTime.subtract(now, { milliseconds: MAX_AGENT_ACTIVITY_ROW_TTL_MS }),
      );
      yield* Effect.annotateCurrentSpan({
        "relay.live_activities_prune.ended_before": endedBefore,
        "relay.live_activities_prune.expired_before": expiredBefore,
      });
      yield* db
        .update(relayLiveActivities)
        .set({ lastAggregateJson: null })
        .where(
          and(
            isNotNull(relayLiveActivities.lastAggregateJson),
            or(
              lt(relayLiveActivities.updatedAt, expiredBefore),
              and(
                lt(relayLiveActivities.updatedAt, endedBefore),
                // Android updates keep the old endedAt, so a later delivery means the card is live again.
                gte(relayLiveActivities.endedAt, relayLiveActivities.lastLiveActivityDeliveryAt),
              ),
            ),
          ),
        );
    }).pipe(
      Effect.mapError((cause) => new LiveActivityAggregatePrunePersistenceError({ cause })),
      Effect.withSpan("relay.live_activities.clear_expired_aggregates"),
    ),
  });
});

export const layer = Layer.effect(LiveActivities, make);
