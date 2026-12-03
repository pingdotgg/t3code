import { ForkBotReport, type ForkBotQueueEntry, type ForkBotQueueResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(ForkBotReport));

interface QueueRow {
  readonly threadId: string;
  readonly botId: string;
  readonly settled: number;
  readonly report: string;
}

/**
 * Fork: every item the bots on live threads report, for the user's queue. A bot that also has a
 * settled helper thread reports from its live one, like the sidebar and the map.
 */
export const makeForkBotQueue = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return Effect.gen(function* () {
    const rows = yield* sql<QueueRow>`
      SELECT
        thread_id AS "threadId",
        json_extract(payload_json, '$.botId') AS "botId",
        json_extract(payload_json, '$.settledOverride') IS 'settled' AS settled,
        coalesce(json_extract(payload_json, '$.botReport'), 'null') AS report
      FROM orchestration_v2_projection_threads
      WHERE archived_at IS NULL
        AND deleted_at IS NULL
        AND json_extract(payload_json, '$.botId') IS NOT NULL
      ORDER BY settled, json_extract(payload_json, '$.botReport.reportedAt') DESC
    `;
    const seen = new Set<string>();
    const entries: Array<ForkBotQueueEntry> = [];
    for (const row of rows) {
      if (seen.has(row.botId)) continue;
      seen.add(row.botId);
      // A bot's live thread speaks for it even with an empty queue; a settled helper never does.
      const report = decodeReport(row.report);
      if (report._tag === "None") continue;
      for (const item of report.value.items ?? []) {
        entries.push({ threadId: row.threadId, botId: row.botId, item });
      }
    }
    return { entries } satisfies ForkBotQueueResult;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("bots: queue read failed", { cause }).pipe(
        Effect.as({ entries: [] } satisfies ForkBotQueueResult),
      ),
    ),
  );
});
