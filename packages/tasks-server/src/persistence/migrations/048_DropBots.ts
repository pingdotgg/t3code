import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// In-app bots are gone. Each one stays as a worker with its instructions, tag and schedules,
// limited to the project it worked in, and its chat is an ordinary thread.
export const DropBotsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE task_agents
    SET project_id = (SELECT project_id FROM bots WHERE agent_id = task_agents.id)
    WHERE id IN (SELECT agent_id FROM bots)`;
  yield* sql`DROP TABLE bot_look_around_findings`;
  yield* sql`DROP TABLE bot_look_around`;
  yield* sql`DROP TABLE bot_mentions`;
  yield* sql`DROP TABLE bot_memories`;
  yield* sql`DROP TABLE bots`;
});
