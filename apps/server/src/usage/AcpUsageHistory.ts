import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import {
  AcpUsageHistory,
  AcpUsageHistoryReadError,
} from "@t3tools/provider-acp-registry/server/usage";
import { parseTimestampMs } from "@t3tools/provider-core/server/usage";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";

const decodeUsage = Schema.decodeUnknownOption(Schema.fromJsonString(TurnTokenUsage));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const { dbPath } = yield* ServerConfig.ServerConfig;

  const readTurns = Effect.fn("AcpUsageHistory.readTurns")(function* (input: {
    readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
    readonly sinceMs: number;
  }) {
    const rows = yield* sql<{
      readonly instance_id: string;
      readonly provider_turn_id: string;
      readonly native_session_id: string;
      readonly completed_at: string;
      readonly usage_json: string;
      readonly model: string;
    }>`
      SELECT
        attempt.provider_instance_id AS instance_id,
        turn.provider_turn_id AS provider_turn_id,
        COALESCE(
          json_extract(attempt.payload_json, '$.nativeThreadId'),
          turn.provider_thread_id
        ) AS native_session_id,
        turn.completed_at AS completed_at,
        json_extract(turn.payload_json, '$.turnTokenUsage') AS usage_json,
        COALESCE(
          json_extract(turn.payload_json, '$.model'),
          json_extract(turn.payload_json, '$.selectedModel')
        ) AS model
      FROM orchestration_v2_projection_provider_turns AS turn
        INDEXED BY orchestration_v2_provider_turns_acp_completed_idx
      JOIN orchestration_v2_projection_run_attempts AS attempt
        ON attempt.attempt_id = turn.run_attempt_id
      WHERE json_extract(turn.payload_json, '$.nativeTurnRef.driver') = 'acpRegistry'
        AND turn.completed_at >= ${DateTime.formatIso(DateTime.makeUnsafe(input.sinceMs))}
        AND json_extract(turn.payload_json, '$.turnTokenUsage') IS NOT NULL
        -- Turns from before T3 Code counted ACP usage name no model.
        AND json_extract(turn.payload_json, '$.selectedModel') IS NOT NULL
        AND ${sql.in("attempt.provider_instance_id", input.instanceIds)}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => new AcpUsageHistoryReadError({ cause })),
    );
    return rows.flatMap((row) => {
      const completedAtMs = parseTimestampMs(row.completed_at);
      const usage = decodeUsage(row.usage_json);
      return completedAtMs === null || Option.isNone(usage)
        ? []
        : [
            {
              instanceId: ProviderInstanceId.make(row.instance_id),
              providerTurnId: row.provider_turn_id,
              nativeSessionId: row.native_session_id,
              completedAtMs,
              model: row.model,
              usage: usage.value,
            },
          ];
    });
  });

  return AcpUsageHistory.of({ sourcePath: dbPath, readTurns });
});

export const layer = Layer.effect(AcpUsageHistory, make);
