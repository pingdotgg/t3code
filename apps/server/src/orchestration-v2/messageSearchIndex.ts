import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { chatIndexedMessageGuardSqlString } from "../fork/chatMode/ChatFilter.ts";

// SQLite's ltrim needs the characters matched by isAttachmentOnlyBootstrapPrompt's \s explicitly.
const BOOTSTRAP_PREFIX_WHITESPACE =
  "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

const nonPlaceholderMessageConditionSql = (row = "messages"): string => `
  CASE
    WHEN NOT json_valid(${row}.payload_json) THEN NULL
    WHEN substr(json_extract(${row}.payload_json, '$.text'), 1, 11) = 'Ultrathink:' COLLATE NOCASE
      THEN ltrim(substr(json_extract(${row}.payload_json, '$.text'), 12), '${BOOTSTRAP_PREFIX_WHITESPACE}')
    ELSE json_extract(${row}.payload_json, '$.text')
  END COLLATE BINARY <> '${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.replaceAll("'", "''")}'
`;

export const nonPlaceholderMessageCondition = (sql: SqlClient.SqlClient, row = "messages") =>
  sql.literal(nonPlaceholderMessageConditionSql(row));

const indexedMessageConditionSql = (row = "messages"): string => `
  ${row}.streaming = 0
  AND json_valid(${row}.payload_json)
  AND (
    ${row}.role = 'assistant'
    OR (
      ${row}.role = 'user'
      AND COALESCE(json_extract(${row}.payload_json, '$.createdBy'), 'user') = 'user'
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_threads AS subagent_threads
    WHERE subagent_threads.thread_id = ${row}.thread_id
      AND json_valid(subagent_threads.payload_json)
      AND json_extract(subagent_threads.payload_json, '$.lineage.relationshipToParent') = 'subagent'
  )
  AND ${nonPlaceholderMessageConditionSql(row)}
  AND ${chatIndexedMessageGuardSqlString(row)}
`;

/**
 * Exclude attachment placeholders, generated notices and subagent threads. ACP subagents
 * rewrite their finished answer while it streams.
 * Migration triggers, backfill, rebuild and scans share this predicate; `row` may be `new`.
 */
export const indexedMessageCondition = (sql: SqlClient.SqlClient, row = "messages") =>
  sql.literal(indexedMessageConditionSql(row));

// Curly apostrophes straight, as search folds a query, since iOS keyboards
// type "’" and others type "'".
const foldApostrophes = (text: string) => `replace(replace(${text}, '’', ''''), '‘', '''')`;

const readableText = (row: string) =>
  `COALESCE(${row}.search_text, json_extract(${row}.payload_json, '$.text'))`;

// A file mention stores `__init__.py` as `[\_\_init\_\_.py](...)`; the index
// holds the label as it reads, so search can find the name as typed. As CommonMark allows, a label
// may hold balanced brackets, an address balanced or escaped parentheses, or spaces inside <...>
// (as file citations and image embeds write it), and either address may carry a "title".
export const MARKDOWN_LINK =
  /(!?\[)((?:[^[\]\n]|\[[^[\]\n]*\])*)(\]\((?:<(?:\\.|[^<>\\\n])*>|(?:\\\S|[^()\s\\]|\([^()\s]*\))*)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\((?:\\.|[^()\\\n])*\)))?[ \t]*\))/g;

/**
 * What search_text holds for a message: its text as it reads, a quote's
 * percent-encoded link replaced by its words and comment. NULL when that is
 * the stored text, so most messages store nothing extra.
 */
export const readableSearchText = (text: string) => {
  const readable = assistantCitationsToPlainText(text).replace(
    MARKDOWN_LINK,
    (link, _open: string, label: string) => {
      const decoded = label.replace(
        /\\([\\*_~&])|&#9(1|3);/g,
        (_match, escaped?: string, code?: string) => escaped ?? (code === "1" ? "[" : "]"),
      );
      return decoded === label ? link : decoded;
    },
  );
  return readable === text ? null : readable;
};

/** A message's text as it reads, for thread search. */
export const messageSearchText = (sql: SqlClient.SqlClient) =>
  sql.literal(readableText("messages"));

/** What the index stores for a message, so a scan matches the folded query as the index does. */
export const foldedMessageSearchText = (sql: SqlClient.SqlClient, row = "messages") =>
  sql.literal(foldApostrophes(readableText(row)));

/**
 * A message's stored text with apostrophes folded, what the index held before
 * migration 81. Migration 69's backfill uses it. `payload` is the message's
 * JSON column.
 */
export const indexedMessageText = (sql: SqlClient.SqlClient, payload: string) =>
  sql.literal(foldApostrophes(`json_extract(${payload}, '$.text')`));

const hasSearchTextColumn = Effect.fn("MessageSearchIndex.hasSearchTextColumn")(function* (
  sql: SqlClient.SqlClient,
) {
  const column = yield* sql`
    SELECT 1 FROM pragma_table_info('orchestration_v2_projection_messages')
    WHERE name = 'search_text'
  `;
  return column.length > 0;
});

// What the index stores: a message's readable text with apostrophes folded.
// Migrations 69 and 74 create the triggers before migration 81 adds
// search_text, and `t3 doctor` can rebuild a database that has not migrated,
// so those fall back to the stored text.
const indexedText = Effect.fn("MessageSearchIndex.indexedText")(function* (
  sql: SqlClient.SqlClient,
) {
  return (yield* hasSearchTextColumn(sql))
    ? (row: string) => foldedMessageSearchText(sql, row)
    : (row: string) => indexedMessageText(sql, `${row}.payload_json`);
});

interface MessageSearchTriggerDefinition {
  readonly name: string;
  readonly sql: string;
}

const buildMessageSearchTriggersSql = (
  hasSearchText: boolean,
): ReadonlyArray<MessageSearchTriggerDefinition> => {
  const text = hasSearchText
    ? (row: string) => foldApostrophes(readableText(row))
    : (row: string) => foldApostrophes(`json_extract(${row}.payload_json, '$.text')`);
  const condition = indexedMessageConditionSql("new");
  return [
    {
      name: "orchestration_v2_message_search_insert",
      sql: `
        CREATE TRIGGER orchestration_v2_message_search_insert
        AFTER INSERT ON orchestration_v2_projection_messages
        WHEN ${condition}
        BEGIN
          INSERT INTO orchestration_v2_message_search (rowid, text)
          SELECT new.rowid, ${text("new")}
          WHERE json_extract(new.payload_json, '$.text') IS NOT NULL;
        END
      `,
    },
    {
      name: "orchestration_v2_message_search_update",
      sql: `
        CREATE TRIGGER orchestration_v2_message_search_update
        AFTER UPDATE ON orchestration_v2_projection_messages
        WHEN (old.streaming = 0 OR new.streaming = 0)
          AND (
            old.streaming IS NOT new.streaming
            OR old.role IS NOT new.role
            OR NOT (json_valid(old.payload_json) AND json_valid(new.payload_json))
            OR ${text("old")} IS NOT ${text("new")}
            OR json_extract(old.payload_json, '$.createdBy')
              IS NOT json_extract(new.payload_json, '$.createdBy')
            OR (json_type(old.payload_json, '$.attachments') = 'array' AND json_array_length(old.payload_json, '$.attachments') > 0)
              IS NOT (json_type(new.payload_json, '$.attachments') = 'array' AND json_array_length(new.payload_json, '$.attachments') > 0)
          )
        BEGIN
          DELETE FROM orchestration_v2_message_search WHERE rowid = old.rowid AND old.streaming = 0;
          INSERT INTO orchestration_v2_message_search (rowid, text)
          SELECT new.rowid, ${text("new")}
          WHERE ${condition}
            AND json_extract(new.payload_json, '$.text') IS NOT NULL;
        END
      `,
    },
    {
      name: "orchestration_v2_message_search_delete",
      sql: `
        CREATE TRIGGER orchestration_v2_message_search_delete
        AFTER DELETE ON orchestration_v2_projection_messages
        WHEN old.streaming = 0
        BEGIN
          DELETE FROM orchestration_v2_message_search WHERE rowid = old.rowid;
        END
      `,
    },
  ];
};

export const canonicalMessageSearchTriggers = Effect.fn("MessageSearchIndex.canonicalTriggers")(
  function* (sql: SqlClient.SqlClient) {
    return buildMessageSearchTriggersSql(yield* hasSearchTextColumn(sql));
  },
);

export const createMessageSearchTriggers = Effect.fn("MessageSearchIndex.createTriggers")(
  function* (sql: SqlClient.SqlClient) {
    // Streaming deltas rewrite the row many times a second; skip them until the
    // message settles. Upserts rewrite every column, so re-index only when what
    // the index stores changed; migration 81's backfill writes only search_text.
    // Deleting a rowid the index never held is a no-op.
    for (const trigger of yield* canonicalMessageSearchTriggers(sql)) {
      yield* sql`${sql.literal(trigger.sql)}`;
    }
  },
);

/** Replaces the search triggers with their current definition, where the index exists. */
export const recreateMessageSearchTriggers = Effect.fn("MessageSearchIndex.recreateTriggers")(
  function* (sql: SqlClient.SqlClient) {
    const index = yield* sql`
      SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_message_search'
    `;
    if (index.length === 0) return;
    yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
    yield* sql`DROP TRIGGER orchestration_v2_message_search_update`;
    yield* sql`DROP TRIGGER orchestration_v2_message_search_delete`;
    yield* createMessageSearchTriggers(sql);
  },
);

/**
 * Refills the search index from the messages table. The index is keyed by
 * message rowid, so anything that may renumber or copy rows (VACUUM, a dev
 * database copy) rebuilds it instead of trusting it. Databases from before
 * migration 69, or on an SQLite without FTS5 trigrams, have no index.
 */
export const rebuildMessageSearch = Effect.fn("MessageSearchIndex.rebuild")(function* (
  sql: SqlClient.SqlClient,
) {
  const index = yield* sql`
    SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_message_search'
  `;
  if (index.length === 0) return;
  const text = yield* indexedText(sql);
  // One transaction: an interrupt between clear and refill would leave an
  // empty index that nothing repairs, since search only checks the table exists.
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO orchestration_v2_message_search (orchestration_v2_message_search)
        VALUES ('delete-all')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT messages.rowid, ${text("messages")}
        FROM orchestration_v2_projection_messages AS messages
        WHERE ${indexedMessageCondition(sql)}
          AND json_extract(messages.payload_json, '$.text') IS NOT NULL
      `;
    }),
  );
});
