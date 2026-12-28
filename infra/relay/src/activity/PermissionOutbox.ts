import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import { and, asc, desc, eq, gte, lt, ne, notInArray, sql } from "drizzle-orm";

import * as RelayDb from "../db.ts";
import {
  relayActivityAccounts,
  relayAgentActivityRows,
  relayEnvironmentCredentials,
  relayEnvironmentLinks,
  relayLiveActivities,
  relayMobileDevices,
} from "../persistence/schema.ts";
import { type AccountCopy, type ActivityState, rolloutPlace } from "./accountCopy.ts";

export class PermissionOutboxPersistenceError extends Schema.TaggedError<PermissionOutboxPersistenceError>()(
  "PermissionOutboxPersistenceError",
  {
    operation: Schema.Literals(["record-change", "enroll", "forget", "read", "mark-delivered"]),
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
    /** Sends the devices of accounts that are already copied again. */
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
     * shadow is turned off, which leaves only deleted accounts.
     */
    readonly hasCopies: (input: {
      readonly shadows: boolean;
    }) => Effect.Effect<boolean, PermissionOutboxPersistenceError>;
    /** Accounts whose object is behind, those that lost a permission first. */
    readonly pendingCopies: (input: {
      readonly limit: number;
      readonly shadows: boolean;
      readonly except: ReadonlySet<string>;
    }) => Effect.Effect<
      ReadonlyArray<{ readonly userId: string; readonly copy: AccountCopy }>,
      PermissionOutboxPersistenceError
    >;
    readonly pendingAccounts: (input: {
      readonly limit: number;
      readonly shadows: boolean;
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

const byUserId = Order.mapInput(Order.String, (change: PermissionChange) => change.userId);

// Turning the shadow off stops its copies, but a deleted account must still be emptied.
const isCopied = (shadows: boolean) =>
  shadows ? ne(relayActivityAccounts.mode, "off") : eq(relayActivityAccounts.mode, "deleted");
const isPending = (shadows: boolean) =>
  and(
    isCopied(shadows),
    lt(relayActivityAccounts.deliveredGeneration, relayActivityAccounts.generation),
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
    devices.device_id, devices.platform, devices.app_version, devices.bundle_id,
    devices.aps_environment, devices.push_token, devices.preferences_json,
    devices.updated_at as registered_at,
    cards.activity_push_token, cards.remote_started_at, cards.last_aggregate_json,
    cards.last_live_activity_delivery_at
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
              and(eq(relayActivityAccounts.userId, userId), ne(relayActivityAccounts.mode, "off")),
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
          .where(and(account, eq(relayActivityAccounts.mode, "shadow")));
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

    pendingCopies: Effect.fn("relay.permission_outbox.pending_copies")(function* ({
      limit,
      shadows,
      except,
    }) {
      const rows = yield* db
        .select({
          userId: relayActivityAccounts.userId,
          mode: relayActivityAccounts.mode,
          generation: relayActivityAccounts.generation,
          links: linksOfAccount,
          devices: devicesOfAccount,
          threads: threadsOfAccount,
        })
        .from(relayActivityAccounts)
        .where(and(isPending(shadows), notInArray(relayActivityAccounts.userId, [...except])))
        .orderBy(...revocationsFirst)
        .limit(limit)
        .pipe(Effect.mapError(failure("read")));
      return rows.map(({ userId, mode, generation, links, devices, threads }) => ({
        userId,
        copy: {
          generation,
          mode: mode === "deleted" ? "deleted" : "shadow",
          links,
          state:
            mode === "deleted"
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

    pendingAccounts: Effect.fn("relay.permission_outbox.pending_accounts")(function* ({
      limit,
      shadows,
    }) {
      const rows = yield* db
        .select({ userId: relayActivityAccounts.userId })
        .from(relayActivityAccounts)
        .where(isPending(shadows))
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
