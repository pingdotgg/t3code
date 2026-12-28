import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE issue_autofix_rules (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, enabled INTEGER NOT NULL,
      next_poll INTEGER NOT NULL, snapshot TEXT NOT NULL CHECK(json_valid(snapshot))
    ) STRICT`;
  yield* sql`CREATE INDEX issue_autofix_poll ON issue_autofix_rules(enabled,next_poll)`;
  yield* sql`CREATE INDEX issue_autofix_project ON issue_autofix_rules(project_id)`;
  yield* sql`CREATE TABLE issue_autofix_runs (
      id TEXT PRIMARY KEY, rule_id TEXT, project_id TEXT NOT NULL, issue_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL,
      next_check INTEGER, snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
      rule TEXT NOT NULL CHECK(json_valid(rule))
    ) STRICT`;
  yield* sql`CREATE INDEX issue_autofix_work ON issue_autofix_runs(next_check) WHERE next_check IS NOT NULL`;
  yield* sql`CREATE INDEX issue_autofix_history ON issue_autofix_runs(rule_id,updated_at DESC)`;
  yield* sql`CREATE INDEX issue_autofix_issue ON issue_autofix_runs(project_id,issue_key,updated_at DESC)`;
  yield* sql`CREATE INDEX issue_autofix_title ON issue_autofix_runs(project_id,fingerprint,updated_at DESC)`;
});
