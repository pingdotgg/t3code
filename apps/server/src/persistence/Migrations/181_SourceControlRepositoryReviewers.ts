import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS source_control_repository_reviewers (
      provider TEXT NOT NULL,
      host TEXT NOT NULL,
      repository TEXT NOT NULL,
      auto_reviewers_json TEXT NOT NULL DEFAULT '[]',
      source_kind TEXT,
      synced_at TEXT,
      last_error TEXT,
      manual_reviewers_json TEXT,
      ignored_checks_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (provider, host, repository)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS pull_request_reviewer_auto_assignments (
      provider TEXT NOT NULL,
      host TEXT NOT NULL,
      repository TEXT NOT NULL,
      number INTEGER NOT NULL,
      head_sha TEXT NOT NULL,
      assigned_reviewers_json TEXT NOT NULL DEFAULT '[]',
      assigned_at TEXT NOT NULL,
      PRIMARY KEY (provider, host, repository, number)
    ) WITHOUT ROWID
  `;
});
