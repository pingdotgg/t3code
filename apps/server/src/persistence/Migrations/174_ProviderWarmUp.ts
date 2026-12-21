import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { WARM_UP_DEFAULT_PROMPT } from "@t3tools/contracts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS provider_warm_up_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      prompt TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    INSERT OR IGNORE INTO provider_warm_up_config (id, prompt, updated_at)
    VALUES (1, ${WARM_UP_DEFAULT_PROMPT}, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS provider_warm_up_entries (
      entry_id TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL,
      model TEXT NOT NULL,
      selected INTEGER NOT NULL DEFAULT 1,
      warm_on_start INTEGER NOT NULL DEFAULT 0,
      warm_every_5h INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      last_run_at TEXT,
      last_success_at TEXT,
      last_status TEXT NOT NULL DEFAULT 'idle',
      last_error TEXT,
      next_run_at TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS provider_warm_up_entries_order_idx
    ON provider_warm_up_entries(sort_order, created_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS provider_warm_up_entries_due_idx
    ON provider_warm_up_entries(warm_every_5h, next_run_at)
  `;
});
