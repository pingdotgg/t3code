import type { DelegatedTaskRole } from "@t3tools/contracts/delegatedTaskRole";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { AutoQuotaEntitlement } from "./autoQuotaCapacity.ts";

export const usageHistoryForRoutingMs = 35 * 24 * 60 * 60_000;

type StoredMeter = {
  readonly entitlement: string;
  readonly meter: string;
  readonly observed_ms: number;
  readonly reset_ms: number | null;
  readonly percent_used: number;
};
export const captureQuotaSamples = Effect.fn("AutoQuotaHistory.captureQuotaSamples")(function* (
  accounts: readonly AutoQuotaEntitlement[],
  nowMs: number,
) {
  const rows = new Map<string, StoredMeter>();
  for (const account of accounts) {
    if (account.key === null) continue;
    for (const route of account.routes) {
      for (const window of route.windows) {
        if (
          window.evidence !== "measured" ||
          window.remainingPercent === null ||
          !window.observedAt ||
          window.definitionKey === null
        )
          continue;
        const observedAt = Date.parse(window.observedAt);
        const key = encodeSampleKey([account.key, window.definitionKey, window.observedAt]);
        rows.set(key, {
          entitlement: account.key,
          meter: window.definitionKey,
          observed_ms: observedAt,
          reset_ms: window.resetsAt ? Date.parse(window.resetsAt) : null,
          percent_used: window.usedPercent ?? 100 - window.remainingPercent,
        });
      }
    }
  }
  if (!rows.size) return;
  const sql = yield* SqlClient.SqlClient;
  const batch = Array.from(rows.values());
  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (let offset = 0; offset < batch.length; offset += 100) {
        const chunk = batch.slice(offset, offset + 100);
        if (!Arr.isArrayNonEmpty(chunk)) continue;
        yield* sql`INSERT OR IGNORE INTO auto_quota_samples ${sql.insert(chunk)}`;
      }
      yield* sql`DELETE FROM auto_quota_samples WHERE observed_ms < ${nowMs - usageHistoryForRoutingMs}`;
    }),
  );
});

const encodeSampleKey = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

export const readQuotaSamples = Effect.fn("AutoQuotaHistory.readQuotaSamples")(function* (
  accounts: readonly AutoQuotaEntitlement[],
  sinceMs: number,
) {
  const keys = [...new Set(accounts.flatMap(({ key }) => (key === null ? [] : [key])))];
  if (!keys.length) return [];
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<StoredMeter>`SELECT entitlement, meter, observed_ms, reset_ms, percent_used
    FROM auto_quota_samples WHERE ${sql.in("entitlement", keys)} AND observed_ms >= ${sinceMs}
    ORDER BY entitlement, meter, observed_ms`;
});

interface QuotaRunRow {
  readonly run_id: string;
  readonly account: ProviderInstanceId;
  readonly requested: string;
  readonly completed: string | null;
  readonly status: string;
  readonly selection: string;
  readonly driver: string | null;
  readonly owner: string | null;
  readonly work_class: "interactive" | "scheduled" | "delegated" | "text";
  readonly delegated_role: DelegatedTaskRole | null;
  readonly auto_decided: string | null;
  readonly native_id: string | null;
  readonly native_start: string | null;
  readonly native_end: string | null;
}

export const readQuotaRuns = Effect.fn("AutoQuotaHistory.readQuotaRuns")(function* (
  aliases: readonly ModelSelection["instanceId"][],
  since: string,
) {
  if (!aliases.length) return [];
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<QuotaRunRow>`SELECT r.run_id, r.provider_instance_id AS account,
    r.requested_at AS requested, r.completed_at AS completed, r.status,
    json_extract(r.payload_json, '$.modelSelection') AS selection,
    json_extract(r.payload_json, '$.autoRoute.entitlement') AS owner,
    json_extract(r.payload_json, '$.autoRoute.driver') AS driver,
    json_extract(r.payload_json, '$.autoRoute.decidedAt') AS auto_decided,
    COALESCE(json_extract(r.payload_json, '$.autoRoute.workClass'), CASE
      WHEN json_extract(r.payload_json, '$.delegatedTaskId') IS NOT NULL
        OR json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent' THEN 'delegated'
      WHEN json_extract(t.payload_json, '$.scheduledTaskId') IS NOT NULL THEN 'scheduled'
      ELSE 'interactive' END) AS work_class,
    COALESCE(json_extract(r.payload_json, '$.autoRoute.role'), (
      SELECT json_extract(s.payload_json, '$.workflowRole') FROM orchestration_v2_projection_subagents s
      WHERE s.child_thread_id = r.thread_id ORDER BY s.started_at DESC, s.subagent_id LIMIT 1
    )) AS delegated_role,
    p.provider_turn_id AS native_id, p.started_at AS native_start, p.completed_at AS native_end
    FROM orchestration_v2_projection_runs r
    JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
    LEFT JOIN orchestration_v2_projection_run_attempts a ON a.run_id = r.run_id
    LEFT JOIN orchestration_v2_projection_provider_turns p ON p.run_attempt_id = a.attempt_id
    WHERE r.provider_instance_id IN ${sql.in(aliases)} AND
      (r.completed_at IS NULL OR r.completed_at >= ${since})
    ORDER BY r.requested_at, r.run_id, p.provider_turn_id`;
});

// Weak turn IDs can be allocated before sending a prompt. Require native output or metering.
export const attributableNativeTurn = (sql: SqlClient.SqlClient) => sql`
  p.thread_id = a.thread_id AND p.provider_thread_id = a.provider_thread_id
  AND p.node_id = a.root_node_id AND p.started_at IS NOT NULL
  AND p.status <> 'pending' AND json_extract(p.payload_json, '$.nativeWakeStarted') IS NOT 0
  AND json_extract(p.payload_json, '$.turnTokenUsage.localCommand') IS NOT 1
  AND length(json_extract(p.payload_json, '$.nativeTurnRef.nativeId')) > 0
  AND (
    json_extract(p.payload_json, '$.nativeTurnRef.strength') = 'strong'
    OR json_extract(p.payload_json, '$.turnTokenUsage.inputTokens') > 0
    OR json_extract(p.payload_json, '$.turnTokenUsage.outputTokens') > 0
    OR EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items i
      WHERE i.provider_turn_id = p.provider_turn_id AND i.thread_id = p.thread_id
        AND i.run_id = a.run_id AND i.provider_thread_id = p.provider_thread_id
        AND i.type = 'assistant_message'
        AND json_extract(i.payload_json, '$.nativeItemRef.driver') =
          json_extract(p.payload_json, '$.nativeTurnRef.driver')
    )
  )`;

export const readQuotaRotationStarts = Effect.fn("AutoQuotaHistory.readQuotaRotationStarts")(
  function* (aliases: readonly ProviderInstanceId[], since: string, through: string) {
    if (!aliases.length) return [];
    const sql = yield* SqlClient.SqlClient;
    const starts = yield* sql<{
      readonly demand: string;
      readonly account: ProviderInstanceId;
      readonly driver: string;
      readonly owner: string | null;
      readonly started: string;
    }>`
      SELECT COALESCE(json_extract(r.payload_json, '$.demandId'),
          json_array(r.thread_id, json_extract(r.payload_json, '$.userMessageId'), CASE
            WHEN json_extract(r.payload_json, '$.userMessageId') IS NULL THEN r.run_id END)) AS demand,
        a.provider_instance_id AS account,
        json_extract(p.payload_json, '$.nativeTurnRef.driver') AS driver,
        CASE WHEN a.attempt_id = json_extract(r.payload_json, '$.activeAttemptId')
          AND a.provider_instance_id = json_extract(r.payload_json, '$.autoRoute.selection.instanceId')
          THEN json_extract(r.payload_json, '$.autoRoute.entitlement') END AS owner,
        p.started_at AS started
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_run_attempts a ON a.run_id = r.run_id AND a.thread_id = r.thread_id
      JOIN orchestration_v2_projection_provider_turns p ON p.run_attempt_id = a.attempt_id
      WHERE r.provider_instance_id IN ${sql.in(aliases)}
        AND (r.completed_at IS NULL OR r.completed_at >= ${since})
        AND p.started_at >= ${since} AND p.started_at <= ${through}
        AND (json_extract(r.payload_json, '$.demandId') IS NOT NULL OR (
          json_extract(r.payload_json, '$.automaticContinuationOfRunId') IS NULL
          AND json_extract(r.payload_json, '$.restartContinuationOfRunId') IS NULL))
        AND ${attributableNativeTurn(sql)}
      ORDER BY julianday(p.started_at), a.attempt_ordinal, r.run_id, p.provider_turn_id`;
    return [...Map.groupBy(starts, (start) => start.demand).values()].flatMap(
      ([first, ...later]) => {
        if (!first) return [];
        const at = Date.parse(first.started);
        const ambiguous = later.some(
          (start) =>
            Date.parse(start.started) === at &&
            (start.account !== first.account || start.driver !== first.driver),
        );
        return Number.isFinite(at) && !ambiguous ? [first] : [];
      },
    );
  },
);
