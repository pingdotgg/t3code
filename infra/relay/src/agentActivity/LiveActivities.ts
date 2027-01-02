import type {
  RelayAgentActivityAggregateState,
  RelayDeliveryKind,
  RelayLiveActivityRegistrationRequest,
} from "@t3tools/contracts/relay";
import {
  RelayAgentActivityAggregateState as RelayAgentActivityAggregateStateSchema,
  RelayDeliveryKind as RelayDeliveryKindSchema,
} from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { and, eq, gte, isNotNull, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";

import * as RelayDb from "../db.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import { PLAN_SEPARATELY } from "../persistence/planSeparately.ts";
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
      "claim-delivery",
      "release-delivery",
      "mark-delivery",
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
  readonly delivery_in_flight?: boolean;
  readonly activity_push_token: string | null;
  readonly remote_started_at: string | null;
  readonly ended_at: string | null;
  readonly last_aggregate_json: string | null;
  readonly last_live_activity_delivery_at: string | null;
}

export type TargetRow = DeviceRow & LiveActivityRow;

// APNs can drop trailing rows. Keep the full aggregate for deduplication and alert transitions.
export const DeliveryHistory = Schema.Struct({
  ...RelayAgentActivityAggregateStateSchema.fields,
  fittedRowCount: Schema.optionalKey(Schema.Int),
  liveActivityEnvironmentId: Schema.optionalKey(Schema.String),
});

// Order replays and successful writes on the same clock, even across workers
// and connection pool waits. Stories substitute their simulated time.
export const DeliveryTime = Context.Reference<
  (timestamp: SQL) => Effect.Effect<string | SQL<string>>
>("t3code-relay/agentActivity/LiveActivities/DeliveryTime", {
  defaultValue: () => (timestamp) =>
    Effect.succeed(
      sql<string>`to_char(${timestamp} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
    ),
});

export const DELIVERY_RENEWAL_MS = 20_000;

interface DeliveryLease {
  readonly renew: Effect.Effect<boolean, LiveActivityDeliveryMarkPersistenceError>;
}

export interface DeliveryClaim {
  readonly userId: string;
  readonly deviceId: string;
  readonly token: string;
  readonly owner: string;
}

const sameCard = (claim: DeliveryClaim) =>
  and(
    eq(relayLiveActivities.userId, claim.userId),
    eq(relayLiveActivities.deviceId, claim.deviceId),
    eq(relayLiveActivities.activityPushToken, claim.token),
  );

const heldBy = (claim: DeliveryClaim) =>
  eq(sql`split_part(${relayLiveActivities.deliveryClaimedAt}, '/', 2)`, claim.owner);

export const ownsDelivery = (claim: DeliveryClaim) => and(sameCard(claim), heldBy(claim));

export interface DeliveryTargetsForUser {
  readonly deliveryUser: EnvironmentLinks.AgentAwarenessDeliveryUserRecord;
  readonly targets: ReadonlyArray<TargetRow>;
}

export class LiveActivities extends Context.Service<
  LiveActivities,
  {
    readonly registrationTime: (input: {
      readonly userId: string;
      readonly deviceId: string;
    }) => Effect.Effect<DateTime.DateTime, LiveActivityRegistrationPersistenceError>;
    readonly register: (input: {
      readonly registeredAt: DateTime.DateTime;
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
    readonly listIdleArmedTargets: (input: { readonly deliveredBefore: string }) => Effect.Effect<
      ReadonlyArray<{
        readonly user_id: string;
        readonly device_id: string;
        readonly selected_at: string;
      }>,
      LiveActivityIdleTargetListPersistenceError
    >;
    readonly claimDelivery: (
      input: DeliveryClaim,
    ) => Effect.Effect<
      DeliveryLease | undefined,
      LiveActivityDeliveryMarkPersistenceError,
      Scope.Scope
    >;
    readonly releaseDelivery: (
      input: DeliveryClaim,
    ) => Effect.Effect<void, LiveActivityDeliveryMarkPersistenceError>;
    readonly markDelivery: (input: {
      readonly claim?: DeliveryClaim & {
        readonly previous: {
          readonly activity_updated_at: string;
          readonly remote_started_at: string | null;
          readonly last_live_activity_delivery_at: string | null;
        };
      };
      readonly userId: string;
      readonly deviceId: string;
      readonly kind: Exclude<RelayDeliveryKind, "live_activity_start">;
      readonly aggregate: typeof DeliveryHistory.Type | null;
      readonly deliveredAt: string;
    }) => Effect.Effect<void, LiveActivityDeliveryMarkPersistenceError>;
    readonly invalidateDeliveryToken: (input: {
      readonly claim?: DeliveryClaim;
      readonly userId: string;
      readonly deviceId: string;
      readonly kind: Exclude<RelayDeliveryKind, "live_activity_start">;
      readonly invalidatedAt: string;
    }) => Effect.Effect<void, LiveActivityDeliveryMarkPersistenceError>;
    readonly clearExpiredAggregates: Effect.Effect<
      void,
      LiveActivityAggregatePrunePersistenceError
    >;
  }
>()("t3code-relay/agentActivity/LiveActivities") {}

const decodeJsonString = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJsonValue = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const encodeRelayAgentActivityAggregateStateJson = Schema.encodeEffect(
  Schema.fromJsonString(DeliveryHistory),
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
  remote_started_at: relayLiveActivities.remoteStartedAt,
  ended_at: relayLiveActivities.endedAt,
  last_aggregate_json: relayLiveActivities.lastAggregateJson,
  last_live_activity_delivery_at: relayLiveActivities.lastLiveActivityDeliveryAt,
};

const liveActivityJoin = and(
  eq(relayLiveActivities.userId, relayMobileDevices.userId),
  eq(relayLiveActivities.deviceId, relayMobileDevices.deviceId),
);

// These subqueries take their tables' names, so `targetColumns` reads from them too.
const devicesOfLinkedUser = new QueryBuilder()
  .select()
  .from(relayMobileDevices)
  .where(eq(relayMobileDevices.userId, relayEnvironmentLinks.userId))
  .offset(PLAN_SEPARATELY)
  .as("relay_mobile_devices");

const liveActivityOfDevice = new QueryBuilder()
  .select()
  .from(relayLiveActivities)
  .where(liveActivityJoin)
  .offset(PLAN_SEPARATELY)
  .as("relay_live_activities");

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

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const deliveryTime = yield* DeliveryTime;
  const replayTime = deliveryTime(sql`statement_timestamp()`);
  const writeTime = deliveryTime(sql`clock_timestamp()`);

  return LiveActivities.of({
    registrationTime: Effect.fn("relay.live_activities.registration_time")(function* (input) {
      const [elapsed, [row]] = yield* db
        .execute<{ at: string }>(sql`select ${yield* replayTime}::text as "at"`, "objects")
        .pipe(
          Effect.timed,
          Effect.mapError(
            (cause) => new LiveActivityRegistrationPersistenceError({ ...input, cause }),
          ),
        );
      // A send can succeed while this query waits for a connection. Subtract the
      // full round trip so an ambiguous overlap favors the successful delivery.
      return DateTime.subtractDuration(DateTime.makeUnsafe(row!.at), elapsed);
    }),

    register: Effect.fn("relay.live_activities.register")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.mobile.device_id": input.registration.deviceId,
      });
      const registered = yield* Effect.gen(function* () {
        const updatedAt = DateTime.formatIso(input.registeredAt);
        const registration = input.registration;
        const sameToken = sql`${relayLiveActivities.activityPushToken} = excluded.activity_push_token`;

        yield* db
          .update(relayLiveActivities)
          .set({
            activityPushToken: null,
            deliveryClaimedAt: null,
            remoteStartedAt: null,
            endedAt: updatedAt,
            updatedAt,
          })
          .where(
            and(
              eq(relayLiveActivities.activityPushToken, registration.activityPushToken),
              or(
                ne(relayLiveActivities.userId, input.userId),
                ne(relayLiveActivities.deviceId, registration.deviceId),
              ),
            ),
          );

        yield* db
          .insert(relayLiveActivities)
          .values({
            userId: input.userId,
            deviceId: registration.deviceId,
            activityPushToken: registration.activityPushToken,
            deliveryClaimedAt: null,
            remoteStartedAt: updatedAt,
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
              // Same-token refreshes must neither admit a second sender nor restart the grace period.
              deliveryClaimedAt: sql`case when ${sameToken} then ${relayLiveActivities.deliveryClaimedAt} end`,
              remoteStartedAt: sql`coalesce(case when ${sameToken} then ${relayLiveActivities.remoteStartedAt} end, excluded.remote_started_at)`,
              endedAt: null,
              lastAggregateJson: null,
              lastLiveActivityDeliveryAt: null,
              updatedAt,
            },
            // A successful send can overtake registration before this upsert.
            setWhere: sql`${relayLiveActivities.activityPushToken} is distinct from excluded.activity_push_token
              or ${relayLiveActivities.lastLiveActivityDeliveryAt} is null
              or ${relayLiveActivities.updatedAt} < excluded.updated_at`,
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
        .select({
          ...targetColumns,
          delivery_in_flight: sql<boolean>`${relayLiveActivities.deliveryClaimedAt} is not null`,
        })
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
        .crossJoinLateral(devicesOfLinkedUser)
        .leftJoinLateral(liveActivityOfDevice, sql`true`)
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
            selected_at: sql<string>`(select ${yield* replayTime}::text)`,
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

    // Reserve just this card without a transaction around APNs. The database clock
    // determines expiry. A stable suffix keeps the same owner across renewals.
    claimDelivery: Effect.fn("relay.live_activities.claim_delivery")(function* (input) {
      const claimError = (cause: unknown) =>
        new LiveActivityDeliveryMarkPersistenceError({
          operation: "claim-delivery",
          userId: input.userId,
          deviceId: input.deviceId,
          kind: null,
          cause,
        });
      const lease = Effect.map(writeTime, (at) => sql<string>`${at} || '/' || ${input.owner}`);
      const [acquired] = yield* db
        .update(relayLiveActivities)
        .set({ deliveryClaimedAt: yield* lease })
        .where(
          and(
            sameCard(input),
            or(
              isNull(relayLiveActivities.deliveryClaimedAt),
              sql`split_part(${relayLiveActivities.deliveryClaimedAt}, '/', 1)::timestamptz <= ${yield* replayTime}::timestamptz - interval '60 seconds'`,
            ),
          ),
        )
        .returning({ held: sql`true` })
        .pipe(Effect.mapError(claimError));
      if (!acquired) return undefined;

      const renew = Effect.gen(function* () {
        const [held] = yield* db
          .update(relayLiveActivities)
          .set({ deliveryClaimedAt: yield* lease })
          .where(ownsDelivery(input))
          .returning({ held: sql`true` })
          .pipe(Effect.mapError(claimError));
        return held !== undefined;
      });
      // Normal requests finish before the first wake. A crashed consumer stops
      // renewing, so queue retries can still take over after one minute.
      yield* Effect.forkScoped(
        renew.pipe(
          Effect.delay(DELIVERY_RENEWAL_MS),
          Effect.catch(() =>
            Effect.logWarning("Live Activity lease renewal failed").pipe(Effect.as(true)),
          ),
          Effect.repeat({ while: (held) => held }),
        ),
      );
      return { renew };
    }),

    releaseDelivery: Effect.fn("relay.live_activities.release_delivery")(function* (input) {
      yield* db
        .update(relayLiveActivities)
        .set({ deliveryClaimedAt: null })
        .where(ownsDelivery(input))
        .pipe(
          Effect.mapError(
            (cause) =>
              new LiveActivityDeliveryMarkPersistenceError({
                operation: "release-delivery",
                userId: input.userId,
                deviceId: input.deviceId,
                kind: null,
                cause,
              }),
          ),
        );
    }),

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

        const delivered = {
          deliveryClaimedAt: null,
          ...(input.kind === "live_activity_end"
            ? { activityPushToken: null, endedAt: input.deliveredAt }
            : {}),
          lastAggregateJson: aggregateJson,
          // Renewal uses the request time sent to ActivityKit, even if the write waited.
          lastLiveActivityDeliveryAt: input.deliveredAt,
          updatedAt: input.claim ? yield* writeTime : input.deliveredAt,
        };
        if (input.claim) {
          // A late update can fill in unchanged history without releasing the new lease.
          const { previous } = input.claim;
          const card = relayLiveActivities;
          const owner = heldBy(input.claim);
          const unchanged = and(
            eq(card.updatedAt, previous.activity_updated_at),
            sql`${card.lastLiveActivityDeliveryAt} is not distinct from ${previous.last_live_activity_delivery_at}`,
          );
          const save = db
            .update(card)
            .set({
              ...delivered,
              deliveryClaimedAt:
                input.kind === "live_activity_end"
                  ? null
                  : sql`case when ${owner} then null else ${card.deliveryClaimedAt} end`,
            })
            .where(and(sameCard(input.claim), or(owner, unchanged)));
          if (input.kind !== "live_activity_end") {
            yield* save;
            return;
          }
          const [retired] = yield* save.returning({ retired: sql`true` });
          if (!retired) {
            // A same-token refresh can clear a replacement worker's newer history.
            // Match the original start time to retire only the ended activity, preserving any history.
            yield* db
              .update(card)
              .set({
                activityPushToken: null,
                deliveryClaimedAt: null,
                endedAt: delivered.updatedAt,
                updatedAt: delivered.updatedAt,
              })
              .where(
                and(
                  sameCard(input.claim),
                  sql`${card.remoteStartedAt} is not distinct from ${previous.remote_started_at}`,
                ),
              );
          }
          return;
        }
        yield* db
          .insert(relayLiveActivities)
          .values({
            userId: input.userId,
            deviceId: input.deviceId,
            createdAt: input.deliveredAt,
            ...delivered,
          })
          .onConflictDoUpdate({
            target: [relayLiveActivities.userId, relayLiveActivities.deviceId],
            set: delivered,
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

          yield* db
            .update(relayLiveActivities)
            .set({
              activityPushToken: null,
              deliveryClaimedAt: null,
              remoteStartedAt: null,
              endedAt: input.invalidatedAt,
              updatedAt: input.invalidatedAt,
            })
            .where(
              and(
                eq(relayLiveActivities.userId, input.userId),
                eq(relayLiveActivities.deviceId, input.deviceId),
                input.claim && ownsDelivery(input.claim),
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
