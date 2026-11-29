import type { KinAgentId, KinOrgId, KinWakeupId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export interface CachePart {
  readonly fingerprint: string;
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly seat: "owner" | "confined";
  readonly model: string;
}

export interface CacheUsage {
  readonly read: number;
  readonly written: number;
  readonly input?: number;
}

const encodeUsage = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      read: Schema.Number,
      written: Schema.Number,
      input: Schema.optionalKey(Schema.Number),
    }),
  ),
);

export const recordUse = Effect.fn("KinCacheParts.recordUse")(function* (
  part: CachePart,
  turn: {
    readonly wakeupId: KinWakeupId;
    readonly startedAt: number;
    readonly lastRequestAt: number;
    readonly freshUsage?: CacheUsage;
    readonly maintenance?: boolean;
  },
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      if (turn.maintenance) {
        yield* sql`UPDATE kin_cache_parts SET last_request_at = MAX(last_request_at, ${turn.lastRequestAt})
          WHERE fingerprint = ${part.fingerprint} AND org_id = ${part.orgId} AND agent_id = ${part.agentId}`;
        return;
      }
      const usage = turn.freshUsage === undefined ? null : yield* encodeUsage(turn.freshUsage);
      const stamped = yield* sql`UPDATE kin_wakeups SET cache_part = ${part.fingerprint},
        cache_request_started_at = ${turn.startedAt},
        cache_measurement = ${usage}
        WHERE org_id = ${part.orgId} AND agent_id = ${part.agentId} AND wakeup_id = ${turn.wakeupId}
          AND kind = 'turn' AND cache_part IS NULL RETURNING wakeup_id`;
      if (stamped.length === 0) return;
      yield* sql`INSERT INTO kin_cache_parts (fingerprint, org_id, seat, agent_id, model,
        last_request_at, last_turn_at) VALUES (${part.fingerprint}, ${part.orgId}, ${part.seat},
        ${part.agentId}, ${part.model}, ${turn.lastRequestAt}, ${turn.lastRequestAt})
        ON CONFLICT(fingerprint) DO UPDATE SET
          last_request_at = MAX(last_request_at, excluded.last_request_at),
          last_turn_at = MAX(last_turn_at, excluded.last_turn_at)`;
    }),
  );
});
