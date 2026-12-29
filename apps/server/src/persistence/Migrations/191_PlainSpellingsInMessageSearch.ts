import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  addPlainCopiesToMessageSearch,
  recreateMessageSearchTriggers,
} from "../../orchestration-v2/messageSearchIndex.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* recreateMessageSearchTriggers(sql);
  yield* addPlainCopiesToMessageSearch(sql);
});
