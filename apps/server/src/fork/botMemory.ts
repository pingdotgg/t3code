// The owner's memory (fork/workflows/BOTS.md, "Memory"): what bots saw, kept in the workflow store under `memory/`, one
// entry an item. Every write goes through here and is scanned first: a secret is redacted in place, and an item that
// would be mostly redaction isn't kept. A delete runs with SQLite's secure_delete and then checkpoints the WAL, so the
// item's text is left neither in the database file nor in its log. Only Bots writes it: `t3_workflow` refuses `memory/`.
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { redactSecrets } from "../../../../fork/workflows/lib/bot.mjs";
import { prefixUpperBound } from "../workflows/WorkflowStore.ts";
import { WorkflowThreadError } from "../workflows/WorkflowThreads.ts";

/** How many items it keeps; past it the oldest go. */
export const CAP = 20_000;
const ITEMS = "memory/items/";
const ITEMS_END = prefixUpperBound(ITEMS);
const RECORDING = "memory/recording";
/** How many items a bot's brief is given at most. */
const RECALLED = 30;
/** The source of what an unwalled bot's task saw: any server it was given, so no walled bot recalls it. */
export const ANY_SERVER = "*";

const Kind = Schema.Literals(["task", "seen", "fact"]);
const Stored = Schema.Struct({
  kind: Kind,
  bot: Schema.String,
  project: Schema.String,
  run: Schema.String,
  at: Schema.String,
  sources: Schema.Array(Schema.String),
  text: Schema.String,
  redacted: Schema.Boolean,
});
const StoredJson = Schema.fromJsonString(Stored);
const encode = Schema.encodeSync(StoredJson);
const decode = Schema.decodeUnknownSync(StoredJson);

export interface NewItem {
  readonly kind: typeof Kind.Type;
  readonly bot: string;
  readonly project: string;
  readonly run: string;
  /** The MCP servers it came from: a walled bot is given it only when all are within its wall. */
  readonly sources: ReadonlyArray<string>;
  readonly text: string;
}
export type Item = typeof Stored.Type & { readonly key: string };

export class BotMemoryError extends Schema.TaggedError<BotMemoryError>()("BotMemoryError", {
  message: Schema.String,
}) {}

/** The text with its secrets redacted; dropped when the secrets are more than half of it. */
const scan = (text: string) => {
  const { text: kept, redactedChars } = redactSecrets(text);
  return { text: kept, redacted: redactedChars > 0, dropped: redactedChars * 2 > text.length };
};

const inItems = (sql: SqlClient.SqlClient) =>
  sql.and([sql`key >= ${ITEMS}`, ...(ITEMS_END === null ? [] : [sql`key < ${ITEMS_END}`])]);

/**
 * Deletes or replaces with secure_delete on, then checkpoints the WAL, so what's gone is overwritten in the file and its
 * log. `walCleared` is false when a reader still held the log (the checkpoint answered busy): its old pages stay there
 * until the next checkpoint, as SQLite's own runs do.
 */
const overwriting = Effect.fn("botMemory.overwriting")(function* <A, E, R>(
  write: Effect.Effect<A, E, R>,
) {
  const sql = yield* SqlClient.SqlClient;
  // secure_delete is a connection's setting: one write transaction holds the writer for the pragma, the write and its
  // reset, so the write runs on the connection the pragma set, and no other statement runs on it between them.
  const value = yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`PRAGMA secure_delete = ON`;
      return yield* write.pipe(
        Effect.ensuring(sql`PRAGMA secure_delete = OFF`.pipe(Effect.ignore)),
      );
    }),
  );
  const checkpoint = yield* sql<{ readonly busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`;
  return { value, walCleared: checkpoint[0]?.busy === 0 };
});

/** Whether what bots see is recorded: on until the owner turns it off. */
export const recording = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly value_json: string }>`
    SELECT value_json FROM workflow_store WHERE key = ${RECORDING}`;
  return rows[0]?.value_json !== "false";
});

export const setRecording = Effect.fn("botMemory.setRecording")(function* (enabled: boolean) {
  const sql = yield* SqlClient.SqlClient;
  const at = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO workflow_store (key, value_json, updated_at) VALUES (${RECORDING}, ${String(enabled)}, ${at})
    ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`;
});

/** Keeps a task's items, scanned, unless recording is off; then keeps no more than `cap`, the oldest going first. */
export const record = Effect.fn("botMemory.record")(function* (
  items: ReadonlyArray<NewItem>,
  options: { readonly cap?: number } = {},
) {
  if (!(yield* recording)) return { keys: [], redacted: 0, dropped: 0, skipped: true };
  const sql = yield* SqlClient.SqlClient;
  const at = DateTime.formatIso(yield* DateTime.now);
  const keys: Array<string> = [];
  let redacted = 0;
  let dropped = 0;
  for (const [index, item] of items.entries()) {
    const scanned = scan(item.text);
    if (scanned.dropped) {
      dropped += 1;
      continue;
    }
    if (scanned.redacted) redacted += 1;
    // Time first, so keys sort oldest first; a random tail, so two writes in one millisecond never share one.
    const tail = (yield* Random.nextIntBetween(0, 0xffffff)).toString(16).padStart(6, "0");
    const key = `${ITEMS}${at}-${item.run}-${index}-${tail}`;
    const value = encode({ ...item, at, text: scanned.text, redacted: scanned.redacted });
    yield* sql`
      INSERT INTO workflow_store (key, value_json, updated_at) VALUES (${key}, ${value}, ${at})
      ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`;
    keys.push(key);
  }
  const cap = options.cap ?? CAP;
  const counted = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM workflow_store WHERE ${inItems(sql)}`;
  const count = counted[0]?.count ?? 0;
  if (count > cap) {
    yield* overwriting(sql`
      DELETE FROM workflow_store WHERE key IN (
        SELECT key FROM workflow_store WHERE ${inItems(sql)} ORDER BY key LIMIT ${count - cap})`);
  }
  return { keys, redacted, dropped, skipped: false };
});

const itemOf = (row: { readonly key: string; readonly value_json: string }): Item => ({
  ...decode(row.value_json),
  key: row.key,
});

/** Items newest first, filtered by bot, project or a word in their text; with how many there are and the cap. */
export const list = Effect.fn("botMemory.list")(function* (query: {
  readonly bot?: string;
  readonly project?: string;
  readonly text?: string;
  /** The last key of the page before. */
  readonly before?: string;
  readonly limit?: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
  const rows = yield* sql<{ readonly key: string; readonly value_json: string }>`
    SELECT key, value_json FROM workflow_store WHERE ${sql.and([
      inItems(sql),
      ...(query.before === undefined ? [] : [sql`key < ${query.before}`]),
      ...(query.bot === undefined ? [] : [sql`json_extract(value_json, '$.bot') = ${query.bot}`]),
      ...(query.project === undefined
        ? []
        : [sql`json_extract(value_json, '$.project') = ${query.project}`]),
      ...(query.text === undefined
        ? []
        : [sql`instr(lower(json_extract(value_json, '$.text')), ${query.text.toLowerCase()}) > 0`]),
    ])}
    ORDER BY key DESC LIMIT ${limit + 1}`;
  const totals = yield* sql<{ readonly total: number }>`
    SELECT COUNT(*) AS total FROM workflow_store WHERE ${inItems(sql)}`;
  const total = totals[0]?.total ?? 0;
  const items = rows.slice(0, limit).map(itemOf);
  return {
    items,
    next: rows.length > limit ? (items.at(-1)?.key ?? null) : null,
    total,
    cap: CAP,
  };
});

/**
 * The newest items of a project that a bot may be given. A walled bot (`wall`, the MCP servers its tasks get) is given
 * only those whose every source is in its wall; an unwalled one (`wall: null`) all of them.
 */
export const recall = Effect.fn("botMemory.recall")(function* (query: {
  readonly project: string;
  readonly wall: ReadonlyArray<string> | null;
  readonly limit?: number | undefined;
}) {
  const sql = yield* SqlClient.SqlClient;
  const limit = Math.min(Math.max(query.limit ?? RECALLED, 1), RECALLED);
  const wall = query.wall?.filter((name) => name !== ANY_SERVER) ?? null;
  const outside =
    wall === null
      ? []
      : [
          sql`NOT EXISTS (SELECT 1 FROM json_each(value_json, '$.sources') WHERE ${
            wall.length === 0 ? sql`1 = 1` : sql`value NOT IN ${sql.in(wall)}`
          })`,
        ];
  const rows = yield* sql<{ readonly key: string; readonly value_json: string }>`
    SELECT key, value_json FROM workflow_store WHERE ${sql.and([
      inItems(sql),
      sql`json_extract(value_json, '$.project') = ${query.project}`,
      ...outside,
    ])}
    ORDER BY key DESC LIMIT ${limit}`;
  return rows.map(itemOf);
});

/** An item's text replaced by the owner's; refused when it would store a secret. */
export const update = Effect.fn("botMemory.update")(function* (key: string, text: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly key: string; readonly value_json: string }>`
    SELECT key, value_json FROM workflow_store WHERE key = ${key} AND ${inItems(sql)}`;
  const current = rows[0];
  if (current === undefined) return yield* new BotMemoryError({ message: "No such memory item." });
  if (scan(text).redacted) {
    return yield* new BotMemoryError({
      message: "That text holds something shaped like a secret, which memory never stores.",
    });
  }
  const edited: Item = { ...itemOf(current), text, redacted: false };
  const at = DateTime.formatIso(yield* DateTime.now);
  const { key: _key, ...stored } = edited;
  // An edit is often the owner taking something out: the old text is overwritten, as a delete's is.
  const { walCleared } = yield* overwriting(
    sql`UPDATE workflow_store SET value_json = ${encode(stored)}, updated_at = ${at} WHERE key = ${key}`,
  );
  return { item: edited, walCleared };
});

/** Deletes one item, leaving nothing of it in the file. */
export const remove = Effect.fn("botMemory.remove")(function* (key: string) {
  const sql = yield* SqlClient.SqlClient;
  const { value: removed, walCleared } = yield* overwriting(
    sql<{ readonly key: string }>`
      DELETE FROM workflow_store WHERE key = ${key} AND ${inItems(sql)} RETURNING key`,
  );
  return { removed: removed.length > 0, walCleared };
});

/** Deletes every item and every bot's own memory (`bots/<name>/memory`); the bots themselves stay. */
export const removeAll = Effect.fn("botMemory.removeAll")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const { value, walCleared } = yield* overwriting(
    Effect.gen(function* () {
      const items = yield* sql<{ readonly key: string }>`
        DELETE FROM workflow_store WHERE ${inItems(sql)} RETURNING key`;
      const botMemories = yield* sql<{ readonly key: string }>`
        DELETE FROM workflow_store WHERE key LIKE 'bots/%/memory' AND key NOT LIKE 'bots/%/%/%' RETURNING key`;
      return { items: items.length, botMemories: botMemories.length };
    }),
  );
  return { ...value, walCleared };
});

/** The memory a workflow's steps get (`threads.recordMemory`, `threads.recallMemory`), failing as a thread read does. */
export const forWorkflows = Effect.map(SqlClient.SqlClient, (sql) => {
  const said = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    effect.pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError(
        (error) =>
          new WorkflowThreadError({
            reason: `The owner's memory can't be read or written: ${String((error as { readonly message?: unknown }).message ?? error)}`,
          }),
      ),
    );
  return {
    record: (items: ReadonlyArray<NewItem>) => said(record(items)),
    recall: (query: Parameters<typeof recall>[0]) => said(recall(query)),
  };
});
