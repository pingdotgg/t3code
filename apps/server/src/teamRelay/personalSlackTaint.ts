import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

const MAX_ANCESTOR_HOPS = 32;

// Keyed per SqlClient so isolated in-memory databases never contend, while every service sharing
// the server's database sees in-flight Slack reads before a durable taint row is committed.
const inFlightBySql = new WeakMap<SqlClient.SqlClient, Map<string, number>>();

const isPersonalSlackInFlight = (sql: SqlClient.SqlClient, threadId: string) =>
  (inFlightBySql.get(sql)?.get(threadId) ?? 0) > 0;

/**
 * Holds an in-memory barrier on `threadId` while a personal Slack request runs, so concurrent
 * guest/Ping share attempts are refused without leaving a durable taint row if the request itself
 * is refused or fails before returning Slack data.
 */
export const withPersonalSlackGuard = <A, E, R>(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    let counts = inFlightBySql.get(sql);
    if (!counts) {
      counts = new Map();
      inFlightBySql.set(sql, counts);
    }
    counts.set(threadId, (counts.get(threadId) ?? 0) + 1);
    return effect.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          const next = (counts.get(threadId) ?? 1) - 1;
          if (next <= 0) counts.delete(threadId);
          else counts.set(threadId, next);
        }),
      ),
    );
  });

/**
 * Records that `threadId` touched personal Slack data. Called inside `withPersonalSlackGuard`
 * once the request succeeds so a refused read never leaves the thread marked.
 */
export const markPersonalSlackThread = Effect.fn("PersonalSlackTaint.mark")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const markedAt = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT OR IGNORE INTO personal_slack_thread_taint (thread_id, marked_at)
    VALUES (${threadId}, ${markedAt})
  `;
});

/**
 * True if `threadId` or any thread it was forked or branched from has ever accessed personal Slack
 * or has a personal Slack request currently in flight. Fails closed (`true`) if the taint table
 * cannot be read.
 */
export const isPersonalSlackThreadOrAncestor = Effect.fn("PersonalSlackTaint.check")(
  function* (sql: SqlClient.SqlClient, threadId: ThreadId) {
    const visited = new Set<string>();
    const queue: Array<string> = [threadId];
    while (queue.length > 0 && visited.size < MAX_ANCESTOR_HOPS) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);
      if (isPersonalSlackInFlight(sql, current)) return true;
      const tainted = yield* sql<{ readonly hit: number }>`
      SELECT 1 AS hit FROM personal_slack_thread_taint WHERE thread_id = ${current} LIMIT 1
    `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => rows.length > 0),
      );
      if (tainted) return true;
      const links = yield* sql<{
        readonly forked_thread_id: string | null;
        readonly parent_thread_id: string | null;
        readonly root_thread_id: string | null;
        readonly moved_from_thread_id: string | null;
      }>`
      SELECT
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.forkedFrom.threadId') END AS forked_thread_id,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END AS parent_thread_id,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END AS root_thread_id,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.movedFrom.threadId') END AS moved_from_thread_id
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${current}
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly);
      const row = links[0];
      if (!row) continue;
      for (const next of [
        row.forked_thread_id,
        row.parent_thread_id,
        row.root_thread_id,
        row.moved_from_thread_id,
      ]) {
        if (next && !visited.has(next)) queue.push(next);
      }
    }
    return false;
  },
  Effect.orElseSucceed(() => true),
);
