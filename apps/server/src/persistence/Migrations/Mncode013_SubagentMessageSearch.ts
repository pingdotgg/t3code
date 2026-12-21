import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import {
  createSubagentMessageCjkSearchTriggers,
  createSubagentMessageSearchTriggers,
  refillSubagentMessageCjkSearch,
  refillSubagentMessageSearch,
} from "../../orchestration-v2/messageSearchIndex.ts";

// SQLite without FTS5 or its trigram tokenizer keeps working: subagent search scans messages.
const createdUnlessUnsupported = <A, R>(create: Effect.Effect<A, SqlError.SqlError, R>) =>
  create.pipe(
    Effect.as(true),
    Effect.catchIf(
      (cause) =>
        Predicate.hasProperty(cause.reason.cause, "errcode") && cause.reason.cause.errcode === 1,
      (cause) =>
        Effect.logWarning(
          "Subagent message search index unavailable; subagent search will scan messages.",
          cause,
        ).pipe(Effect.as(false)),
    ),
  );

// Subagents hold a quarter or more of all messages, so in the active index they would use up the
// candidates a search reads for the threads themselves.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('orchestration_v2_projection_messages')
  `;
  if (columns.length === 0) return;

  const hasTrigram = yield* createdUnlessUnsupported(sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS orchestration_v2_subagent_message_search USING fts5(
      text,
      content = '',
      contentless_delete = 1,
      tokenize = 'trigram remove_diacritics 1'
    )
  `);
  if (hasTrigram) {
    yield* createSubagentMessageSearchTriggers(sql);
    yield* refillSubagentMessageSearch(sql);
  }

  if (!columns.some((column) => column.name === "cjk_bigrams")) return;
  const hasCjk = yield* createdUnlessUnsupported(sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS orchestration_v2_subagent_message_cjk_search USING fts5(
      text,
      content = '',
      contentless_delete = 1,
      tokenize = 'unicode61'
    )
  `);
  if (hasCjk) {
    yield* createSubagentMessageCjkSearchTriggers(sql);
    yield* refillSubagentMessageCjkSearch(sql);
  }
});
