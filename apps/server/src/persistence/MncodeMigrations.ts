import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import Mncode001AgentControlPlane from "./Migrations/Mncode001_AgentControlPlane.ts";
import Mncode002Bots from "./Migrations/Mncode002_Bots.ts";
import Mncode003PerfIndexes from "./Migrations/Mncode003_PerfIndexes.ts";
import Mncode004BotPerfIndexes from "./Migrations/Mncode004_BotPerfIndexes.ts";
import Mncode005StretchRunUsage from "./Migrations/Mncode005_StretchRunUsage.ts";
import Mncode006StretchRunUsageRunKey from "./Migrations/Mncode006_StretchRunUsageRunKey.ts";
import Mncode007InferenceRequests from "./Migrations/Mncode007_InferenceRequests.ts";
import Mncode008Training from "./Migrations/Mncode008_Training.ts";
import Mncode009StretchDelegateLeases from "./Migrations/Mncode009_StretchDelegateLeases.ts";
import Mncode010HotQueryIndexes from "./Migrations/Mncode010_HotQueryIndexes.ts";
import Mncode011ThreadContinuity from "./Migrations/Mncode011_ThreadContinuity.ts";
import Mncode012ArchivedMessageSearch from "./Migrations/Mncode012_ArchivedMessageSearch.ts";
import Mncode013SubagentMessageSearch from "./Migrations/Mncode013_SubagentMessageSearch.ts";
import Mncode014SearchTextLinkIndex from "./Migrations/Mncode014_SearchTextLinkIndex.ts";
import Mncode015WebhookSigning from "./Migrations/Mncode015_WebhookSigning.ts";
import Mncode016CommandSearch from "./Migrations/Mncode016_CommandSearch.ts";

// One id sequence and one table schema for every fork branch.
const mncodeMigrationEntries = [
  [1, "AgentControlPlane", Mncode001AgentControlPlane],
  [2, "Bots", Mncode002Bots],
  [3, "PerfIndexes", Mncode003PerfIndexes],
  [4, "BotPerfIndexes", Mncode004BotPerfIndexes],
  [5, "StretchRunUsage", Mncode005StretchRunUsage],
  [6, "StretchRunUsageRunKey", Mncode006StretchRunUsageRunKey],
  [7, "InferenceRequests", Mncode007InferenceRequests],
  [8, "Training", Mncode008Training],
  [9, "StretchDelegateLeases", Mncode009StretchDelegateLeases],
  [10, "HotQueryIndexes", Mncode010HotQueryIndexes],
  [11, "ThreadContinuity", Mncode011ThreadContinuity],
  [12, "ArchivedMessageSearch", Mncode012ArchivedMessageSearch],
  [13, "SubagentMessageSearch", Mncode013SubagentMessageSearch],
  [14, "SearchTextLinkIndex", Mncode014SearchTextLinkIndex],
  [15, "WebhookSigning", Mncode015WebhookSigning],
  [16, "CommandSearch", Mncode016CommandSearch],
] as const;

export const mncodeMigrationManifest = mncodeMigrationEntries.map(
  ([id, name]) => [id, name] as const,
);

export const hasPendingMncodeMigrations = Effect.fn("hasPendingMncodeMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mncode_migrations'
  `;
  if (tables.length === 0) return true;
  const rows = yield* sql<{ readonly migration_id: number }>`
    SELECT migration_id FROM mncode_migrations
  `;
  const applied = new Set(rows.map((row) => row.migration_id));
  return mncodeMigrationEntries.some(([id]) => !applied.has(id));
});

/**
 * Applies fork-only SQLite migrations recorded in `mncode_migrations`.
 * Never touches `effect_sql_migrations`, so upstream ids never collide
 * or get skipped by Effect Migrator's MAX(id) rule.
 */
export const runMncodeMigrations = Effect.fn("runMncodeMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS mncode_migrations (
      migration_id INTEGER PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `;

  const recordedRows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM mncode_migrations
  `;

  const knownNames = new Map<number, string>(
    mncodeMigrationEntries.map(([id, name]) => [id, name]),
  );
  for (const row of recordedRows) {
    const expected = knownNames.get(row.migration_id);
    if (expected !== undefined && expected !== row.name) {
      return yield* Effect.die(
        new Error(
          `mncode_migrations id ${row.migration_id} is recorded as "${row.name}" but this build expects "${expected}"; two fork branches claimed the same id.`,
        ),
      );
    }
  }
  const appliedIds = new Set(recordedRows.map((row) => row.migration_id));
  const executed: Array<readonly [id: number, name: string]> = [];

  for (const [id, name, migration] of mncodeMigrationEntries) {
    if (appliedIds.has(id)) continue;
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* migration;
        yield* sql`
          INSERT INTO mncode_migrations (migration_id, name, applied_at)
          VALUES (${id}, ${name}, ${nowIso})
        `;
      }),
    );
    executed.push([id, name]);
  }

  return executed;
});
