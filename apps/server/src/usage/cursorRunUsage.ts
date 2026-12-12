import { TurnTokenUsage } from "@t3tools/contracts";
import { cursorRateModel } from "@t3tools/provider-cursor/server/accountUsage";
import {
  parseTimestampMs,
  totalTokens,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const decodeUsage = Schema.decodeUnknownOption(Schema.fromJsonString(TurnTokenUsage));
const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

export const readCursorRunUsage = Effect.fn("readCursorRunUsage")(function* (input: {
  readonly instanceIds: readonly string[];
  readonly sinceMs: number;
  readonly untilMs: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly provider_thread_id: string;
    readonly completed_at: string;
    readonly usage_json: string;
    readonly executed_model: string | null;
    readonly requested_model: string | null;
  }>`
    SELECT turn.provider_thread_id, turn.completed_at,
      json_extract(turn.payload_json, '$.turnTokenUsage') AS usage_json,
      json_extract(turn.payload_json, '$.model') AS executed_model,
      -- Cleanup removes run projections but preserves the attempt's first running event.
      coalesce(
        json_extract(run.payload_json, '$.modelSelection.model'),
        (
          SELECT json_extract(event.payload_json, '$.modelSelection.model')
          FROM orchestration_events AS event
          WHERE event.aggregate_kind = 'thread'
            AND event.application_event_version = 2
            AND event.stream_id = attempt.thread_id
            AND event.event_type = 'run.updated'
            AND json_extract(event.payload_json, '$.id') = attempt.run_id
            AND json_extract(event.payload_json, '$.activeAttemptId') = attempt.attempt_id
            AND json_extract(event.payload_json, '$.status') = 'running'
          ORDER BY event.sequence
          LIMIT 1
        )
      ) AS requested_model
    FROM orchestration_v2_projection_provider_threads AS thread
    JOIN orchestration_v2_projection_provider_turns AS turn
      ON turn.provider_thread_id = thread.provider_thread_id
    LEFT JOIN orchestration_v2_projection_run_attempts AS attempt
      ON attempt.attempt_id = turn.run_attempt_id
      AND attempt.thread_id = turn.thread_id
    LEFT JOIN orchestration_v2_projection_runs AS run
      ON run.run_id = attempt.run_id AND run.thread_id = attempt.thread_id
    WHERE thread.driver = 'cursor'
      AND thread.provider_instance_id IN (SELECT value FROM json_each(${encodeIds(input.instanceIds)}))
      AND coalesce(json_extract(attempt.payload_json, '$.providerInstanceId'), thread.provider_instance_id)
        = thread.provider_instance_id
      AND turn.completed_at >= ${DateTime.formatIso(DateTime.makeUnsafe(input.sinceMs))}
      AND turn.completed_at <= ${DateTime.formatIso(DateTime.makeUnsafe(input.untilMs))}
      AND json_type(turn.payload_json, '$.turnTokenUsage') = 'object'
  `.pipe(NodeSqliteClient.readOnly);

  const records: UsageRecord[] = [];
  for (const row of rows) {
    const usage = decodeUsage(row.usage_json);
    const timestampMs = parseTimestampMs(row.completed_at);
    if (Option.isNone(usage) || timestampMs === null || usage.value.localCommand === true) continue;
    const inputTokens = usage.value.inputTokens ?? Infinity;
    const cachedInputTokens = Math.min(usage.value.cachedInputTokens ?? 0, inputTokens);
    const cacheCreationTokens = Math.min(
      usage.value.cacheCreationTokens ?? 0,
      inputTokens - cachedInputTokens,
    );
    const outputTokens = usage.value.outputTokens ?? 0;
    const totals = {
      uncachedInputTokens: Math.max(
        0,
        (usage.value.inputTokens ?? 0) - cachedInputTokens - cacheCreationTokens,
      ),
      cachedInputTokens,
      cacheCreationTokens,
      outputTokens,
      reasoningTokens: Math.min(outputTokens, usage.value.reasoningTokens ?? 0),
    };
    if (totalTokens(totals) === 0) continue;

    const model =
      row.executed_model?.trim() ||
      usage.value.models?.[0] ||
      row.requested_model?.trim() ||
      "unknown";
    records.push({
      provider: "cursor",
      timestampMs,
      model,
      rateModel: cursorRateModel(model),
      sessionId: row.provider_thread_id,
      totals,
      reportedCostUsd: null,
      speed: model.endsWith("-fast") ? "fast" : "standard",
      dedupeKey: null,
    });
  }
  return records;
});
