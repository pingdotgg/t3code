import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE plugin_documents (
      plugin_id TEXT NOT NULL,
      collection_id TEXT NOT NULL,
      scope_kind TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      owner TEXT NOT NULL,
      document_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      author_id TEXT NOT NULL,
      author_label TEXT,
      values_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (plugin_id, collection_id, scope_kind, scope_id, owner, document_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE plugin_inbox_status (
      plugin_id TEXT NOT NULL,
      collection_id TEXT NOT NULL,
      owner TEXT NOT NULL,
      project_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      status TEXT NOT NULL,
      PRIMARY KEY (plugin_id, collection_id, owner, project_id, thread_id)
    ) WITHOUT ROWID
  `;
});
