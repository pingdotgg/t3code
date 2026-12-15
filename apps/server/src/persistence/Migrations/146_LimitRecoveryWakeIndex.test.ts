import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../Sqlite.ts";
import { traceSqlRouting } from "../testkit/SqliteRouting.ts";

const WAKE_INDEX = "orchestration_v2_projection_threads_limit_recovery_wake_idx";

const layer = Layer.mergeAll(
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
  SqlitePersistence.layerMemory,
);

const insertThread = (
  sql: SqlClient.SqlClient,
  id: string,
  payload: unknown,
  deletedAt: string | null = null,
) =>
  sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, archived_at, deleted_at, payload_json
    ) VALUES (
      ${id}, 'project:test', ${id}, 'codex', 'full-access', 'default',
      '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z', NULL, ${deletedAt},
      ${JSON.stringify(payload)}
    )
  `;

it.layer(layer)("146_LimitRecoveryWakeIndex", (it) => {
  it.effect("wakes on the earliest future reset or snooze and reads the partial index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = DateTime.makeUnsafe("2026-12-05T08:00:00.000Z");

      yield* insertThread(sql, "auto-later", {
        limitRecovery: { autoResume: true, resetAt: "2026-12-05T12:00:00.000Z" },
      });
      yield* insertThread(sql, "auto-earliest", {
        limitRecovery: { autoResume: true, resetAt: "2026-12-05T11:00:00.000Z" },
        snoozedUntil: "2026-12-05T10:00:00.000Z",
      });
      yield* insertThread(sql, "manual", {
        limitRecovery: { autoResume: false, resetAt: "2026-12-05T09:00:00.000Z" },
      });
      yield* insertThread(
        sql,
        "deleted",
        { limitRecovery: { autoResume: true, resetAt: "2026-12-05T09:30:00.000Z" } },
        "2026-12-05T07:00:00.000Z",
      );
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (
          'malformed', 'project:test', 'malformed', 'codex', 'full-access', 'default',
          '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z', NULL, NULL, '{not json'
        )
      `;

      const { queries, trace } = traceSqlRouting();
      assert.strictEqual(
        yield* store.getLimitRecoveryWakeAt(now).pipe(trace),
        DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-05T10:00:00.000Z")),
      );

      const wakeQuery = queries.find((row) => row.query.includes("$.limitRecovery.resetAt"));
      assert.isDefined(wakeQuery, `Expected the wake query, got: ${JSON.stringify(queries)}`);
      const nowIso = DateTime.formatIso(now);
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${wakeQuery!.query}`,
        [nowIso, nowIso],
      );
      const details = plan.map((row) => row.detail);
      assert.isTrue(
        details.some((detail) => detail.includes(WAKE_INDEX)),
        `Expected the wake index, got: ${JSON.stringify(plan)}`,
      );
      assert.isFalse(
        details.some((detail) =>
          /^SCAN (?:TABLE )?orchestration_v2_projection_threads$/.test(detail),
        ),
        `Expected no full table scan, got: ${JSON.stringify(plan)}`,
      );

      // The snooze has passed; the reset that follows it is next.
      assert.strictEqual(
        yield* store.getLimitRecoveryWakeAt(DateTime.makeUnsafe("2026-12-05T10:00:00.000Z")),
        DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-05T11:00:00.000Z")),
      );
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.limitRecovery.autoResume', json('false'))
        WHERE thread_id = 'auto-earliest'
      `;
      assert.strictEqual(
        yield* store.getLimitRecoveryWakeAt(now),
        DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-05T12:00:00.000Z")),
      );
      yield* sql`DELETE FROM orchestration_v2_projection_threads`;
      assert.isNull(yield* store.getLimitRecoveryWakeAt(now));
    }),
  );
});
