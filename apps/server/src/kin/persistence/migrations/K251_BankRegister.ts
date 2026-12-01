import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * The bank register is a mark, not a name: a renamed bank list stays the owner's, and another
 * list by the same name is an ordinary list. Each company's mark goes on the list the bank
 * resolved to by name until now (`findBankList` before this): live before archived, Kin's own
 * id, then id order.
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
  yield* sql`UPDATE kin_registers SET bank_register = 1
    WHERE register_id = (SELECT c.register_id FROM kin_registers c
        WHERE c.org_id = kin_registers.org_id AND c.built_in = 0
          AND (c.register_id = 'bank_transactions' OR lower(trim(c.name)) = 'bank transactions')
        ORDER BY c.archived_at IS NOT NULL, c.register_id = 'bank_transactions' DESC, c.register_id
        LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM kin_registers m
        WHERE m.org_id = kin_registers.org_id AND m.bank_register = 1)`;
});
