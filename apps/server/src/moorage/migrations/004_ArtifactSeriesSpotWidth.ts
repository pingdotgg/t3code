import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // What makes a later file of the thread its next version: the full path where it is known.
  yield* sql`ALTER TABLE artifacts ADD COLUMN series TEXT`;
  // Kept before: the name was the series. A picture shown in a reply named only its base name, and
  // a file found after a crash got a made-up one, so neither joins anything.
  yield* sql`
    UPDATE artifacts SET series = file_name
    WHERE made_by = 'agent' AND thread_id IS NOT NULL AND kind <> 'website'
      AND file_name IS NOT NULL
      AND NOT (kind = 'page' AND file_name = 'Page.html')
      AND NOT (kind = 'video' AND file_name LIKE 'recording.%')
      AND number NOT IN (SELECT number FROM artifact_sources WHERE source_key LIKE 'shown:%')
  `;
  yield* sql`
    CREATE INDEX artifacts_series ON artifacts (thread_id, kind, series) WHERE series IS NOT NULL
  `;

  // A page reflows at another width, so a pin on it says the width it was placed at.
  yield* sql`ALTER TABLE artifact_comments ADD COLUMN spot_width INTEGER`;
});
