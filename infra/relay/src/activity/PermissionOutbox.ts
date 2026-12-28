import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import type {
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
  RelayAgentAwarenessPreferences,
} from "@t3tools/contracts/relay";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  lt,
  ne,
  not,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { type AnyPgColumn, QueryBuilder } from "drizzle-orm/pg-core";

import * as RelayDb from "../db.ts";
import {
  relayActivityAccounts,
  relayAgentActivityRows,
  relayEnvironmentCredentials,
  relayEnvironmentLinks,
  relayLiveActivities,
  relayMobileDevices,
} from "../persistence/schema.ts";
import {
  type AccountCopy,
  type ActivityState,
  CLOCK_TOLERANCE_MS,
  rolloutPlace,
} from "./accountCopy.ts";

export class PermissionOutboxPersistenceError extends Schema.TaggedError<PermissionOutboxPersistenceError>()(
  "PermissionOutboxPersistenceError",
  {
    operation: Schema.Literals([
      "record-change",
      "enroll",
      "forget",
      "read",
      "mark-delivered",
      "move-accounts",
      "take-back",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Activity permission outbox failed to ${this.operation.replaceAll("-", " ")}`;
  }
}

export interface PermissionChange {
  readonly userId: string;
  /** The account lost a permission, so its object hears about it first. */
  readonly revoked: boolean;
}

/**
 * Which version of its permissions each account is at, and which one its activity object has.
 * See docs/internals/19_connect-activity.md.
 */
export class PermissionOutbox extends Context.Service<
  PermissionOutbox,
  {
    /** Call inside the transaction that changes the links or credentials. */
    readonly recordChange: (
      changes: ReadonlyArray<PermissionChange>,
    ) => Effect.Effect<void, PermissionOutboxPersistenceError>;
    /**
     * Sends the devices of accounts that are already copied again. An account on its way back is
     * asked again too, because what its object handed over doesn't have this change.
     */
    readonly recordDeviceChange: (input: {
      readonly userIds: ReadonlyArray<string>;
    }) => Effect.Effect<void, PermissionOutboxPersistenceError>;
    /** Starts copying an account to its object. */
    readonly enroll: (input: {
      readonly userId: string;
    }) => Effect.Effect<void, PermissionOutboxPersistenceError>;
    /** Call inside the transaction that deletes the account. Its object is emptied afterwards. */
    readonly forget: (input: {
      readonly userId: string;
    }) => Effect.Effect<void, PermissionOutboxPersistenceError>;
    /**
     * Whether any account is copied to an object. Here and below, `shadows` is false while the
     * shadow is turned off, which leaves accounts that moved or were deleted.
     */
    readonly hasCopies: (input: {
      readonly shadows: boolean;
    }) => Effect.Effect<boolean, PermissionOutboxPersistenceError>;
    /** Who sends this account's activity. */
    readonly senderOf: (input: {
      readonly userId: string;
    }) => Effect.Effect<"postgres" | "object", PermissionOutboxPersistenceError>;
    /**
     * Whether an activity object may have used this proof, for an account that Postgres sends for.
     * A machine that just came from another account can still hold proofs it used there.
     */
    readonly mayBeUsed: (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly linkedAt: string;
      readonly proofIssuedAtSeconds: number;
    }) => Effect.Effect<boolean, PermissionOutboxPersistenceError>;
    /** Moves accounts whose sender does not match the rollout, a few at a time. */
    readonly moveAccounts: (input: {
      readonly percent: number;
      readonly limit: number;
    }) => Effect.Effect<
      { readonly activated: number; readonly returned: number },
      PermissionOutboxPersistenceError
    >;
    /**
     * Stores what a returning account's object handed back, and lets Postgres send again. Does
     * nothing if the account changed since that generation, and its object is asked again.
     */
    readonly takeBack: (input: {
      readonly userId: string;
      readonly generation: number;
      readonly state: ActivityState | "never_started";
    }) => Effect.Effect<void, PermissionOutboxPersistenceError>;
    /** Accounts whose object is behind, those that lost a permission first. */
    readonly pendingCopies: (input: {
      readonly limit: number;
      readonly shadows: boolean;
      readonly except: ReadonlySet<string>;
    }) => Effect.Effect<
      ReadonlyArray<{ readonly userId: string; readonly copy: AccountCopy }>,
      PermissionOutboxPersistenceError
    >;
    /** Sending accounts whose object is behind, so it must not act on what it has. */
    readonly waitingAccounts: (input: {
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<string>, PermissionOutboxPersistenceError>;
    /**
     * Records the generation an object holds, which can be older than the account's latest. One
     * account at a time, because locking several here could deadlock with a transfer.
     */
    readonly markDelivered: (input: {
      readonly userId: string;
      readonly generation: number;
    }) => Effect.Effect<void, PermissionOutboxPersistenceError>;
  }
>()("t3code-relay/activity/PermissionOutbox") {}

/** The modes in which Postgres must not send. */
export const isSentByObject = (mode: string | null | undefined) =>
  mode === "active" || mode === "returning";

const parseJson = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));

const byUserId = Order.mapInput(Order.String, (change: PermissionChange) => change.userId);

// A publish that began before a move can still be decided by Postgres: its sender is cached for 30
// seconds with the credential, and the request then runs for up to nine. Its state must be stored
// before the object starts from what Postgres has.
const MOVE_SETTLES_MS = 45_000;

// Turning the shadow off stops its copies. Accounts that moved, or were deleted, still need theirs.
const isCopied = (shadows: boolean) =>
  notInArray(relayActivityAccounts.mode, shadows ? ["off"] : ["off", "shadow"]);
const isPending = (shadows: boolean) =>
  and(
    isCopied(shadows),
    lt(relayActivityAccounts.deliveredGeneration, relayActivityAccounts.generation),
  );
const isStarting = and(
  eq(relayActivityAccounts.mode, "active"),
  lt(relayActivityAccounts.deliveredGeneration, relayActivityAccounts.moveGeneration),
);
const revocationsFirst = [
  desc(
    sql`${relayActivityAccounts.revokedGeneration} > ${relayActivityAccounts.deliveredGeneration}`,
  ),
  asc(relayActivityAccounts.changedAt),
];

// Subqueries, so one statement reads the generation and everything it covers from one snapshot.
const jsonRows = <A>(select: ReturnType<typeof sql>) =>
  sql<ReadonlyArray<A>>`coalesce((select json_agg(copied) from (${select}) as copied), '[]'::json)`;

// Drizzle drops the table name in a single-table select, and `user_id` alone would then name the
// subquery's own column and match every account.
const accountId = sql.raw(`"relay_activity_accounts"."user_id"`);

/** Reads a subquery only for accounts that need it. */
const forAccountsThat = <A>(need: SQL | undefined, rows: SQL<A>) =>
  sql<A | null>`case when ${need} then ${rows} end`;
// While the object sends, Postgres has nothing newer to tell it about devices and threads.
const needsState = or(eq(relayActivityAccounts.mode, "shadow"), isStarting);

const linksOfAccount = jsonRows<AccountCopy["links"][number]>(sql`
  select
    links.environment_id as "environmentId",
    links.environment_public_key as "environmentPublicKey",
    links.notifications_enabled as "notificationsEnabled",
    links.live_activities_enabled as "liveActivitiesEnabled",
    coalesce((
      select json_agg(json_build_object('id', credentials.credential_id, 'hash', credentials.credential_hash))
      from ${relayEnvironmentCredentials} as credentials
      where credentials.environment_id = links.environment_id
        and credentials.environment_public_key = links.environment_public_key
        and credentials.revoked_at is null
    ), '[]'::json) as credentials,
    (
      select max(others.revoked_at) from ${relayEnvironmentLinks} as others
      where others.environment_id = links.environment_id
        and others.environment_public_key = links.environment_public_key
        and others.user_id <> links.user_id
    ) as "leftOtherAccountAt"
  from ${relayEnvironmentLinks} as links
  where links.user_id = ${accountId} and links.revoked_at is null
`);

type DeviceJson = Omit<
  ActivityState["devices"][number],
  "preferences_json" | "last_aggregate_json"
> & { readonly preferences_json: unknown; readonly last_aggregate_json: unknown };

const devicesOfAccount = jsonRows<DeviceJson>(sql`
  select
    devices.device_id, devices.platform, devices.label, devices.ios_major_version,
    devices.android_api_level, devices.app_version, devices.bundle_id, devices.aps_environment,
    devices.push_token, devices.push_to_start_token, devices.preferences_json,
    devices.updated_at as registered_at,
    cards.activity_push_token, cards.remote_started_at, cards.last_aggregate_json,
    cards.last_live_activity_delivery_at, cards.updated_at as card_registered_at
  from ${relayMobileDevices} as devices
  left join ${relayLiveActivities} as cards
    on cards.user_id = devices.user_id and cards.device_id = devices.device_id
  where devices.user_id = ${accountId}
`);

type ThreadJson = Omit<ActivityState["threads"][number], "state"> & { readonly state: unknown };

const threadsOfAccount = jsonRows<ThreadJson>(sql`
  select
    threads.environment_id as "environmentId",
    threads.environment_public_key as "environmentPublicKey",
    threads.thread_id as "threadId",
    threads.state_json as "state",
    threads.updated_at as "updatedAt",
    coalesce(threads.proof_window_start, 0) as "proofWindowStart",
    to_json(coalesce(threads.proof_jtis, '{}')) as "proofJtis",
    to_json(coalesce(threads.previous_proof_jtis, '{}')) as "previousProofJtis"
  from ${relayAgentActivityRows} as threads
  join ${relayEnvironmentLinks} as links
    on links.environment_id = threads.environment_id
    and links.environment_public_key = threads.environment_public_key
  where links.user_id = ${accountId} and links.revoked_at is null
`);

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const failure = (operation: PermissionOutboxPersistenceError["operation"]) => (cause: unknown) =>
    new PermissionOutboxPersistenceError({ operation, cause });

  const storeThreads = Effect.fnUntraced(function* (
    threads: ActivityState["threads"],
    now: string,
  ) {
    for (const thread of threads) {
      const values = {
        stateJson: parseJson(thread.state) as RelayAgentActivityState | null,
        updatedAt: thread.updatedAt,
        proofWindowStart: thread.proofWindowStart,
        proofJtis: [...thread.proofJtis],
        previousProofJtis: [...thread.previousProofJtis],
      };
      yield* db
        .insert(relayAgentActivityRows)
        .values({
          environmentId: thread.environmentId,
          environmentPublicKey: thread.environmentPublicKey,
          threadId: thread.threadId,
          createdAt: now,
          ...values,
          // A bare JSON null would store SQL NULL.
          stateJson: values.stateJson ?? sql`'null'::jsonb`,
        })
        .onConflictDoUpdate({
          target: [
            relayAgentActivityRows.environmentId,
            relayAgentActivityRows.environmentPublicKey,
            relayAgentActivityRows.threadId,
          ],
          set: {
            ...values,
            stateJson: values.stateJson ?? sql`'null'::jsonb`,
            // Another account may have used proofs of this machine meanwhile.
            proofWindowStart: sql`greatest(${relayAgentActivityRows.proofWindowStart}, excluded.proof_window_start)`,
            proofJtis: sql`coalesce(${relayAgentActivityRows.proofJtis}, '{}') || excluded.proof_jtis`,
            previousProofJtis: sql`coalesce(${relayAgentActivityRows.previousProofJtis}, '{}') || excluded.previous_proof_jtis`,
          },
        });
    }
  });

  /** The object's devices replace Postgres's, except any registered in Postgres since the move. */
  const storeDevices = Effect.fnUntraced(function* (
    userId: string,
    devices: ActivityState["devices"],
    returningSince: string,
  ) {
    const kept = yield* db
      .select({ deviceId: relayMobileDevices.deviceId })
      .from(relayMobileDevices)
      .where(
        and(
          eq(relayMobileDevices.userId, userId),
          gte(relayMobileDevices.updatedAt, returningSince),
        ),
      );
    const newer = new Set(kept.map((row) => row.deviceId));
    yield* db
      .delete(relayMobileDevices)
      .where(
        and(
          eq(relayMobileDevices.userId, userId),
          lt(relayMobileDevices.updatedAt, returningSince),
        ),
      );
    yield* db
      .delete(relayLiveActivities)
      .where(
        and(
          eq(relayLiveActivities.userId, userId),
          lt(relayLiveActivities.updatedAt, returningSince),
        ),
      );
    for (const device of devices) {
      if (!newer.has(device.device_id)) {
        // The object owned these tokens when it handed over. A phone that registered one with
        // another account since then keeps it.
        const registeredLater = (column: AnyPgColumn, token: string) =>
          db
            .select({ deviceId: relayMobileDevices.deviceId })
            .from(relayMobileDevices)
            .where(and(eq(column, token), gt(relayMobileDevices.updatedAt, device.registered_at)));
        const { pushToken, pushToStartToken } = relayMobileDevices;
        let push = device.push_token;
        if (push !== null && (yield* registeredLater(pushToken, push)).length > 0) push = null;
        let toStart = device.push_to_start_token;
        if (toStart !== null && (yield* registeredLater(pushToStartToken, toStart)).length > 0) {
          toStart = null;
        }
        if (push !== null) {
          yield* db.update(relayMobileDevices).set({ pushToken: null }).where(eq(pushToken, push));
        }
        if (toStart !== null) {
          yield* db
            .update(relayMobileDevices)
            .set({ pushToStartToken: null })
            .where(eq(pushToStartToken, toStart));
        }
        yield* db.insert(relayMobileDevices).values({
          userId,
          deviceId: device.device_id,
          label: device.label,
          platform: device.platform,
          iosMajorVersion: device.ios_major_version,
          androidApiLevel: device.android_api_level,
          appVersion: device.app_version,
          bundleId: device.bundle_id,
          apsEnvironment: device.aps_environment,
          pushToken: push,
          pushToStartToken: toStart,
          preferencesJson: parseJson(device.preferences_json) as RelayAgentAwarenessPreferences,
          createdAt: device.registered_at,
          updatedAt: device.registered_at,
        });
      }
      // Also for a phone that registered again since, because only the object knows its card.
      if (device.activity_push_token !== null) {
        yield* db
          .update(relayLiveActivities)
          .set({ activityPushToken: null })
          .where(
            and(
              eq(relayLiveActivities.activityPushToken, device.activity_push_token),
              not(
                and(
                  eq(relayLiveActivities.userId, userId),
                  eq(relayLiveActivities.deviceId, device.device_id),
                )!,
              ),
            ),
          );
      }
      const card = {
        activityPushToken: device.activity_push_token,
        remoteStartedAt: device.remote_started_at,
        lastAggregateJson:
          device.last_aggregate_json === null
            ? null
            : (parseJson(device.last_aggregate_json) as RelayAgentActivityAggregateState),
        lastLiveActivityDeliveryAt: device.last_live_activity_delivery_at,
        updatedAt:
          device.last_live_activity_delivery_at ??
          device.card_registered_at ??
          device.registered_at,
      };
      yield* db
        .insert(relayLiveActivities)
        .values({ userId, deviceId: device.device_id, createdAt: card.updatedAt, ...card })
        .onConflictDoNothing();
    }
  });

  return PermissionOutbox.of({
    recordChange: Effect.fn("relay.permission_outbox.record_change")(function* (changes) {
      if (changes.length === 0) return;
      const changedAt = DateTime.formatIso(yield* DateTime.now);
      yield* db
        .insert(relayActivityAccounts)
        .values(
          // One lock order for every writer, so two transfers between the same accounts can't deadlock.
          Arr.sort(changes, byUserId).map(({ userId, revoked }) => ({
            userId,
            mode: "off" as const,
            generation: 1,
            revokedGeneration: revoked ? 1 : 0,
            changedAt,
            rolloutPlace: rolloutPlace(userId),
          })),
        )
        .onConflictDoUpdate({
          target: relayActivityAccounts.userId,
          set: {
            generation: sql`${relayActivityAccounts.generation} + 1`,
            revokedGeneration: sql`case when excluded.revoked_generation > 0 then ${relayActivityAccounts.generation} + 1 else ${relayActivityAccounts.revokedGeneration} end`,
            changedAt,
          },
        })
        .pipe(Effect.mapError(failure("record-change")));
    }),

    recordDeviceChange: Effect.fn("relay.permission_outbox.record_device_change")(
      function* ({ userIds }) {
        const changedAt = DateTime.formatIso(yield* DateTime.now);
        for (const userId of Arr.sort(new Set(userIds), Order.String)) {
          yield* db
            .update(relayActivityAccounts)
            .set({ generation: sql`${relayActivityAccounts.generation} + 1`, changedAt })
            .where(
              and(
                eq(relayActivityAccounts.userId, userId),
                inArray(relayActivityAccounts.mode, ["shadow", "returning"]),
              ),
            );
        }
      },
      Effect.mapError(failure("record-change")),
    ),

    enroll: Effect.fn("relay.permission_outbox.enroll")(function* ({ userId }) {
      const changedAt = DateTime.formatIso(yield* DateTime.now);
      // A change under way holds this row's lock, so the first copy includes it or follows it.
      yield* db
        .insert(relayActivityAccounts)
        .values({
          userId,
          mode: "shadow",
          generation: 1,
          changedAt,
          rolloutPlace: rolloutPlace(userId),
        })
        .onConflictDoUpdate({
          target: relayActivityAccounts.userId,
          set: {
            mode: "shadow",
            generation: sql`${relayActivityAccounts.generation} + 1`,
            changedAt,
          },
          setWhere: eq(relayActivityAccounts.mode, "off"),
        })
        .pipe(Effect.mapError(failure("enroll")));
    }),

    forget: Effect.fn("relay.permission_outbox.forget")(
      function* ({ userId }) {
        const changedAt = DateTime.formatIso(yield* DateTime.now);
        const account = eq(relayActivityAccounts.userId, userId);
        yield* db
          .update(relayActivityAccounts)
          .set({
            mode: "deleted",
            generation: sql`${relayActivityAccounts.generation} + 1`,
            revokedGeneration: sql`${relayActivityAccounts.generation} + 1`,
            changedAt,
          })
          .where(and(account, ne(relayActivityAccounts.mode, "off")));
        yield* db
          .delete(relayActivityAccounts)
          .where(and(account, eq(relayActivityAccounts.mode, "off")));
      },
      Effect.mapError(failure("forget")),
    ),

    hasCopies: Effect.fn("relay.permission_outbox.has_copies")(function* ({ shadows }) {
      const rows = yield* db
        .select({ userId: relayActivityAccounts.userId })
        .from(relayActivityAccounts)
        .where(isCopied(shadows))
        .limit(1)
        .pipe(Effect.mapError(failure("read")));
      return rows.length > 0;
    }),

    senderOf: Effect.fn("relay.permission_outbox.sender_of")(function* ({ userId }) {
      const rows = yield* db
        .select({ mode: relayActivityAccounts.mode })
        .from(relayActivityAccounts)
        .where(eq(relayActivityAccounts.userId, userId))
        .pipe(Effect.mapError(failure("read")));
      return isSentByObject(rows[0]?.mode) ? "object" : "postgres";
    }),

    mayBeUsed: Effect.fn("relay.permission_outbox.may_be_used")(function* (input) {
      // Only in the first minute of a link, so publishes don't pay for this.
      const linkedAt = Date.parse(input.linkedAt);
      if (input.proofIssuedAtSeconds * 1_000 > linkedAt + CLOCK_TOLERANCE_MS) return false;
      const rows = yield* db
        .select({ userId: relayActivityAccounts.userId })
        .from(relayEnvironmentLinks)
        .innerJoin(
          relayActivityAccounts,
          eq(relayActivityAccounts.userId, relayEnvironmentLinks.userId),
        )
        .where(
          and(
            eq(relayEnvironmentLinks.environmentId, input.environmentId),
            eq(relayEnvironmentLinks.environmentPublicKey, input.environmentPublicKey),
            ne(relayEnvironmentLinks.userId, input.userId),
            isNotNull(relayActivityAccounts.movedAt),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError(failure("read")));
      return rows.length > 0;
    }),

    moveAccounts: Effect.fn("relay.permission_outbox.move_accounts")(
      function* ({ percent, limit }) {
        const movedAt = DateTime.formatIso(yield* DateTime.now);
        const move = (mode: "active" | "returning", candidates: SQL | undefined) =>
          db
            .update(relayActivityAccounts)
            .set({
              mode,
              movedAt,
              changedAt: movedAt,
              generation: sql`${relayActivityAccounts.generation} + 1`,
              moveGeneration: sql`${relayActivityAccounts.generation} + 1`,
            })
            .where(
              // Skipping locked rows means this never waits for a transfer, so it can't deadlock.
              inArray(
                relayActivityAccounts.userId,
                new QueryBuilder()
                  .select({ userId: relayActivityAccounts.userId })
                  .from(relayActivityAccounts)
                  .where(candidates)
                  .limit(limit)
                  .for("update", { skipLocked: true }),
              ),
            )
            .returning({ userId: relayActivityAccounts.userId });
        const activated = yield* move(
          "active",
          and(
            eq(relayActivityAccounts.mode, "shadow"),
            lt(relayActivityAccounts.rolloutPlace, percent),
            gt(relayActivityAccounts.deliveredGeneration, 0),
            // Very old links can still share a machine. Both accounts then have to stay on Postgres.
            sql`not exists (
            select 1 from ${relayEnvironmentLinks} as mine
            join ${relayEnvironmentLinks} as theirs
              on theirs.environment_id = mine.environment_id
              and theirs.environment_public_key = mine.environment_public_key
              and theirs.user_id <> mine.user_id
              and theirs.revoked_at is null
            where mine.user_id = ${accountId} and mine.revoked_at is null
          )`,
          ),
        );
        const returned = yield* move(
          "returning",
          and(
            eq(relayActivityAccounts.mode, "active"),
            gte(relayActivityAccounts.rolloutPlace, percent),
          ),
        );
        return { activated: activated.length, returned: returned.length };
      },
      Effect.mapError(failure("move-accounts")),
    ),

    takeBack: Effect.fn("relay.permission_outbox.take_back")(
      function* ({ userId, generation, state }) {
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* db.$client.withTransaction(
          Effect.gen(function* () {
            const [account] = yield* db
              .select({
                mode: relayActivityAccounts.mode,
                generation: relayActivityAccounts.generation,
                movedAt: relayActivityAccounts.movedAt,
              })
              .from(relayActivityAccounts)
              .where(eq(relayActivityAccounts.userId, userId))
              .for("update");
            if (account?.mode !== "returning" || account.movedAt === null) return;
            if (account.generation !== generation) return;
            if (state !== "never_started") {
              // Postgres still has the threads from before the move. The object deletes finished
              // ones, so it can't name them. Their proof ids stay until they expire.
              yield* db.execute(sql`
                update ${relayAgentActivityRows} as threads set state_json = 'null'::jsonb
                from ${relayEnvironmentLinks} as links
                where links.user_id = ${userId} and links.revoked_at is null
                  and links.environment_id = threads.environment_id
                  and links.environment_public_key = threads.environment_public_key
              `);
              yield* storeThreads(state.threads, now);
              yield* storeDevices(userId, state.devices, account.movedAt);
            }
            yield* db
              .update(relayActivityAccounts)
              .set({
                mode: "shadow",
                movedAt: now,
                changedAt: now,
                generation: sql`${relayActivityAccounts.generation} + 1`,
              })
              .where(eq(relayActivityAccounts.userId, userId));
          }),
        );
      },
      Effect.mapError(failure("take-back")),
    ),

    pendingCopies: Effect.fn("relay.permission_outbox.pending_copies")(function* ({
      limit,
      shadows,
      except,
    }) {
      const settledBefore = DateTime.formatIso(
        DateTime.subtract(yield* DateTime.now, { milliseconds: MOVE_SETTLES_MS }),
      );
      const rows = yield* db
        .select({
          userId: relayActivityAccounts.userId,
          mode: relayActivityAccounts.mode,
          generation: relayActivityAccounts.generation,
          links: linksOfAccount,
          devices: forAccountsThat(needsState, devicesOfAccount),
          threads: forAccountsThat(needsState, threadsOfAccount),
        })
        .from(relayActivityAccounts)
        .where(
          and(
            notInArray(relayActivityAccounts.userId, [...except]),
            or(
              and(
                isPending(shadows),
                or(not(isStarting!), lt(relayActivityAccounts.movedAt, settledBefore)),
              ),
              // Asked again until its object has handed everything back.
              eq(relayActivityAccounts.mode, "returning"),
            ),
          ),
        )
        .orderBy(...revocationsFirst)
        .limit(limit)
        .pipe(Effect.mapError(failure("read")));
      return rows.map(({ userId, mode, generation, links, devices, threads }) => ({
        userId,
        copy: {
          generation,
          mode: mode === "off" ? "shadow" : mode,
          links,
          state:
            devices === null || threads === null
              ? null
              : {
                  devices: devices.map((device) => ({
                    ...device,
                    preferences_json: JSON.stringify(device.preferences_json),
                    last_aggregate_json:
                      device.last_aggregate_json === null
                        ? null
                        : JSON.stringify(device.last_aggregate_json),
                  })),
                  threads: threads.map((thread) => ({
                    ...thread,
                    state: JSON.stringify(thread.state),
                  })),
                },
        },
      }));
    }),

    waitingAccounts: Effect.fn("relay.permission_outbox.waiting_accounts")(function* ({ limit }) {
      const rows = yield* db
        .select({ userId: relayActivityAccounts.userId })
        .from(relayActivityAccounts)
        .where(
          and(
            isPending(false),
            inArray(relayActivityAccounts.mode, ["active", "returning"]),
            // An object that has not started yet knows that by itself.
            not(isStarting!),
          ),
        )
        .limit(limit)
        .pipe(Effect.mapError(failure("read")));
      return rows.map((row) => row.userId);
    }),

    markDelivered: Effect.fn("relay.permission_outbox.mark_delivered")(
      function* (input) {
        const account = eq(relayActivityAccounts.userId, input.userId);
        // `greatest`, so an acknowledgement that arrives late can't move the account back.
        yield* db
          .update(relayActivityAccounts)
          .set({
            deliveredGeneration: sql`greatest(${relayActivityAccounts.deliveredGeneration}, ${input.generation}::integer)`,
          })
          .where(account);
        yield* db
          .delete(relayActivityAccounts)
          .where(
            and(
              account,
              eq(relayActivityAccounts.mode, "deleted"),
              gte(relayActivityAccounts.deliveredGeneration, relayActivityAccounts.generation),
            ),
          );
      },
      Effect.mapError(failure("mark-delivered")),
    ),
  });
});

export const layer = Layer.effect(PermissionOutbox, make);
