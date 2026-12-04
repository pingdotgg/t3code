import { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Threads whose settle script is queued or running. Settlement closes a thread's terminals before
 * its script gets the server-wide slot, so storage cleanup keeps these worktrees until it does.
 * A settlement counts as pending until its script has started, so it survives a restart.
 */
export class PendingSettleScripts extends Context.Service<
  PendingSettleScripts,
  {
    readonly has: (threadId: ThreadId) => boolean;
    readonly track: (
      threadId: ThreadId,
    ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    /** Settled worktree threads whose settle script had not started when the server started. */
    readonly unstarted: ReadonlyArray<ThreadId>;
    readonly hasStarted: (threadId: ThreadId, settledAt: DateTime.Utc) => Effect.Effect<boolean>;
    readonly markStarted: (threadId: ThreadId, settledAt: DateTime.Utc) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/PendingSettleScripts") {}

const sameInstant = (stored: string | null, settledAtMs: number) =>
  stored !== null && Date.parse(stored) === settledAtMs;

export const layer = Layer.effect(
  PendingSettleScripts,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Loaded while the server builds, so storage cleanup sees these before its first sweep.
    const rows = yield* sql<{
      readonly threadId: string;
      readonly settledAt: string;
      readonly startedFor: string | null;
    }>`
      SELECT * FROM (
        SELECT
          t.thread_id AS "threadId",
          json_extract(t.payload_json, '$.settledAt') AS "settledAt",
          runs.settled_at AS "startedFor"
        FROM orchestration_v2_projection_threads t
        LEFT JOIN settle_script_runs runs ON runs.thread_id = t.thread_id
        WHERE t.deleted_at IS NULL
          AND json_valid(t.payload_json)
          AND json_extract(t.payload_json, '$.settledOverride') = 'settled'
          AND json_extract(t.payload_json, '$.worktreePath') IS NOT NULL
      )
      WHERE "settledAt" IS NOT NULL AND ("startedFor" IS NULL OR "startedFor" <> "settledAt")
      ORDER BY "settledAt"
    `.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("reading unstarted settle scripts failed", { cause }).pipe(Effect.as([])),
      ),
    );
    const unstarted = rows
      .filter((row) => !sameInstant(row.startedFor, Date.parse(row.settledAt)))
      .map((row) => ThreadId.make(row.threadId));
    const awaitingRecovery = new Set(unstarted);
    const counts = new Map<ThreadId, number>();
    return {
      has: (threadId) => counts.has(threadId) || awaitingRecovery.has(threadId),
      track: (threadId) => (effect) =>
        Effect.acquireUseRelease(
          Effect.sync(() => counts.set(threadId, (counts.get(threadId) ?? 0) + 1)),
          () => effect,
          () =>
            Effect.sync(() => {
              awaitingRecovery.delete(threadId);
              const count = (counts.get(threadId) ?? 1) - 1;
              if (count === 0) counts.delete(threadId);
              else counts.set(threadId, count);
            }),
        ),
      unstarted,
      hasStarted: Effect.fn("PendingSettleScripts.hasStarted")(function* (threadId, settledAt) {
        const found = yield* sql<{ readonly settledAt: string }>`
          SELECT settled_at AS "settledAt" FROM settle_script_runs WHERE thread_id = ${threadId}
        `.pipe(Effect.orDie);
        return found.some((row) => sameInstant(row.settledAt, DateTime.toEpochMillis(settledAt)));
      }),
      // A late write for an older settlement must not cover a newer one.
      markStarted: Effect.fn("PendingSettleScripts.markStarted")(function* (threadId, settledAt) {
        yield* sql`
          INSERT INTO settle_script_runs (thread_id, settled_at)
          VALUES (${threadId}, ${DateTime.formatIso(settledAt)})
          ON CONFLICT (thread_id) DO UPDATE SET settled_at = excluded.settled_at
          WHERE excluded.settled_at > settle_script_runs.settled_at
        `.pipe(Effect.ignore({ log: true }));
      }),
    };
  }),
);
