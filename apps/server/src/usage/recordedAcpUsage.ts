import { UsageReadError } from "@t3tools/contracts/usage";
import type { ProviderUsageReader, UsageRecord } from "@t3tools/provider-core/server/usage";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

interface RecordedTurn {
  turnId: string;
  sessionId: string;
  completedAt: string;
  model: string | null;
  input: number;
  output: number;
  cached: number;
  written: number;
  reasoning: number;
}

export const recordedAcpUsage = {
  kind: "scan",
  provider: "acpRegistry",
  scan: ({ instances, windowStartMs, retentionCutoffMs, fromMemory, stateDir }) =>
    Effect.forEach(instances, ({ instanceId }) =>
      Effect.gen(function* () {
        const dir = instanceId;
        const source = {
          dir,
          volumeId: Buffer.from(
            new Uint8Array(
              yield* Effect.promise(() =>
                crypto.subtle.digest("SHA-256", new TextEncoder().encode(stateDir ?? dir)),
              ),
            ),
          ).toString("hex"),
        };
        if (fromMemory) return { ...source, files: [], refreshing: true as const };
        const sql = yield* SqlClient.SqlClient;
        const since = DateTime.formatIso(
          DateTime.makeUnsafe(Math.max(windowStartMs, retentionCutoffMs)),
        );
        // tokenUsage is a context snapshot. Only turnTokenUsage represents incremental work.
        const rows = yield* sql<RecordedTurn>`
        SELECT t.provider_turn_id AS turnId, t.provider_thread_id AS sessionId,
          t.completed_at AS completedAt,
          coalesce(json_extract(t.payload_json, '$.model'),
            json_extract(t.payload_json, '$.turnTokenUsage.models[0]'),
            json_extract(r.payload_json, '$.modelSelection.model')) AS model,
          json_extract(t.payload_json, '$.turnTokenUsage.inputTokens') AS input,
          json_extract(t.payload_json, '$.turnTokenUsage.outputTokens') AS output,
          coalesce(json_extract(t.payload_json, '$.turnTokenUsage.cachedInputTokens'),0) AS cached,
          coalesce(json_extract(t.payload_json, '$.turnTokenUsage.cacheCreationTokens'),0) AS written,
          coalesce(json_extract(t.payload_json, '$.turnTokenUsage.reasoningTokens'),0) AS reasoning
        FROM orchestration_v2_projection_provider_threads p
        JOIN orchestration_v2_projection_provider_turns t ON t.provider_thread_id = p.provider_thread_id
        LEFT JOIN orchestration_v2_projection_run_attempts a ON a.attempt_id = t.run_attempt_id
        LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = a.run_id AND r.provider_instance_id = p.provider_instance_id
        WHERE p.provider_instance_id = ${instanceId} AND p.driver = 'acpRegistry'
          AND t.completed_at >= ${since}
          AND json_extract(t.payload_json, '$.turnTokenUsage.usageStatus') = 'complete'
          AND coalesce(json_extract(t.payload_json, '$.turnTokenUsage.localCommand'),0) = 0
      `.pipe(
          Effect.mapError(
            (cause) =>
              new UsageReadError({
                reason: "scanFailed",
                detail: "Could not read recorded ACP turns.",
                cause,
              }),
          ),
        );
        const records = rows.map((row): UsageRecord => ({
          provider: "acpRegistry",
          timestampMs: Date.parse(row.completedAt),
          model: row.model ?? "Unknown",
          ...(row.model ? { rateModel: row.model } : {}),
          sessionId: row.sessionId,
          totals: {
            uncachedInputTokens: row.input - row.cached - row.written,
            cachedInputTokens: row.cached,
            cacheCreationTokens: row.written,
            outputTokens: row.output,
            reasoningTokens: row.reasoning,
          },
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey: row.turnId,
        }));
        return { ...source, files: [{ path: dir, records }] };
      }),
    ),
} satisfies ProviderUsageReader<unknown, SqlClient.SqlClient>;
