import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";

export default Effect.gen(function* () {
  // A bare database has no environment identity. Thread IDs alone can match on two machines.
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  if (Option.isNone(config) || Option.isNone(fs)) return;
  const path = config.value.environmentIdPath;
  if (!(yield* fs.value.exists(path))) return;
  const environmentId = (yield* fs.value.readFileString(path)).trim();
  if (!environmentId) return;

  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_remove(payload_json, '$.delegatedFrom')
    WHERE json_valid(payload_json)
      AND json_extract(payload_json, '$.delegatedFrom.environmentId') = ${environmentId}
  `;
});
