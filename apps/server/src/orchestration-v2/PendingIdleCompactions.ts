import { RunId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

export interface PendingIdleCompaction {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly compactAtMs: number;
  readonly expiresAtMs: number;
}

/**
 * Scheduled idle compactions persisted across server restarts so pending timers
 * resume before prompt caches expire.
 */
export class PendingIdleCompactions extends Context.Service<
  PendingIdleCompactions,
  {
    /** Deletes entries past `expiresAtMs <= nowMs` and returns the remaining ones, soonest first. */
    readonly listPending: (nowMs: number) => Effect.Effect<ReadonlyArray<PendingIdleCompaction>>;
    readonly upsert: (entry: PendingIdleCompaction) => Effect.Effect<void>;
    readonly remove: (threadId: ThreadId) => Effect.Effect<void>;
    readonly removeForRun: (threadId: ThreadId, runId: RunId) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/PendingIdleCompactions") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return PendingIdleCompactions.of({
    listPending: Effect.fn("PendingIdleCompactions.listPending")(function* (nowMs) {
      yield* sql`
        DELETE FROM pending_idle_compactions
        WHERE expires_at_ms <= ${nowMs}
      `.pipe(Effect.ignore({ log: true }));
      const rows = yield* sql<{
        readonly threadId: string;
        readonly runId: string;
        readonly compactAtMs: number;
        readonly expiresAtMs: number;
      }>`
        SELECT
          thread_id AS "threadId",
          run_id AS "runId",
          compact_at_ms AS "compactAtMs",
          expires_at_ms AS "expiresAtMs"
        FROM pending_idle_compactions
        ORDER BY compact_at_ms
      `.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("reading pending idle compactions failed", { cause }).pipe(
            Effect.as([]),
          ),
        ),
      );
      return rows.map((row) => ({
        threadId: ThreadId.make(row.threadId),
        runId: RunId.make(row.runId),
        compactAtMs: row.compactAtMs,
        expiresAtMs: row.expiresAtMs,
      }));
    }),
    upsert: Effect.fn("PendingIdleCompactions.upsert")(function* (entry) {
      yield* sql`
        INSERT INTO pending_idle_compactions (thread_id, run_id, compact_at_ms, expires_at_ms)
        VALUES (${entry.threadId}, ${entry.runId}, ${entry.compactAtMs}, ${entry.expiresAtMs})
        ON CONFLICT (thread_id) DO UPDATE SET
          run_id = excluded.run_id,
          compact_at_ms = excluded.compact_at_ms,
          expires_at_ms = excluded.expires_at_ms
      `.pipe(Effect.ignore({ log: true }));
    }),
    remove: Effect.fn("PendingIdleCompactions.remove")(function* (threadId) {
      yield* sql`
        DELETE FROM pending_idle_compactions
        WHERE thread_id = ${threadId}
      `.pipe(Effect.ignore({ log: true }));
    }),
    removeForRun: Effect.fn("PendingIdleCompactions.removeForRun")(function* (threadId, runId) {
      yield* sql`
        DELETE FROM pending_idle_compactions
        WHERE thread_id = ${threadId} AND run_id = ${runId}
      `.pipe(Effect.ignore({ log: true }));
    }),
  });
});

export const layer = Layer.effect(PendingIdleCompactions, make);
