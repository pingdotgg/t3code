import type { ClientSurface } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

type Surface = Exclude<ClientSurface, "cli"> | "unknown";

export const seen = Effect.fn("KinClientBuilds.seen")(function* (input: {
  readonly sessionId: string;
  readonly surface: Surface;
  readonly build: string;
  readonly at: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO kin_client_builds (session_id, surface, build, first_seen_at, last_seen_at)
    VALUES (${input.sessionId}, ${input.surface}, ${input.build}, ${input.at}, ${input.at})
    ON CONFLICT (session_id) DO UPDATE SET
      surface = excluded.surface, build = excluded.build, last_seen_at = excluded.last_seen_at`;
});
