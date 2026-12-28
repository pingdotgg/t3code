import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { RelayAgentActivityState as RelayAgentActivityStateSchema } from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { and, desc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";

import * as RelayDb from "../db.ts";
import { PLAN_SEPARATELY } from "../persistence/planSeparately.ts";
import {
  relayAgentActivityRows,
  relayEnvironmentLinks,
  relayLiveActivities,
  relayMobileDevices,
} from "../persistence/schema.ts";
import * as LiveActivities from "./LiveActivities.ts";
import { MAX_AGENT_ACTIVITY_ROW_TTL_MS } from "./agentActivityPayloads.ts";

export class AgentActivityRowUpsertPersistenceError extends Schema.TaggedError<AgentActivityRowUpsertPersistenceError>()(
  "AgentActivityRowUpsertPersistenceError",
  {
    environmentId: Schema.String,
    threadId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to persist agent activity state for environment ${this.environmentId}, thread ${this.threadId}.`;
  }
}

export class AgentActivityRowPrunePersistenceError extends Schema.TaggedError<AgentActivityRowPrunePersistenceError>()(
  "AgentActivityRowPrunePersistenceError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to prune finished and expired agent activity rows.";
  }
}

const TERMINAL_AGENT_ACTIVITY_ROW_RETENTION_MINUTES = 30;

// A row remembers a proof for one to two windows. A window must outlast a proof, which the relay
// accepts for up to seven minutes: five plus a minute of clock tolerance each way.
const PROOF_WINDOW_SECONDS = 10 * 60;

export class AgentActivityRowListPersistenceError extends Schema.TaggedError<AgentActivityRowListPersistenceError>()(
  "AgentActivityRowListPersistenceError",
  {
    userId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to list agent activity state for user ${this.userId}.`;
  }
}

type DeliverySnapshot = Pick<
  LiveActivities.TargetRow,
  | "bundle_id"
  | "aps_environment"
  | "preferences_json"
  | "remote_started_at"
  | "last_aggregate_json"
  | "last_live_activity_delivery_at"
> & {
  readonly states: ReadonlyArray<RelayAgentActivityState>;
  readonly activity_updated_at: string;
};

export class AgentActivityRows extends Context.Service<
  AgentActivityRows,
  {
    /**
     * Stores a published state, or a tombstone for `null`. False when the proof was already
     * applied to the thread, in which case nothing is written.
     */
    readonly write: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly threadId: string;
      readonly state: RelayAgentActivityState | null;
      readonly proofJti: string;
    }) => Effect.Effect<boolean, AgentActivityRowUpsertPersistenceError>;
    /** Deletes finished rows after a short grace and any row the read side already treats as expired. */
    readonly prune: Effect.Effect<void, AgentActivityRowPrunePersistenceError>;
    readonly listForUser: (input: {
      readonly userId: string;
    }) => Effect.Effect<
      ReadonlyArray<RelayAgentActivityState>,
      AgentActivityRowListPersistenceError
    >;
    readonly listForDelivery: (
      claim: LiveActivities.DeliveryClaim,
    ) => Effect.Effect<DeliverySnapshot | null, AgentActivityRowListPersistenceError>;
    readonly getForUserThread: (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly threadId: string;
    }) => Effect.Effect<RelayAgentActivityState | null, AgentActivityRowListPersistenceError>;
  }
>()("t3code-relay/agentActivity/AgentActivityRows") {}

const decodeJsonString = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const encodeRelayAgentActivityStateJson = Schema.encodeEffect(
  Schema.fromJsonString(RelayAgentActivityStateSchema),
);

const decodeRelayAgentActivityState = Schema.decodeUnknownOption(RelayAgentActivityStateSchema);

// Takes its table's name, so callers select from `relayAgentActivityRows`. Narrow by thread here:
// Postgres cannot push an outer filter into a separately planned subquery.
const rowsOfLinkedEnvironment = (threadId?: string) =>
  new QueryBuilder()
    .select()
    .from(relayAgentActivityRows)
    .where(
      and(
        eq(relayAgentActivityRows.environmentId, relayEnvironmentLinks.environmentId),
        eq(relayAgentActivityRows.environmentPublicKey, relayEnvironmentLinks.environmentPublicKey),
        threadId === undefined ? undefined : eq(relayAgentActivityRows.threadId, threadId),
      ),
    )
    .offset(PLAN_SEPARATELY)
    .as("relay_agent_activity_rows");

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;

  const links = (userId: string) =>
    and(
      eq(relayEnvironmentLinks.userId, userId),
      isNull(relayEnvironmentLinks.revokedAt),
      eq(relayEnvironmentLinks.liveActivitiesEnabled, true),
    );

  return AgentActivityRows.of({
    write: Effect.fn("relay.agent_activity_rows.write")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": input.environmentId,
        "relay.thread_id": input.threadId,
      });
      const persistenceError = (cause: unknown) =>
        new AgentActivityRowUpsertPersistenceError({
          environmentId: input.environmentId,
          threadId: input.threadId,
          cause,
        });
      const now = yield* DateTime.now;
      const stateJson =
        input.state === null
          ? sql`'null'::jsonb`
          : yield* encodeRelayAgentActivityStateJson(input.state).pipe(
              Effect.flatMap(decodeJsonString),
              Effect.map(Function.cast<unknown, RelayAgentActivityState>),
              Effect.mapError(persistenceError),
            );
      const row = relayAgentActivityRows;
      const inWindow = sql`${row.proofWindowStart} > excluded.proof_window_start - ${sql.raw(String(PROOF_WINDOW_SECONDS))}`;
      const written = yield* (
        db
          .insert(row)
          .values({
            environmentId: input.environmentId,
            environmentPublicKey: input.environmentPublicKey,
            threadId: input.threadId,
            stateJson,
            updatedAt: input.state?.updatedAt ?? DateTime.formatIso(now),
            createdAt: DateTime.formatIso(now),
            proofWindowStart: Math.floor(now.epochMilliseconds / 1_000),
            proofJtis: [input.proofJti],
          })
          // The publish replay guard: `setWhere` skips a proof the row already applied. Order does not
          // matter, because a host whose clock stepped back still signs valid proofs.
          .onConflictDoUpdate({
            target: [row.environmentId, row.environmentPublicKey, row.threadId],
            set: {
              stateJson: sql`excluded.state_json`,
              updatedAt: sql`excluded.updated_at`,
              proofWindowStart: sql`case when ${inWindow} then ${row.proofWindowStart} else excluded.proof_window_start end`,
              proofJtis: sql`case when ${inWindow} then ${row.proofJtis} || excluded.proof_jtis else excluded.proof_jtis end`,
              previousProofJtis: sql`case when ${inWindow} then ${row.previousProofJtis} else ${row.proofJtis} end`,
            },
            setWhere: sql`not coalesce(${row.proofJtis} @> excluded.proof_jtis, false) and not coalesce(${row.previousProofJtis} @> excluded.proof_jtis, false)`,
          })
          .returning({ threadId: row.threadId })
          .pipe(Effect.mapError(persistenceError))
      );
      return written.length > 0;
    }),

    prune: Effect.gen(function* () {
      const now = yield* DateTime.now;
      const terminalCutoff = DateTime.subtract(now, {
        minutes: TERMINAL_AGENT_ACTIVITY_ROW_RETENTION_MINUTES,
      });
      const terminalBefore = DateTime.formatIso(terminalCutoff);
      const expiredBefore = DateTime.formatIso(
        DateTime.subtract(now, { milliseconds: MAX_AGENT_ACTIVITY_ROW_TTL_MS }),
      );
      yield* Effect.annotateCurrentSpan({
        "relay.agent_activity_prune.terminal_before": terminalBefore,
        "relay.agent_activity_prune.expired_before": expiredBefore,
      });
      yield* db.delete(relayAgentActivityRows).where(
        and(
          or(
            and(
              sql`(${relayAgentActivityRows.stateJson} ->> 'phase' IN ('completed', 'failed') or jsonb_typeof(${relayAgentActivityRows.stateJson}) = 'null')`,
              lt(relayAgentActivityRows.updatedAt, terminalBefore),
            ),
            lt(relayAgentActivityRows.updatedAt, expiredBefore),
          ),
          // `updatedAt` is the state's own time, so a just-published row can already look old.
          // Keep it until every proof in its window has expired, or one could be replayed.
          or(
            isNull(relayAgentActivityRows.proofWindowStart),
            lt(
              relayAgentActivityRows.proofWindowStart,
              Math.floor(terminalCutoff.epochMilliseconds / 1_000),
            ),
          ),
        ),
      );
    }).pipe(
      Effect.mapError((cause) => new AgentActivityRowPrunePersistenceError({ cause })),
      Effect.withSpan("relay.agent_activity_rows.prune"),
    ),

    listForUser: Effect.fn("relay.agent_activity_rows.list_for_user")(function* (input) {
      const rows = yield* db
        .select({ stateJson: relayAgentActivityRows.stateJson })
        .from(relayEnvironmentLinks)
        .crossJoinLateral(rowsOfLinkedEnvironment())
        .where(links(input.userId))
        .orderBy(desc(relayAgentActivityRows.updatedAt))
        .pipe(
          Effect.mapError(
            (cause) => new AgentActivityRowListPersistenceError({ userId: input.userId, cause }),
          ),
        );
      return rows.flatMap((row) => Option.toArray(decodeRelayAgentActivityState(row.stateJson)));
    }),

    listForDelivery: Effect.fn("relay.agent_activity_rows.list_for_delivery")(function* (claim) {
      // Read the current preferences, history and work together after any wait to claim
      // the job. Return the full delivery history only once, even for many threads.
      const states = new QueryBuilder()
        .select({
          rows: sql`json_agg(${relayAgentActivityRows.stateJson} order by ${relayAgentActivityRows.updatedAt} desc)`,
        })
        .from(relayEnvironmentLinks)
        .crossJoinLateral(rowsOfLinkedEnvironment())
        .where(links(claim.userId));
      const [snapshot] = yield* db
        .select({
          bundle_id: relayMobileDevices.bundleId,
          aps_environment: relayMobileDevices.apsEnvironment,
          preferences_json: sql<string>`${relayMobileDevices.preferencesJson}::text`,
          remote_started_at: relayLiveActivities.remoteStartedAt,
          activity_updated_at: relayLiveActivities.updatedAt,
          last_aggregate_json: sql<string | null>`${relayLiveActivities.lastAggregateJson}::text`,
          last_live_activity_delivery_at: relayLiveActivities.lastLiveActivityDeliveryAt,
          states: sql<ReadonlyArray<unknown> | null>`(${states})`,
        })
        .from(relayLiveActivities)
        .innerJoin(
          relayMobileDevices,
          and(
            eq(relayMobileDevices.userId, claim.userId),
            eq(relayMobileDevices.deviceId, claim.deviceId),
          ),
        )
        .where(LiveActivities.ownsDelivery(claim))
        .pipe(
          Effect.mapError(
            (cause) => new AgentActivityRowListPersistenceError({ userId: claim.userId, cause }),
          ),
        );
      if (!snapshot) return null;
      return {
        ...snapshot,
        states: (snapshot.states ?? []).flatMap((row) =>
          Option.toArray(decodeRelayAgentActivityState(row)),
        ),
      };
    }),

    getForUserThread: Effect.fn("relay.agent_activity_rows.get_for_user_thread")(function* (input) {
      return yield* db
        .select({ stateJson: relayAgentActivityRows.stateJson })
        .from(relayEnvironmentLinks)
        .crossJoinLateral(rowsOfLinkedEnvironment(input.threadId))
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            eq(relayEnvironmentLinks.environmentId, input.environmentId),
            isNull(relayEnvironmentLinks.revokedAt),
          ),
        )
        .orderBy(desc(relayAgentActivityRows.updatedAt))
        .pipe(
          Effect.map((rows) => {
            for (const row of rows) {
              const decoded = decodeRelayAgentActivityState(row.stateJson);
              if (Option.isSome(decoded)) {
                return decoded.value;
              }
            }
            return null;
          }),
          Effect.mapError(
            (cause) =>
              new AgentActivityRowListPersistenceError({
                userId: input.userId,
                cause,
              }),
          ),
        );
    }),
  });
});

export const layer = Layer.effect(AgentActivityRows, make);
