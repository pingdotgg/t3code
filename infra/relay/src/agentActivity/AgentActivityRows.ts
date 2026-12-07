import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { RelayAgentActivityState as RelayAgentActivityStateSchema } from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { and, desc, eq, isNull, lt, sql } from "drizzle-orm";

import * as RelayDb from "../db.ts";
import { relayAgentActivityRows, relayEnvironmentLinks } from "../persistence/schema.ts";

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

export class AgentActivityRowPruneTerminalPersistenceError extends Schema.TaggedError<AgentActivityRowPruneTerminalPersistenceError>()(
  "AgentActivityRowPruneTerminalPersistenceError",
  {
    updatedBefore: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to prune terminal agent activity rows updated before ${this.updatedBefore}.`;
  }
}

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

export class AgentActivityRows extends Context.Service<
  AgentActivityRows,
  {
    /**
     * Stores a published state, or a tombstone for `null`. Resolves true only when the row
     * changed, so a replayed or repeated publish is a no-op that skips delivery.
     */
    readonly write: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly threadId: string;
      readonly state: RelayAgentActivityState | null;
      readonly proofIssuedAt: number;
    }) => Effect.Effect<boolean, AgentActivityRowUpsertPersistenceError>;
    readonly pruneTerminal: (input: {
      readonly updatedBefore: string;
    }) => Effect.Effect<void, AgentActivityRowPruneTerminalPersistenceError>;
    readonly listForUser: (input: {
      readonly userId: string;
    }) => Effect.Effect<
      ReadonlyArray<RelayAgentActivityState>,
      AgentActivityRowListPersistenceError
    >;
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

// Replaces a nonce table: proofs expire in five minutes, and a write lands only if its proof
// is no older than the row's last writer and it changes the row. Older replays are rejected,
// current ones are no-ops, and tombstones stay as rows so a replay cannot recreate them.
// A replay signed in the same second as the last write is the one case this admits.
export const agentActivityRowWriteConflict = {
  target: [
    relayAgentActivityRows.environmentId,
    relayAgentActivityRows.environmentPublicKey,
    relayAgentActivityRows.threadId,
  ],
  set: {
    stateJson: sql`excluded.state_json`,
    updatedAt: sql`excluded.updated_at`,
    lastProofIat: sql`excluded.last_proof_iat`,
  },
  setWhere: sql`(${relayAgentActivityRows.lastProofIat} is null or ${relayAgentActivityRows.lastProofIat} <= excluded.last_proof_iat) and ${relayAgentActivityRows.stateJson} is distinct from excluded.state_json`,
};

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;

  return AgentActivityRows.of({
    write: Effect.fn("relay.agent_activity_rows.write")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": input.environmentId,
        "relay.thread_id": input.threadId,
      });
      const fail = (cause: unknown) =>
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
              Effect.mapError(fail),
            );
      // A tombstone has no state time, so it is ordered by when the host signed it.
      const updatedAt =
        input.state?.updatedAt ??
        DateTime.formatIso(DateTime.makeUnsafe(input.proofIssuedAt * 1_000));
      const written = yield* db
        .insert(relayAgentActivityRows)
        .values({
          environmentId: input.environmentId,
          environmentPublicKey: input.environmentPublicKey,
          threadId: input.threadId,
          stateJson,
          updatedAt,
          createdAt: DateTime.formatIso(now),
          lastProofIat: input.proofIssuedAt,
        })
        .onConflictDoUpdate(agentActivityRowWriteConflict)
        .returning({ threadId: relayAgentActivityRows.threadId })
        .pipe(Effect.mapError(fail));
      const changed = written.length > 0;
      yield* Effect.annotateCurrentSpan({ "relay.agent_activity_rows.changed": changed });
      return changed;
    }),

    pruneTerminal: Effect.fn("relay.agent_activity_rows.prune_terminal")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.agent_activity_prune.before": input.updatedBefore,
      });
      yield* db
        .delete(relayAgentActivityRows)
        .where(
          and(
            sql`(${relayAgentActivityRows.stateJson} ->> 'phase' IN ('completed', 'failed') or jsonb_typeof(${relayAgentActivityRows.stateJson}) = 'null')`,
            lt(relayAgentActivityRows.updatedAt, input.updatedBefore),
            // A row written within a proof's lifetime still guards against replays.
            sql`(${relayAgentActivityRows.lastProofIat} is null or ${relayAgentActivityRows.lastProofIat} < extract(epoch from ${input.updatedBefore}::timestamptz))`,
          ),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new AgentActivityRowPruneTerminalPersistenceError({
                updatedBefore: input.updatedBefore,
                cause,
              }),
          ),
        );
    }),

    listForUser: Effect.fn("relay.agent_activity_rows.list_for_user")(function* (input) {
      return yield* db
        .select({ stateJson: relayAgentActivityRows.stateJson })
        .from(relayAgentActivityRows)
        .innerJoin(
          relayEnvironmentLinks,
          and(
            eq(relayEnvironmentLinks.environmentId, relayAgentActivityRows.environmentId),
            eq(
              relayEnvironmentLinks.environmentPublicKey,
              relayAgentActivityRows.environmentPublicKey,
            ),
          ),
        )
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            isNull(relayEnvironmentLinks.revokedAt),
            eq(relayEnvironmentLinks.liveActivitiesEnabled, true),
          ),
        )
        .orderBy(desc(relayAgentActivityRows.updatedAt))
        .pipe(
          Effect.map((rows) =>
            rows.flatMap((row) => Option.toArray(decodeRelayAgentActivityState(row.stateJson))),
          ),
          Effect.mapError(
            (cause) =>
              new AgentActivityRowListPersistenceError({
                userId: input.userId,
                cause,
              }),
          ),
        );
    }),

    getForUserThread: Effect.fn("relay.agent_activity_rows.get_for_user_thread")(function* (input) {
      return yield* db
        .select({ stateJson: relayAgentActivityRows.stateJson })
        .from(relayAgentActivityRows)
        .innerJoin(
          relayEnvironmentLinks,
          and(
            eq(relayEnvironmentLinks.environmentId, relayAgentActivityRows.environmentId),
            eq(
              relayEnvironmentLinks.environmentPublicKey,
              relayAgentActivityRows.environmentPublicKey,
            ),
          ),
        )
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            isNull(relayEnvironmentLinks.revokedAt),
            eq(relayAgentActivityRows.environmentId, input.environmentId),
            eq(relayAgentActivityRows.threadId, input.threadId),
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
