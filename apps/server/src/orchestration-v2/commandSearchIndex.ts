import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

// Bounds how long one step holds the reader, then the writer.
const FILL_BATCH_SIZE = 100;

const finishedCommand = (row: string) => `
  ${row}.type = 'command_execution'
  AND ${row}.status IN ('completed', 'failed', 'cancelled', 'interrupted')
`;

// With this input the item is mncode preparing the worktree, not a command an agent ran.
const commandText = (row: string) => `
  CASE WHEN json_valid(${row}.payload_json)
    THEN nullif(json_extract(${row}.payload_json, '$.input'), 'Preparing workspace')
  END
`;

// "ThreadSearch" is one word to the tokenizer. With a space before each capital, "search" finds it.
const camelCaseWords = (text: string) =>
  `CASE WHEN ${text} GLOB '*[a-z0-9][A-Z]*' THEN ${Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ").reduce(
    (inner, letter) => `replace(${inner}, '${letter}', ' ${letter}')`,
    text,
  )} END`;

const removeCommand = (rowid: string) => [
  `DELETE FROM orchestration_v2_command_search
   WHERE rowid IN (
     SELECT item_rowid FROM orchestration_v2_command_search_items WHERE item_rowid = ${rowid}
   )`,
  `DELETE FROM orchestration_v2_command_search_items WHERE item_rowid = ${rowid}`,
];

/** Adds the commands `source` selects as item_rowid, thread_rowid and text. */
const indexCommands = (source: string) => [
  `INSERT OR REPLACE INTO orchestration_v2_command_search (rowid, text, words)
   SELECT item_rowid, text, ${camelCaseWords("text")} FROM (${source}) WHERE text IS NOT NULL`,
  `INSERT OR REPLACE INTO orchestration_v2_command_search_items (item_rowid, thread_rowid)
   SELECT item_rowid, thread_rowid FROM (${source}) WHERE text IS NOT NULL`,
];

/**
 * The commands agents ran, one index for active, archived and subagent threads. The items table
 * names each hit's thread, so a search sees every thread a common word is in without reading the
 * turn items, whose rows also hold the commands' output.
 */
export const createCommandSearch = Effect.fn("CommandSearchIndex.create")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS orchestration_v2_command_search USING fts5(
      text,
      words,
      content = '',
      contentless_delete = 1,
      tokenize = 'unicode61 remove_diacritics 1'
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_command_search_items (
      item_rowid INTEGER PRIMARY KEY,
      thread_rowid INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_command_search_fill (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      -- The fill goes from the newest thread down. This is the last one it finished.
      through_thread_rowid INTEGER NOT NULL
    )
  `;
  // Removes first, because inside a trigger an upsert's conflict rule replaces OR REPLACE: a
  // command already indexed would fail the write that finished it again.
  const setCommand = sql.literal(
    `BEGIN ${[
      ...removeCommand("new.rowid"),
      ...indexCommands(
        `SELECT new.rowid AS item_rowid, threads.rowid AS thread_rowid, ${commandText("new")} AS text
         FROM orchestration_v2_projection_threads AS threads
         WHERE threads.thread_id = new.thread_id AND ${finishedCommand("new")}`,
      ),
    ].join("; ")}; END`,
  );
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS orchestration_v2_command_search_insert
    AFTER INSERT ON orchestration_v2_projection_turn_items
    WHEN ${sql.literal(finishedCommand("new"))}
    ${setCommand}
  `;
  // Output streams into a running command's row, so it is indexed once, when it finishes.
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS orchestration_v2_command_search_update
    AFTER UPDATE ON orchestration_v2_projection_turn_items
    WHEN ${sql.literal(`
      ((${finishedCommand("new")}) OR (${finishedCommand("old")}))
      AND (
        old.status IS NOT new.status
        OR old.type IS NOT new.type
        OR ${commandText("old")} IS NOT ${commandText("new")}
      )
    `)}
    ${setCommand}
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS orchestration_v2_command_search_delete
    AFTER DELETE ON orchestration_v2_projection_turn_items
    WHEN old.type = 'command_execution'
    ${sql.literal(`BEGIN ${removeCommand("old.rowid").join("; ")}; END`)}
  `;
});

/** Databases from before the migration, or on an SQLite without FTS5, lack the index. */
export const hasCommandSearch = (sql: SqlClient.SqlClient) =>
  sql`
    SELECT 1 FROM sqlite_master
    WHERE name IN ('orchestration_v2_command_search', 'orchestration_v2_command_search_items')
  `.pipe(Effect.map((rows) => rows.length === 2));

/**
 * Empties the index, which is keyed by rowids that VACUUM may renumber. The server fills it again
 * in the background: reading every command takes minutes, too long for a repair to wait on.
 */
export const resetCommandSearch = Effect.fn("CommandSearchIndex.reset")(function* (
  sql: SqlClient.SqlClient,
) {
  if (!(yield* hasCommandSearch(sql))) return;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO orchestration_v2_command_search (orchestration_v2_command_search)
        VALUES ('delete-all')
      `;
      yield* sql`DELETE FROM orchestration_v2_command_search_items`;
      yield* sql`DELETE FROM orchestration_v2_command_search_fill`;
    }),
  );
});

const CommandRow = Schema.Struct({
  rowid: Schema.Number,
  id: Schema.String,
  ordinal: Schema.Number,
  text: Schema.NullOr(Schema.String),
});
type CommandRow = typeof CommandRow.Type;
const encodeCommandRows = Schema.encodeSync(Schema.fromJsonString(Schema.Array(CommandRow)));

/**
 * Indexes the commands from before the triggers, newest thread first, and picks up where an
 * earlier run stopped. `rest` runs between batches, outside any transaction.
 */
export const fillCommandSearch = Effect.fn("CommandSearchIndex.fill")(function* (
  sql: SqlClient.SqlClient,
  rest: Effect.Effect<void>,
) {
  if (!(yield* hasCommandSearch(sql))) return 0;
  let indexed = 0;
  while (true) {
    const [thread] = yield* sql<{ readonly rowid: number; readonly id: string }>`
      SELECT rowid, thread_id AS id FROM orchestration_v2_projection_threads
      WHERE rowid < coalesce(
        (SELECT through_thread_rowid FROM orchestration_v2_command_search_fill),
        9223372036854775807
      )
      ORDER BY rowid DESC
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly);
    if (thread === undefined) return indexed;
    let after: CommandRow | undefined;
    do {
      const rows: ReadonlyArray<CommandRow> = yield* sql<CommandRow>`
        SELECT items.rowid, items.turn_item_id AS id, items.ordinal,
          ${sql.literal(commandText("items"))} AS text
        FROM orchestration_v2_projection_turn_items AS items
        WHERE items.thread_id = ${thread.id}
          ${after === undefined ? sql`` : sql`AND (items.ordinal, items.turn_item_id) > (${after.ordinal}, ${after.id})`}
          -- Always true, and lets SQLite use the window index, which names the type and status.
          AND items.inline_work_output >= 0
          AND ${sql.literal(finishedCommand("items"))}
        ORDER BY items.ordinal, items.turn_item_id
        LIMIT ${FILL_BATCH_SIZE}
      `.pipe(NodeSqliteClient.readOnly);
      const batch = encodeCommandRows(rows);
      yield* sql.withTransaction(
        Effect.forEach(
          indexCommands(`
            SELECT items.rowid AS item_rowid, threads.rowid AS thread_rowid,
              json_extract(batch.value, '$.text') AS text
            FROM json_each(?) AS batch
            -- A command deleted since the read stays out, as no trigger would remove it again.
            CROSS JOIN orchestration_v2_projection_turn_items AS items
              ON items.rowid = json_extract(batch.value, '$.rowid')
              AND items.turn_item_id = json_extract(batch.value, '$.id')
            CROSS JOIN orchestration_v2_projection_threads AS threads
              ON threads.thread_id = items.thread_id
          `),
          (insert) => sql.unsafe(insert, [batch]),
          { discard: true },
        ),
      );
      indexed += rows.length;
      after = rows.length < FILL_BATCH_SIZE ? undefined : rows.at(-1);
      yield* rest;
    } while (after !== undefined);
    yield* sql`
      INSERT INTO orchestration_v2_command_search_fill (id, through_thread_rowid)
      VALUES (1, ${thread.rowid})
      ON CONFLICT(id) DO UPDATE SET through_thread_rowid = excluded.through_thread_rowid
    `;
  }
});
