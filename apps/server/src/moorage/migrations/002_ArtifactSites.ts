import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The files of a website, by their path in it. The bytes are kept like every other file.
  yield* sql`
    CREATE TABLE artifact_site_files (
      number INTEGER NOT NULL REFERENCES artifacts (number) ON DELETE CASCADE,
      path TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      PRIMARY KEY (number, path)
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX artifact_site_files_sha256 ON artifact_site_files (sha256)`;
});
