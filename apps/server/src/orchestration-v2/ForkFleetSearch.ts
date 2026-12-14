import type { ForkThreadSearchAuthor } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import {
  searchableThreadCondition,
  foldedMessageSearchText,
  indexedMessageCondition,
  recreateMessageSearchTriggers,
} from "./messageSearchIndex.ts";

// indexedMessageCondition carries this comment, so a live trigger shows which condition it runs.
const FLEET_SEARCH_MARKER = "fork: fleet-search";

/**
 * Databases indexed before fleet search left out messages agents sent in. Recreates the
 * triggers and adds the missing rows once; a database already on the new triggers skips it.
 */
export const upgradeFleetMessageSearch = Effect.fn("ForkFleetSearch.upgradeIndex")(function* (
  sql: SqlClient.SqlClient,
) {
  const triggers = yield* sql<{ readonly sql: string }>`
    SELECT sql FROM sqlite_master WHERE name = 'orchestration_v2_message_search_insert'
  `;
  const trigger = triggers[0];
  if (trigger === undefined) return;
  yield* ensureInboxSearch(sql);
  if (trigger.sql.includes(FLEET_SEARCH_MARKER)) return;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* recreateMessageSearchTriggers(sql);
      yield* sql`
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT messages.rowid, ${foldedMessageSearchText(sql)}
        FROM orchestration_v2_projection_messages AS messages
        WHERE ${indexedMessageCondition(sql)}
          AND json_extract(messages.payload_json, '$.text') IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_message_search AS indexed
            WHERE indexed.rowid = messages.rowid
          )
      `;
    }),
  );
});

/** Who wrote the message aliased `messages`. */
export const messageAuthor = (sql: SqlClient.SqlClient) =>
  sql.literal(`CASE
    WHEN messages.role = 'assistant' THEN 'agent'
    WHEN COALESCE(json_extract(messages.payload_json, '$.createdBy'), 'user') = 'user' THEN 'user'
    ELSE 'bot-sent'
  END`);

/**
 * The user's answers to agents' structured questions, newest first, as rows shaped like message
 * hits: each question on a line, its answer on the next. Every token must appear in the text.
 */
// ponytail: scans every answered picker (about a thousand); index them if that grows past tens of thousands.
export const pickerAnswerHitsQuery = (
  sql: SqlClient.SqlClient,
  input: {
    /** JSON array of `{ token, accentInsensitive }`, as message search narrows. */
    readonly substrings: string;
    readonly hitLimit: number;
    readonly projectIds: string | null;
    readonly excludedThreadIds: string;
  },
) => sql`
  WITH answers AS (
    SELECT
      requests.rowid AS "messageRowid",
      requests.runtime_request_id AS "messageId",
      requests.thread_id AS "threadId",
      threads.project_id AS "projectId",
      'picker' AS source,
      'user' AS author,
      (
        SELECT group_concat(
          answer.key || char(10) || CASE answer.type
            WHEN 'array' THEN (SELECT group_concat(choice.value, ', ') FROM json_each(answer.value) AS choice)
            ELSE answer.value
          END,
          char(10) || char(10)
        )
        FROM json_each(requests.payload_json, '$.answers') AS answer
      ) AS text,
      COALESCE(requests.resolved_at, requests.created_at) AS "messageCreatedAt"
    FROM orchestration_v2_projection_runtime_requests AS requests
    INNER JOIN orchestration_v2_projection_threads AS threads
      ON threads.thread_id = requests.thread_id
    INNER JOIN projection_projects AS projects
      ON projects.project_id = threads.project_id
    WHERE requests.kind = 'user_input' AND requests.runtime_request_id NOT GLOB 'fork:inbox:*'
      AND json_valid(requests.payload_json)
      AND json_type(requests.payload_json, '$.answers') = 'object'
      AND threads.deleted_at IS NULL
      AND projects.deleted_at IS NULL
      AND (${input.projectIds} IS NULL
        OR threads.project_id IN (SELECT value FROM json_each(${input.projectIds})))
      AND threads.thread_id NOT IN (SELECT value FROM json_each(${input.excludedThreadIds}))
      AND json_extract(threads.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
      AND json_extract(threads.payload_json, '$.lineage.sideChat') IS NOT 1
  )
  SELECT * FROM answers
  WHERE text IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM json_each(${input.substrings}) AS substring
      WHERE instr(lower(answers.text), json_extract(substring.value, '$.token')) = 0
        AND NOT answers.text GLOB json_extract(substring.value, '$.accentInsensitive')
    )
  ORDER BY "messageCreatedAt" DESC
  LIMIT ${input.hitLimit}
`;

// paletteSearch's word-match floor, which it does not export.
const MESSAGE_PREFIX = 0.8;

/**
 * Among word matches, and among weaker ones, the user's own words and picker answers come
 * before agent and bot-sent text: a bot looking for what the user decided wants those first.
 */
export const userAuthoredFirst = <
  T extends { readonly quality: number; readonly row: { readonly author: ForkThreadSearchAuthor } },
>(
  ranked: ReadonlyArray<T>,
) =>
  ranked.toSorted(
    (left, right) =>
      Number(right.quality >= MESSAGE_PREFIX) - Number(left.quality >= MESSAGE_PREFIX) ||
      Number(right.row.author === "user") - Number(left.row.author === "user"),
  );

/**
 * Two ranked lists of message hits as one, each keeping its own order: at each step the better
 * head goes first, a word match over a weaker one, then the user's words, then the newer.
 */
export const mergeRankedMatches = <
  T extends {
    readonly quality: number;
    readonly author: ForkThreadSearchAuthor;
    readonly messageCreatedAt: string | null;
  },
>(
  left: ReadonlyArray<T>,
  right: ReadonlyArray<T>,
) => {
  const before = (a: T, b: T) =>
    Number(b.quality >= MESSAGE_PREFIX) - Number(a.quality >= MESSAGE_PREFIX) ||
    Number(b.author === "user") - Number(a.author === "user") ||
    (b.messageCreatedAt ?? "").localeCompare(a.messageCreatedAt ?? "");
  const merged: T[] = [];
  let l = 0;
  let r = 0;
  while (l < left.length || r < right.length) {
    const takeRight = l === left.length || (r < right.length && before(right[r]!, left[l]!) < 0);
    merged.push(takeRight ? right[r++]! : left[l++]!);
  }
  return merged;
};

// The same allowlist drives the initial backfill, live edits and SQLite's
// non-trigram fallback. Never include the surrounding tool payload.
function inboxDocument(sql: SqlClient.SqlClient, row: "new" | "i") {
  const payload = sql.literal(row + ".payload_json");
  return sql`replace(replace(
      coalesce(json_extract(${payload},'$.questions[0].header'),'') || char(10) ||
      json_extract(${payload},'$.questions[0].question') || char(10) ||
      coalesce(json_extract(${payload},'$.questions[0].forkContext'),'') || char(10) ||
      coalesce((SELECT group_concat(json_extract(value,'$.label')||' '||json_extract(value,'$.description'),char(10)) FROM json_each(${payload},'$.questions[0].options')),'') || char(10) ||
      coalesce((SELECT group_concat(atom, ', ') FROM json_tree(${payload},'$.questionAnswer.answers') WHERE type='text'),'') || char(10) ||
      coalesce(json_extract(${payload},'$.title'),'') || char(10) ||
      coalesce((SELECT group_concat(atom, char(10)) FROM json_tree(${payload},'$.forkPriorQuestions') WHERE key IN ('question','forkContext','label','description') AND type='text'),''), '’', ''''), '‘', '''')`;
}

const ensureInboxSearch = Effect.fn("ForkFleetSearch.ensureInboxSearch")(function* (
  sql: SqlClient.SqlClient,
) {
  const existing = yield* sql`SELECT 1 FROM sqlite_master WHERE name='fork_inbox_search_insert'`;
  if (existing.length) return;
  // Store the stable item key, since VACUUM can reassign the projection's rowids.
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`CREATE VIRTUAL TABLE IF NOT EXISTS fork_inbox_search USING fts5(item_id, text, tokenize='trigram remove_diacritics 1')`;
      yield* sql`CREATE TRIGGER IF NOT EXISTS fork_inbox_search_insert AFTER INSERT ON orchestration_v2_projection_turn_items
  WHEN new.turn_item_id GLOB 'item:fork:inbox:*' AND new.type='user_input_request'
  BEGIN INSERT INTO fork_inbox_search(item_id,text) VALUES(new.turn_item_id,${inboxDocument(sql, "new")}); END`;
      const remove = sql`DELETE FROM fork_inbox_search WHERE item_id MATCH '"'||replace(old.turn_item_id,'"','""')||'"' AND item_id=old.turn_item_id`;
      yield* sql`CREATE TRIGGER IF NOT EXISTS fork_inbox_search_delete AFTER DELETE ON orchestration_v2_projection_turn_items
  WHEN old.turn_item_id GLOB 'item:fork:inbox:*'
  BEGIN ${remove}; END`;
      yield* sql`CREATE TRIGGER IF NOT EXISTS fork_inbox_search_update AFTER UPDATE OF payload_json ON orchestration_v2_projection_turn_items
  WHEN new.turn_item_id GLOB 'item:fork:inbox:*'
  BEGIN ${remove};
  INSERT INTO fork_inbox_search(item_id,text) SELECT new.turn_item_id,${inboxDocument(sql, "new")} WHERE new.type='user_input_request'; END`;
      yield* sql`INSERT INTO fork_inbox_search(item_id,text)
  SELECT i.turn_item_id,${inboxDocument(sql, "i")} FROM orchestration_v2_projection_turn_items i
  WHERE i.turn_item_id GLOB 'item:fork:inbox:*' AND i.type='user_input_request'`;
    }),
  );
});

export const inboxHitsQuery = (
  sql: SqlClient.SqlClient,
  input: Parameters<typeof pickerAnswerHitsQuery>[1] & {
    readonly fleet?: boolean;
    readonly match: string | null;
  },
) => sql`
  WITH documents AS (
    SELECT i.thread_id AS "threadId", i.turn_item_id AS "messageId", i.updated_at AS "messageCreatedAt",
      threads.project_id AS "projectId", 'assistant' AS source, 'agent' AS author,
      ${input.match === null ? inboxDocument(sql, "i") : sql`hits.text`} AS text
    FROM orchestration_v2_projection_turn_items i
    ${input.match === null ? sql`` : sql`JOIN fork_inbox_search hits ON hits.item_id=i.turn_item_id AND hits.text MATCH ${input.match}`}
    JOIN orchestration_v2_projection_threads threads ON threads.thread_id=i.thread_id
    JOIN projection_projects projects ON projects.project_id=threads.project_id
    WHERE i.turn_item_id GLOB 'item:fork:inbox:*' AND i.type='user_input_request'
      AND ${searchableThreadCondition(sql, "threads", input.fleet)}
      AND projects.deleted_at IS NULL
      AND (${input.projectIds} IS NULL OR threads.project_id IN (SELECT value FROM json_each(${input.projectIds})))
      AND i.thread_id NOT IN (SELECT value FROM json_each(${input.excludedThreadIds}))
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.run_id=i.run_id AND r.status='rolled_back')
  )
  SELECT * FROM documents WHERE text IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM json_each(${input.substrings}) AS substring
    WHERE instr(lower(documents.text), json_extract(substring.value,'$.token'))=0
    AND NOT documents.text GLOB json_extract(substring.value,'$.accentInsensitive'))
  ORDER BY "messageCreatedAt" DESC LIMIT ${input.hitLimit}
`;
