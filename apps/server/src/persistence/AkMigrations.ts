import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import PairingLinkRemainingUses from "./AkMigrations/189_PairingLinkRemainingUses.ts";
import TailscalePairingWindow from "./AkMigrations/190_TailscalePairingWindow.ts";
import ScheduledTaskWatchGate from "./AkMigrations/191_ScheduledTaskWatchGate.ts";
import Swarms from "./AkMigrations/192_Swarms.ts";
import IssueAutoFix from "./AkMigrations/193_IssueAutoFix.ts";

type MigrationRow = { readonly id: number; readonly name: string };

// Keep the original AK ids and timestamps. Only upstream owns effect_sql_migrations.
const legacyExtensions = [
  [189, "PairingLinkRemainingUses", PairingLinkRemainingUses],
  [190, "TailscalePairingWindow", TailscalePairingWindow],
  [191, "ScheduledTaskWatchGate", ScheduledTaskWatchGate],
  [192, "Swarms", Swarms],
  [193, "IssueAutoFix", IssueAutoFix],
] as const;

// Append new AK migrations here. The legacy prefix above is frozen.
const entries = [...legacyExtensions] as const;

const legacyTail = [
  ...legacyExtensions,
  [194, "SharedSessionSubagentIndexes"],
  [195, "LaunchNotices"],
] as const;

function matchesPrefix(
  rows: ReadonlyArray<MigrationRow>,
  expected: ReadonlyArray<readonly [number, string, ...unknown[]]>,
) {
  return rows.every(({ id, name }, index) => {
    const entry = expected[index];
    return entry?.[0] === id && entry[1] === name;
  });
}

// A restart can find any committed prefix. Leave every other history to upstream's strict checks.
export function reconciledAkHistory(recorded: ReadonlyArray<MigrationRow>) {
  const start = recorded.findIndex(({ id }) => id >= 189);
  if (
    start < 0 ||
    recorded[start - 1]?.id !== 188 ||
    !matchesPrefix(recorded.slice(start), legacyTail)
  ) {
    return recorded;
  }
  return [
    ...recorded.slice(0, start),
    ...recorded
      .slice(start + legacyExtensions.length)
      .map(({ id, name }) => ({ id: id - legacyExtensions.length, name })),
  ];
}

export function checkAkHistory(rows: ReadonlyArray<MigrationRow>) {
  if (!matchesPrefix(rows, entries)) {
    return new Migrator.MigrationError({
      kind: "BadState",
      message:
        "This build does not support the recorded AK Code migrations. Start the build that wrote this database.",
    });
  }
  return { pending: rows.length < entries.length };
}

// Called under the writer transaction after rechecking the full history. Retain the original
// ledger intact so even the old ids of the two shared migrations remain available for recovery.
export const splitLegacyAkMigrations = Effect.fn("splitLegacyAkMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Confirm the schema we are about to credit without reading any application data.
  const [head] = yield* sql<{
    id: number;
  }>`SELECT MAX(migration_id) AS id FROM effect_sql_migrations`;
  const latest = head?.id ?? 0;
  yield* sql`SELECT remaining_uses FROM auth_pairing_links LIMIT 0`;
  if (latest >= 190)
    yield* sql`SELECT device_limit, peer_ids FROM auth_tailscale_pairing_window LIMIT 0`;
  if (latest >= 191)
    yield* sql`SELECT watch_gate_json, watch_gate_state_json FROM scheduled_tasks LIMIT 0`;
  if (latest >= 192) yield* sql`SELECT thread_id, snapshot FROM swarms LIMIT 0`;
  if (latest >= 193) {
    yield* sql`SELECT next_poll, snapshot FROM issue_autofix_rules LIMIT 0`;
    yield* sql`SELECT next_check, snapshot, rule FROM issue_autofix_runs LIMIT 0`;
  }
  if (latest >= 194) {
    yield* sql`SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
      INDEXED BY orchestration_v2_projection_provider_threads_session_idx LIMIT 0`;
    yield* sql`SELECT thread_id FROM orchestration_v2_projection_subagents
      INDEXED BY orchestration_v2_projection_subagents_provider_thread_idx LIMIT 0`;
  }
  if (latest >= 195)
    yield* sql`SELECT notice_key, caller_thread_id, run_id FROM launch_notices LIMIT 0`;

  yield* sql`ALTER TABLE effect_sql_migrations RENAME TO ak_code_legacy_migrations`;
  for (const table of ["effect_sql_migrations", "ak_code_migrations"]) {
    yield* sql`CREATE TABLE ${sql(table)} (
      migration_id INTEGER PRIMARY KEY NOT NULL,
      created_at DATETIME NOT NULL DEFAULT current_timestamp,
      name VARCHAR(255) NOT NULL
    )`;
  }
  yield* sql`
    INSERT INTO ak_code_migrations (migration_id, created_at, name)
    SELECT migration_id, created_at, name FROM ak_code_legacy_migrations
    WHERE migration_id BETWEEN 189 AND 193
  `;
  yield* sql`
    INSERT INTO effect_sql_migrations (migration_id, created_at, name)
    SELECT CASE WHEN migration_id >= 194 THEN migration_id - 5 ELSE migration_id END, created_at, name
    FROM ak_code_legacy_migrations WHERE migration_id NOT BETWEEN 189 AND 193
  `;
});

export const runAkMigrations = Migrator.make({})({
  table: "ak_code_migrations",
  loader: Effect.succeed(
    entries.map(([id, name, migration]) => [id, name, Effect.succeed(migration)] as const),
  ),
});
