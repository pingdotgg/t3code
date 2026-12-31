import { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import {
  type ProviderUsageReader,
  type UsageRecord,
  parseTimestampMs,
} from "@t3tools/provider-core/server/usage";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { withRunSelections } from "./usageRunSelections.ts";
import { readDirectoryVolumeId } from "./usageTranscriptReader.ts";

const decodeUsage = Schema.decodeUnknownOption(Schema.fromJsonString(TurnTokenUsage));

interface AcpTurn {
  readonly instanceId: string;
  readonly sessionId: string;
  readonly completedAt: string;
  readonly model: string | null;
  readonly usage: string;
}

function asRecord(turn: AcpTurn): UsageRecord | undefined {
  const timestampMs = parseTimestampMs(turn.completedAt);
  const decoded = decodeUsage(turn.usage);
  if (timestampMs === null || Option.isNone(decoded)) return;
  const usage = decoded.value;
  if (usage.usageStatus !== "complete" || usage.localCommand) return;
  const {
    inputTokens,
    outputTokens,
    cachedInputTokens = 0,
    cacheCreationTokens = 0,
    reasoningTokens = 0,
  } = usage;
  const uncachedInputTokens = inputTokens - cachedInputTokens - cacheCreationTokens;
  if (uncachedInputTokens < 0 || reasoningTokens > outputTokens || inputTokens + outputTokens === 0)
    return;
  // A turn spanning several models gives us no way to divide its tokens among them.
  const models = usage.models ?? [];
  const model = models.length > 1 ? undefined : (models[0] ?? turn.model);
  return {
    provider: "acpRegistry",
    sessionId: turn.sessionId,
    timestampMs,
    model: (typeof model === "string" && model.trim()) || "Unknown",
    totals: {
      uncachedInputTokens,
      cachedInputTokens,
      cacheCreationTokens,
      outputTokens,
      reasoningTokens,
    },
    speed: "standard",
    contextSizeUnknown: true,
    reportedCostUsd: null,
    dedupeKey: null, // One row per provider turn, even when an agent reuses a native turn ID.
  };
}

export const acpUsage = {
  kind: "scan",
  provider: "acpRegistry",
  scan: Effect.fn("acpUsage.scan")(function* ({
    instances,
    windowStartMs,
    windowEndMs,
    stateDir,
    fromMemory,
  }) {
    if (instances.length === 0) return [];
    const ids = instances.map(({ instanceId }) => instanceId);
    if (fromMemory)
      return ids.map((dir) => ({ dir, volumeId: "", files: [], refreshing: true as const }));
    const sql = yield* SqlClient.SqlClient;
    const since = DateTime.formatIso(DateTime.makeUnsafe(windowStartMs));
    const until = windowEndMs === undefined ? Option.none() : DateTime.make(windowEndMs);
    const volumeId =
      stateDir === undefined ? "" : yield* Effect.promise(() => readDirectoryVolumeId(stateDir));
    // ACP agents can also be used through a native driver. Keep the agent's session ID
    // so Usage can prefer a transcript it already counted. Context snapshots are cumulative.
    const recorded = sql`
      SELECT t.thread_id, a.run_id, a.attempt_id, p.provider_instance_id AS instanceId,
             COALESCE(NULLIF(trim(json_extract(t.payload_json, '$.nativeThreadRef.nativeId')), ''),
                      NULLIF(trim(json_extract(a.payload_json, '$.nativeThreadId')), ''),
                      NULLIF(trim(json_extract(p.payload_json, '$.nativeThreadRef.nativeId')), ''),
                      t.provider_thread_id) AS sessionId,
             t.completed_at AS completedAt, NULLIF(trim(json_extract(t.payload_json, '$.model')), '') AS turnModel,
             json_extract(t.payload_json, '$.turnTokenUsage') AS usage
      FROM orchestration_v2_projection_provider_threads p
      JOIN orchestration_v2_projection_provider_turns t ON t.provider_thread_id = p.provider_thread_id
      JOIN orchestration_v2_projection_run_attempts a ON a.attempt_id = t.run_attempt_id
        AND a.thread_id = t.thread_id AND a.provider_thread_id = t.provider_thread_id
        AND a.provider_instance_id = p.provider_instance_id
      WHERE p.driver = 'acpRegistry' AND ${sql.in("p.provider_instance_id", ids)}
        AND t.status = 'completed' AND t.completed_at >= ${since}
        ${Option.isSome(until) ? sql`AND t.completed_at < ${DateTime.formatIso(until.value)}` : sql``}
        AND COALESCE(json_extract(t.payload_json, '$.promptDropped'), 0) = 0
        AND json_extract(t.payload_json, '$.turnTokenUsage.usageStatus') = 'complete'
        AND COALESCE(json_extract(t.payload_json, '$.turnTokenUsage.localCommand'), 0) = 0
    `;
    // Only consult run history when neither the turn nor its token counts name a model.
    const needsSelection = sql`turnModel IS NULL AND json_extract(usage, '$.models[0]') IS NULL`;
    const turns = yield* sql<AcpTurn>`
      ${withRunSelections(sql, recorded, needsSelection)}
      SELECT m.instanceId, m.sessionId, m.completedAt, m.usage,
             COALESCE(m.turnModel, CASE
               WHEN s.attempt_id IS NULL THEN json_extract(r.payload_json, '$.modelSelection.model')
               WHEN COALESCE(json_extract(s.selection_json, '$.instanceId'),
                             json_extract(s.selection_json, '$.provider')) = m.instanceId
                 THEN json_extract(s.selection_json, '$.model')
             END) AS model
      FROM matched m
      LEFT JOIN first_running_selections s USING (thread_id, run_id, attempt_id)
      LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = m.run_id
        AND r.thread_id = m.thread_id AND r.provider_instance_id = m.instanceId
    `.pipe(readOnly, Effect.option);
    if (Option.isNone(turns)) {
      return ids.map((dir) => ({
        dir,
        volumeId,
        files: [],
        status: "failed" as const,
        message: "Could not read recorded ACP usage.",
      }));
    }
    const grouped = Map.groupBy(turns.value, (turn) => turn.instanceId);
    return ids.map((dir) => {
      const records = (grouped.get(dir) ?? []).flatMap((turn) => asRecord(turn) ?? []);
      return { dir, volumeId, files: [{ path: dir, records }] };
    });
  }),
} satisfies ProviderUsageReader<unknown, SqlClient.SqlClient>;
