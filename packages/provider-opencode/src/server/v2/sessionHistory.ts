import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

export interface OpenCodeSessionFolder {
  readonly directory: string;
  /** The Git project's main checkout, when the session ran somewhere else. */
  readonly mainCheckout: string | null;
}

interface OpenCodeSession extends OpenCodeSessionFolder {
  readonly id: string;
  readonly updatedAtMs: number;
  /** A new message can leave `updatedAtMs` alone, but always raises this. */
  readonly lastSeq: number;
}

interface OpenCodeSessionMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAtMs: number;
}

const MESSAGE_PAGE_SIZE = 64;

const SESSIONS_WITH_PROJECT = `session_v2 AS s LEFT JOIN project AS p
  ON p.id = s.project_id AND p.vcs = 'git' AND p.worktree <> s.directory
    AND typeof(p.worktree) = 'text'`;

// SQLite does not enforce column types. A value outside this range cannot become a date.
const isDate = (column: string) => `${column} BETWEEN 0 AND 8640000000000000`;

// OpenCode marks a `/btw` side thread only here, and leaves it out of its own session list.
const IS_SIDE_THREAD = `CASE WHEN json_valid(s.metadata)
  THEN json_type(s.metadata, '$."$opencode_experimental_side"') END IS 'true'`;

// Large databases and long sessions take long enough to read to stall the server's own thread.
const readOnlyWorkerLayer = (filename: string) =>
  NodeSqliteClient.layer({ filename, readonly: true, writerWorker: true }).pipe(
    Layer.catch(() => NodeSqliteClient.layer({ filename, readonly: true })),
  );

/** The database OpenCode 2 uses in a provider environment, or null when it keeps none on disk. */
export function resolveOpenCodeDatabase(
  environment: NodeJS.ProcessEnv,
  homeDir: string,
  platform: NodeJS.Platform,
  path: Path.Path,
): string | null {
  const databaseFile = environment.OPENCODE_DB ?? "opencode.db";
  if (databaseFile === ":memory:") return null;
  // OpenCode asks the OS for its home, which on Windows ignores HOME.
  const home = (platform === "win32" ? environment.USERPROFILE : environment.HOME) || homeDir;
  const dataHome = environment.XDG_DATA_HOME || path.join(home, ".local", "share");
  return path.resolve(dataHome, "opencode", databaseFile);
}

/**
 * Top-level, unarchived sessions, newest first. Null without OpenCode 2's tables.
 * `session_v2.version` cannot tell: a converted OpenCode 1 session keeps its old version.
 */
export const listOpenCodeSessions = Effect.fn("listOpenCodeSessions")(function* (
  databasePath: string,
  limit: number,
) {
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Fail promptly on live-writer locks instead of stalling the server.
    yield* sql.unsafe("PRAGMA busy_timeout = 100");
    const tables = yield* sql.unsafe(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name IN ('session_v2', 'session_message')`,
    );
    if (tables.length < 2) return null;
    // MAX(seq) comes from OpenCode's index on (session_id, seq), so no message is read.
    return yield* sql.unsafe<OpenCodeSession>(
      `SELECT s.id, s.directory, p.worktree AS mainCheckout, s.time_updated AS updatedAtMs,
         COALESCE((SELECT MAX(seq) FROM session_message
           WHERE session_id = s.id AND typeof(seq) = 'integer'
             AND seq BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}), 0) AS lastSeq
       FROM ${SESSIONS_WITH_PROJECT}
       WHERE s.parent_id IS NULL AND s.time_archived IS NULL
         AND typeof(s.directory) = 'text' AND ${isDate("s.time_updated")}
         AND NOT (${IS_SIDE_THREAD})
       ORDER BY s.time_updated DESC LIMIT ?`,
      [limit],
    );
  }).pipe(NodeSqliteClient.readOnly, Effect.provide(readOnlyWorkerLayer(databasePath)));
});

/** A session's visible messages, or "limit" past `maxTextBytes`: part must not pass as the whole. */
export const readOpenCodeSession = Effect.fn("readOpenCodeSession")(function* (
  databasePath: string,
  sessionId: string,
  maxTextBytes: number,
) {
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe("PRAGMA busy_timeout = 100");
    const read = Effect.gen(function* () {
      const partTables = yield* sql.unsafe(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_part'",
      );
      // An undo names the first message it hides. The hidden ones stay stored until the next prompt.
      const [session] = yield* sql.unsafe<
        OpenCodeSessionFolder & {
          readonly title: string | null;
          readonly model: string | null;
          readonly endSeq: number | null;
        }
      >(
        // Without a model of its own, OpenCode continues a session on the one that last answered.
        `SELECT s.directory, p.worktree AS mainCheckout,
           CASE typeof(title) WHEN 'text' THEN title END AS title, COALESCE(
             CASE WHEN json_valid(model)
               THEN (model ->> '$.providerID') || '/' || (model ->> '$.id') END,
             (SELECT (data ->> '$.model.providerID') || '/' || (data ->> '$.model.id')
              FROM session_message
              WHERE session_id = s.id AND type = 'assistant' AND json_valid(data)
              ORDER BY seq DESC LIMIT 1)) AS model,
           (SELECT seq FROM session_message
            WHERE session_id = s.id
              AND id = CASE WHEN json_valid(s.revert) THEN s.revert ->> '$.messageID' END) AS endSeq
         FROM ${SESSIONS_WITH_PROJECT} WHERE s.id = ?`,
        [sessionId],
      );
      if (session === undefined) return null;
      // Project the text in SQLite: tool output in the same rows can be hundreds of MB.
      // Reading damaged JSON fails the whole query, so check it first and skip only that piece.
      const contentText = `(SELECT group_concat(value ->> '$.text', char(10))
        FROM json_each(data, '$.content')
        WHERE CASE type WHEN 'object' THEN value ->> '$.type' END = 'text')`;
      // Newer versions keep an assistant's text here. After a downgrade, the rest of it is inline.
      const partText = `(SELECT group_concat(data ->> '$.text', char(10) ORDER BY ordinal)
        FROM session_part
        WHERE session_id = m.session_id AND message_id = m.id AND type = 'text'
          AND json_valid(data))`;
      const assistantText =
        partTables.length > 0 ? `concat_ws(char(10), ${partText}, ${contentText})` : contentText;
      const messages: Array<OpenCodeSessionMessage> = [];
      let textBytes = 0;
      let afterSeq = -1;
      while (true) {
        const page = yield* sql.unsafe<
          Omit<OpenCodeSessionMessage, "text"> & {
            readonly seq: number;
            readonly text: unknown;
          }
        >(
          `SELECT seq, type AS role, time_created AS createdAtMs,
             CASE type WHEN 'user' THEN data ->> '$.text' ELSE ${assistantText} END AS text
           FROM session_message AS m
           WHERE session_id = ? AND type IN ('user', 'assistant') AND json_valid(data)
             AND ${isDate("time_created")} AND seq > ? AND seq < COALESCE(?, 9223372036854775807)
           ORDER BY seq LIMIT ${MESSAGE_PAGE_SIZE}`,
          [sessionId, afterSeq, session.endSeq],
        );
        for (const { role, text, createdAtMs } of page) {
          if (typeof text !== "string" || text === "") continue;
          textBytes += text.length * 2;
          if (textBytes > maxTextBytes) return "limit" as const;
          messages.push({ role, text, createdAtMs });
        }
        if (page.length < MESSAGE_PAGE_SIZE) break;
        afterSeq = page.at(-1)!.seq;
      }
      return {
        directory: session.directory,
        mainCheckout: session.mainCheckout,
        title: session.title?.trim() || undefined,
        model: session.model ?? undefined,
        messages,
      };
    });
    // One transaction, so messages OpenCode writes between pages stay out.
    return yield* sql.withTransaction(read);
  }).pipe(NodeSqliteClient.readOnly, Effect.provide(readOnlyWorkerLayer(databasePath)));
});
