import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Only artifacts that were made again have rows; `first` names the series, `version` orders it.
  yield* sql`
    CREATE TABLE artifact_versions (
      number INTEGER PRIMARY KEY REFERENCES artifacts (number) ON DELETE CASCADE,
      first INTEGER NOT NULL,
      version INTEGER NOT NULL
    )
  `;
  yield* sql`CREATE INDEX artifact_versions_first ON artifact_versions (first, version)`;

  yield* sql`
    CREATE TABLE artifact_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      number INTEGER NOT NULL REFERENCES artifacts (number) ON DELETE CASCADE,
      text TEXT NOT NULL,
      spot_x REAL,
      spot_y REAL,
      made_by TEXT NOT NULL CHECK (made_by IN ('person', 'agent')),
      provider_instance_id TEXT,
      thread_id TEXT,
      made_at INTEGER NOT NULL,
      resolved_at INTEGER
    )
  `;
  yield* sql`CREATE INDEX artifact_comments_number ON artifact_comments (number)`;

  // The link's secret part is signed from `share_id` when asked for, never stored.
  yield* sql`
    CREATE TABLE artifact_shares (
      share_id TEXT PRIMARY KEY,
      number INTEGER NOT NULL REFERENCES artifacts (number) ON DELETE CASCADE,
      made_at INTEGER NOT NULL,
      until INTEGER NOT NULL,
      stopped_at INTEGER
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX artifact_shares_number ON artifact_shares (number)`;
});
