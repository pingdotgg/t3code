import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

const MAX_ANCESTOR_HOPS = 32;

/**
 * Records that `threadId` touched personal Slack data. Called before contacting TruSphere so a
 * concurrent guest-share attempt cannot race ahead and expose Slack content.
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
 * True if `threadId` or any thread it was forked or branched from has ever accessed personal Slack.
 * Fails closed (`true`) if the taint table cannot be read.
 */
export const isPersonalSlackThreadOrAncestor = Effect.fn("PersonalSlackTaint.check")(
  function* (sql: SqlClient.SqlClient, threadId: ThreadId) {
    const visited = new Set<string>();
    const queue: Array<string> = [threadId];
    while (queue.length > 0 && visited.size < MAX_ANCESTOR_HOPS) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);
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
