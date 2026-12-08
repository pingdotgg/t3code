import { ProviderInstanceId, type ProviderAccountActivityResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const isProviderInstanceId = Schema.is(ProviderInstanceId);

/**
 * When each account last started a provider turn, from this environment's own projection. Only a
 * turn that started counts; selecting an account or a router weighing it writes nothing.
 */
export const readProviderAccountActivity = Effect.fn("readProviderAccountActivity")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ instanceId: string; lastUsedAt: string }>`
    SELECT pt.provider_instance_id AS "instanceId", MAX(turn.started_at) AS "lastUsedAt"
    FROM orchestration_v2_projection_provider_threads AS pt
    JOIN orchestration_v2_projection_provider_turns AS turn
      ON turn.provider_thread_id = pt.provider_thread_id
    WHERE pt.provider_instance_id IS NOT NULL AND turn.started_at IS NOT NULL
    GROUP BY pt.provider_instance_id
  `;
  return {
    accounts: rows.flatMap((row) =>
      isProviderInstanceId(row.instanceId)
        ? [{ instanceId: row.instanceId, lastUsedAt: row.lastUsedAt }]
        : [],
    ),
  } satisfies ProviderAccountActivityResult;
});
