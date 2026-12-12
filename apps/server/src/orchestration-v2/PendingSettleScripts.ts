import { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

export interface UnstartedSettleScript {
  readonly threadId: ThreadId;
  readonly settledAt: DateTime.Utc;
  readonly nextIndex: number;
}

/**
 * Threads whose settle script is queued or running. Settlement closes a thread's terminals before
 * its script gets the server-wide slot, so storage cleanup keeps these worktrees until it does.
 * The queue is persisted until the last script's command reaches a shell, with how far the
 * settlement's scripts got, so a restart runs only the ones that had not started.
 */
export class PendingSettleScripts extends Context.Service<
  PendingSettleScripts,
  {
    readonly has: (threadId: ThreadId) => boolean;
    readonly track: (
      threadId: ThreadId,
    ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    /** Settle scripts that were queued but had not started when the server started. */
    readonly unstarted: ReadonlyArray<UnstartedSettleScript>;
    readonly enqueue: (threadId: ThreadId, settledAt: DateTime.Utc) => Effect.Effect<void>;
    /** Position of the first settle script of this settlement whose command has not reached a shell. */
    readonly nextIndex: (threadId: ThreadId, settledAt: DateTime.Utc) => number;
    /** Records that the settlement's scripts before `nextIndex` reached a shell. */
    readonly advance: (
      threadId: ThreadId,
      settledAt: DateTime.Utc,
      nextIndex: number,
    ) => Effect.Effect<void>;
    /** Clears the queued script once it started or has nothing left to run. */
    readonly settle: (threadId: ThreadId, settledAt: DateTime.Utc) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/PendingSettleScripts") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Loaded while the server builds, so storage cleanup sees these before its first sweep.
  const rows = yield* sql<{
    readonly threadId: string;
    readonly settledAt: string;
    readonly nextIndex: number;
  }>`
    SELECT thread_id AS "threadId", settled_at AS "settledAt", next_index AS "nextIndex"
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
      ? [
          {
            threadId: ThreadId.make(row.threadId),
            settledAt: DateTime.toUtc(settledAt.value),
            nextIndex: row.nextIndex,
          },
        ]
      : [];
  });
  // Mirrors the table, so a queued script keeps its worktree until it is settled, not just while it runs.
  const queued = new Map<ThreadId, { readonly settledAt: string; readonly nextIndex: number }>(
    unstarted.map((script) => [
      script.threadId,
      { settledAt: DateTime.formatIso(script.settledAt), nextIndex: script.nextIndex },
    ]),
  );
  const counts = new Map<ThreadId, number>();
  return PendingSettleScripts.of({
    has: (threadId) => counts.has(threadId) || queued.has(threadId),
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
      // A re-emitted settlement keeps its progress; a new one starts from the first script.
      if (queued.get(threadId)?.settledAt === iso) return;
      queued.set(threadId, { settledAt: iso, nextIndex: 0 });
      yield* sql`
        INSERT INTO pending_settle_scripts (thread_id, settled_at)
        VALUES (${threadId}, ${iso})
        ON CONFLICT (thread_id) DO UPDATE SET settled_at = excluded.settled_at, next_index = 0
      `.pipe(Effect.ignore({ log: true }));
    }),
    nextIndex: (threadId, settledAt) => {
      const entry = queued.get(threadId);
      return entry?.settledAt === DateTime.formatIso(settledAt) ? entry.nextIndex : 0;
    },
    advance: Effect.fn("PendingSettleScripts.advance")(function* (threadId, settledAt, nextIndex) {
      const iso = DateTime.formatIso(settledAt);
      if (queued.get(threadId)?.settledAt !== iso) return;
      queued.set(threadId, { settledAt: iso, nextIndex });
      yield* sql`
        UPDATE pending_settle_scripts SET next_index = ${nextIndex}
        WHERE thread_id = ${threadId} AND settled_at = ${iso}
      `.pipe(Effect.ignore({ log: true }));
    }),
    // Only the settlement it was queued for: a later settlement of the thread stays queued.
    settle: Effect.fn("PendingSettleScripts.settle")(function* (threadId, settledAt) {
      const iso = DateTime.formatIso(settledAt);
      if (queued.get(threadId)?.settledAt === iso) queued.delete(threadId);
      yield* sql`
        DELETE FROM pending_settle_scripts
        WHERE thread_id = ${threadId} AND settled_at = ${iso}
      `.pipe(Effect.ignore({ log: true }));
    }),
  });
});

export const layer = Layer.effect(PendingSettleScripts, make);
