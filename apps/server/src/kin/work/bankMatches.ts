import type { KinOrgId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { countedEntry } from "./recordRows.ts";

/**
 * What explained each of these bank rows: the entries it links, or the one a statement confirmed
 * it as. Counted entries only, by key within each row. Reads only: never matches anything.
 */
export const bankMatches = Effect.fn("KinBankMatches.read")(function* (
  orgId: KinOrgId,
  bankRecordIds: ReadonlyArray<string>,
) {
  if (bankRecordIds.length === 0) return [];
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ bank: string; key: string; title: string }>`SELECT x.bank, r.key, r.title
    FROM (
      SELECT l.record_id AS bank, l.target FROM kin_record_links l
      WHERE l.org_id = ${orgId} AND l.kind = 'record' AND l.relation = 'relates'
        AND l.record_id IN ${sql.in(bankRecordIds)}
      UNION SELECT e.bank_record_id, e.target_record_id FROM kin_bank_statement_entries e
      WHERE e.org_id = ${orgId} AND e.target_record_id IS NOT NULL
        AND e.bank_record_id IN ${sql.in(bankRecordIds)}) x
    JOIN kin_records r ON r.org_id = ${orgId} AND r.record_id = x.target AND ${countedEntry(sql)}
    ORDER BY x.bank, r.key`;
});
