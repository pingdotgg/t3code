import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";

import { createCommandSearch } from "../../orchestration-v2/commandSearchIndex.ts";

// Commands from before the triggers are left to the background fill: on a large database, reading
// them outlasts the launcher's update window.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('orchestration_v2_projection_turn_items')
  `;
  if (columns.length === 0) return;
  yield* createCommandSearch(sql).pipe(
    // SQLite without FTS5 keeps working: search then leaves commands out.
    Effect.catchIf(
      (cause) =>
        Predicate.hasProperty(cause.reason.cause, "errcode") && cause.reason.cause.errcode === 1,
      (cause) =>
        Effect.logWarning("Command search index unavailable; search will skip commands.", cause),
    ),
  );
});
