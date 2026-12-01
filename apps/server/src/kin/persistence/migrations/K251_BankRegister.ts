import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * One bank mark per company, on a list Kin could adopt (`bankCandidate` in `bankList.ts`): by
 * Kin's id or the bank's name as the bank resolved until now (live, Kin's id, id order), else the
 * list with most statement or alert rows, then the newest. Never a team list; else no mark.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [column] = yield* sql`SELECT 1 FROM pragma_table_info('kin_registers')
    WHERE name = 'bank_register'`;
  if (column === undefined)
    yield* sql`ALTER TABLE kin_registers ADD COLUMN bank_register INTEGER NOT NULL DEFAULT 0
      CHECK (bank_register IN (0, 1))`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS kin_registers_bank_register
    ON kin_registers (org_id) WHERE bank_register = 1`;
  yield* sql`WITH evidence AS (
      SELECT org_id, register_id, COUNT(*) AS rows, MAX(created_at) AS newest FROM kin_records
      WHERE substr(origin_key, 1, 5) = 'bank:' OR substr(origin_key, 1, 6) = 'alert:'
      GROUP BY org_id, register_id
    ), candidates AS (
      SELECT c.org_id, c.register_id, c.archived_at IS NOT NULL AS archived,
        CASE WHEN c.register_id = 'bank_transactions' OR lower(trim(c.name)) = 'bank transactions'
          THEN 0 ELSE 1 END AS tier, e.rows, e.newest
      FROM kin_registers c LEFT JOIN evidence e
        ON e.org_id = c.org_id AND e.register_id = c.register_id
      WHERE c.built_in = 0 AND json_type(c.definition_json, '$.team') IS NOT 'true'
        AND (c.register_id = 'bank_transactions' OR lower(trim(c.name)) = 'bank transactions'
          OR e.rows > 0)
        AND NOT EXISTS (SELECT 1 FROM kin_registers m
          WHERE m.org_id = c.org_id AND m.bank_register = 1)
    ), ranked AS (
      SELECT org_id, register_id, ROW_NUMBER() OVER (PARTITION BY org_id ORDER BY tier,
          CASE WHEN tier = 0 THEN archived END,
          CASE WHEN tier = 0 THEN register_id = 'bank_transactions' END DESC,
          CASE WHEN tier = 1 THEN rows END DESC, CASE WHEN tier = 1 THEN newest END DESC,
          register_id) AS place
      FROM candidates
    )
    UPDATE kin_registers SET bank_register = 1
    WHERE (org_id, register_id) IN (SELECT org_id, register_id FROM ranked WHERE place = 1)`;
});
