import { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

export interface UnstartedSettleScript {
  readonly threadId: ThreadId;
  readonly settledAt: DateTime.Utc;
}

/**
 * Threads whose settle script is queued or running. Settlement closes a thread's terminals before
 * its script gets the server-wide slot, so storage cleanup keeps these worktrees until it does.
 * The queue is persisted until the script's command reaches a shell, so it survives a restart.
 */
export class PendingSettleScripts extends Context.Service<
  PendingSettleScripts,
  {
    readonly has: (threadId: ThreadId) => boolean;
    /** Whether this settlement's script still waits: another thread's script may have covered it. */
    readonly isQueued: (threadId: ThreadId, settledAt: DateTime.Utc) => boolean;
    readonly track: (
      threadId: ThreadId,
    ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    /** Settle scripts that were queued but had not started when the server started. */
    readonly unstarted: ReadonlyArray<UnstartedSettleScript>;
    /**
     * Marks the settlement's script queued if its settlement's write persisted it. A move deletes
     * the row first, and re-inserting it here would run the script in the folder it moved to.
     */
    readonly enqueue: (
      threadId: ThreadId,
      settledAt: DateTime.Utc,
    ) => Effect.Effect<boolean, SqlError.SqlError>;
    /** Clears the queued script once it started or has nothing left to run. */
    readonly settle: (threadId: ThreadId, settledAt: DateTime.Utc) => Effect.Effect<void>;
    /**
     * Clears any queued script for a thread that will definitely not run one, when the settlement
     * it was queued for is no longer known (for example, the thread was re-engaged or deleted).
     */
    readonly dequeue: (threadId: ThreadId) => Effect.Effect<void>;
    /** Whether the table still queues it: a workspace move deletes the row in its own write. */
    readonly isPersisted: (threadId: ThreadId) => Effect.Effect<boolean, SqlError.SqlError>;
  }
>()("t3/orchestration-v2/PendingSettleScripts") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Loaded while the server builds, so storage cleanup sees these before its first sweep.
  const rows = yield* sql<{ readonly threadId: string; readonly settledAt: string }>`
    SELECT thread_id AS "threadId", settled_at AS "settledAt"
    FROM pending_settle_scripts
    ORDER BY settled_at
  `.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("reading unstarted settle scripts failed", { cause }).pipe(Effect.as([])),
    ),
  );
  const unstarted = rows.flatMap((row) => {
    const settledAt = DateTime.make(row.settledAt);
    return settledAt._tag === "Some"
      ? [{ threadId: ThreadId.make(row.threadId), settledAt: DateTime.toUtc(settledAt.value) }]
      : [];
  });
  // Mirrors the table, so a queued script keeps its worktree until it is settled, not just while it runs.
  const queued = new Map<ThreadId, string>(
    unstarted.map((script) => [script.threadId, DateTime.formatIso(script.settledAt)]),
  );
  const counts = new Map<ThreadId, number>();
  return PendingSettleScripts.of({
    has: (threadId) => counts.has(threadId) || queued.has(threadId),
    isQueued: (threadId, settledAt) => queued.get(threadId) === DateTime.formatIso(settledAt),
    track: (threadId) => (effect) =>
      Effect.acquireUseRelease(
        Effect.sync(() => counts.set(threadId, (counts.get(threadId) ?? 0) + 1)),
        () => effect,
        () =>
          Effect.sync(() => {
            const count = (counts.get(threadId) ?? 1) - 1;
            if (count === 0) counts.delete(threadId);
            else counts.set(threadId, count);
          }),
      ),
    unstarted,
    enqueue: Effect.fn("PendingSettleScripts.enqueue")(function* (threadId, settledAt) {
      const iso = DateTime.formatIso(settledAt);
      const rows = yield* sql`
        SELECT 1 FROM pending_settle_scripts WHERE thread_id = ${threadId} AND settled_at = ${iso}
      `;
      if (rows.length === 0) return false;
      queued.set(threadId, iso);
      return true;
    }),
    // Only the settlement it was queued for: a later settlement of the thread stays queued.
    settle: Effect.fn("PendingSettleScripts.settle")(function* (threadId, settledAt) {
      const iso = DateTime.formatIso(settledAt);
      if (queued.get(threadId) === iso) queued.delete(threadId);
      yield* sql`
        DELETE FROM pending_settle_scripts
        WHERE thread_id = ${threadId} AND settled_at = ${iso}
      `.pipe(Effect.ignore({ log: true }));
    }),
    dequeue: Effect.fn("PendingSettleScripts.dequeue")(function* (threadId) {
      queued.delete(threadId);
      yield* sql`
        DELETE FROM pending_settle_scripts WHERE thread_id = ${threadId}
      `.pipe(Effect.ignore({ log: true }));
    }),
    isPersisted: Effect.fn("PendingSettleScripts.isPersisted")(function* (threadId) {
      const rows = yield* sql`SELECT 1 FROM pending_settle_scripts WHERE thread_id = ${threadId}`;
      return rows.length > 0;
    }),
  });
});

export const layer = Layer.effect(PendingSettleScripts, make);
