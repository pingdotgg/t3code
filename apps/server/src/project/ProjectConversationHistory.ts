import {
  OrchestrationDispatchCommandError,
  ProjectConversationHistory,
  type ProjectConversationKey,
  type ProjectConversationSave,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const json = Schema.fromJsonString(ProjectConversationHistory);
const failure = () =>
  new OrchestrationDispatchCommandError({ message: "Project conversation unavailable." });

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const load = Effect.fn("ProjectConversationHistory.load")(function* ({
    projectId,
  }: typeof ProjectConversationKey.Type) {
    const [row] = yield* sql<{ history_json: string | null }>`
     SELECT h.history_json FROM projection_projects AS p
     LEFT JOIN project_conversation_history AS h ON p.project_id=h.project_id
     WHERE p.project_id=${projectId} AND p.deleted_at IS NULL
   `.pipe(Effect.mapError(failure));
    if (!row) return yield* failure();
    if (row.history_json === null) return { roomId: null, posts: [] };
    return yield* Schema.decodeEffect(json)(row.history_json).pipe(Effect.mapError(failure));
  });
  const save = Effect.fn("ProjectConversationHistory.save")(function* ({
    projectId,
    roomId,
    posts,
  }: typeof ProjectConversationSave.Type) {
    const payload = yield* Schema.encodeEffect(json)({ roomId, posts }).pipe(
      Effect.mapError(failure),
    );
    const rows = yield* sql`
     INSERT INTO project_conversation_history (project_id,history_json)
     SELECT project_id,${payload} FROM projection_projects
       WHERE project_id=${projectId} AND deleted_at IS NULL
     ON CONFLICT(project_id) DO UPDATE SET history_json=excluded.history_json
     RETURNING project_id
   `.pipe(Effect.mapError(failure));
    if (!rows.length) return yield* failure();
  });
  const clear = Effect.fn("ProjectConversationHistory.clear")(function* ({
    projectId,
  }: typeof ProjectConversationKey.Type) {
    yield* sql`DELETE FROM project_conversation_history WHERE project_id=${projectId}`.pipe(
      Effect.mapError(failure),
    );
  });
  return { load, save, clear };
});
