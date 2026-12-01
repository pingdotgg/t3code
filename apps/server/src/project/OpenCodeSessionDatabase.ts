// @effect-diagnostics-next-line nodeBuiltinImport:off -- The synchronous snapshot reader computes a stable digest.
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";
import * as DateTime from "effect/DateTime";

export interface OpenCodeSessionMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
}

export interface OpenCodeSession {
  readonly providerSessionId: string;
  readonly directory: string;
  readonly title: string;
  readonly model: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly messages: ReadonlyArray<OpenCodeSessionMessage>;
  readonly omittedMessageCount: number;
  readonly revision: string;
}

export interface OpenCodeSessionDatabaseResult {
  readonly sessions: ReadonlyArray<OpenCodeSession>;
  readonly truncated: boolean;
}

type Row = Record<string, unknown>;

const MAX_SESSIONS = 1_000;
const MAX_TOTAL_HISTORY_CHARS = 32 * 1024 * 1024;
const MAX_MESSAGES_PER_SESSION = 200;
const MAX_MESSAGE_CHARS = 100_000;

function parseJson(value: unknown): Row | null {
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Row)
      : null;
  } catch {
    return null;
  }
}

const EPOCH_ISO = DateTime.formatIso(DateTime.makeUnsafe(0));

function isoTime(value: unknown, fallback: string): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return DateTime.formatIso(DateTime.makeUnsafe(value < 10_000_000_000 ? value * 1_000 : value));
}

function modelName(value: unknown): string | null {
  const decoded = typeof value === "string" ? parseJson(value) : value;
  if (decoded === null || typeof decoded !== "object") {
    return typeof value === "string" && value.trim() ? value.trim() : null;
  }
  const model = decoded as Row;
  const id = typeof model.id === "string" ? model.id : null;
  const provider = typeof model.providerID === "string" ? model.providerID : null;
  return id === null ? null : provider === null ? id : `${provider}/${id}`;
}

function tableNames(db: NodeSqlite.DatabaseSync): Set<string> {
  return new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Row[]).flatMap(
      (row) => (typeof row.name === "string" ? [row.name] : []),
    ),
  );
}

function columns(db: NodeSqlite.DatabaseSync, table: string): Set<string> {
  return new Set(
    (db.prepare(`PRAGMA table_info("${table}")`).all() as Row[]).flatMap((row) =>
      typeof row.name === "string" ? [row.name] : [],
    ),
  );
}

function pickColumn(available: Set<string>, ...names: string[]): string | null {
  return names.find((name) => available.has(name)) ?? null;
}

function quoted(column: string): string {
  return `"${column.replaceAll('"', '""')}"`;
}

function optionalColumn(column: string | null, alias: string): string {
  return column === null ? `NULL AS "${alias}"` : `${quoted(column)} AS "${alias}"`;
}

const SQL_LEADING_WHITESPACE = "char(9, 10, 11, 12, 13, 32)";

function boundedTrimmedSqlText(expression: string): string {
  return `substr(ltrim(${expression}, ${SQL_LEADING_WHITESPACE}), 1, ?)`;
}

function sliceSurrogateSafe(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  if (text.length <= maxUnits) return text;
  const lastCodeUnit = text.charCodeAt(maxUnits - 1);
  const nextCodeUnit = text.charCodeAt(maxUnits);
  const end =
    lastCodeUnit >= 0xd800 &&
    lastCodeUnit <= 0xdbff &&
    nextCodeUnit >= 0xdc00 &&
    nextCodeUnit <= 0xdfff
      ? maxUnits - 1
      : maxUnits;
  return text.slice(0, end);
}

function readPartText(
  statement: NodeSqlite.StatementSync | null,
  messageId: string,
  charLimit: number,
): string {
  if (statement === null || charLimit <= 0) return "";

  const parts: string[] = [];
  let remaining = charLimit;
  for (const row of statement.iterate(charLimit + 1, messageId) as Iterable<Row>) {
    if (typeof row.text !== "string") continue;
    const text = row.text.trim();
    if (!text) continue;
    const separator = parts.length > 0 ? "\n" : "";
    const available = remaining - separator.length;
    if (available <= 0) break;
    const retained = sliceSurrogateSafe(text, available);
    if (!retained) break;
    parts.push(`${separator}${retained}`);
    remaining -= separator.length + retained.length;
    if (retained.length < text.length) break;
    if (remaining <= 0) break;
  }
  return parts.join("");
}

function readRevision(input: {
  readonly providerSessionId: string;
  readonly directory: string;
  readonly title: string;
  readonly model: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly messages: ReadonlyArray<OpenCodeSessionMessage>;
  readonly omittedMessageCount: number;
}): string {
  return NodeCrypto.createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

function readV2(db: NodeSqlite.DatabaseSync): OpenCodeSessionDatabaseResult | null {
  const sessionColumns = columns(db, "session_v2");
  const messageColumns = columns(db, "session_message");
  const partColumns = tableNames(db).has("session_part")
    ? columns(db, "session_part")
    : new Set<string>();
  const idColumn = pickColumn(sessionColumns, "id");
  const directoryColumn = pickColumn(sessionColumns, "directory", "path");
  const createdColumn = pickColumn(sessionColumns, "time_created", "created_at");
  const updatedColumn = pickColumn(sessionColumns, "time_updated", "updated_at");
  const titleColumn = pickColumn(sessionColumns, "title");
  const modelColumn = pickColumn(sessionColumns, "model");
  const messageSessionColumn = pickColumn(messageColumns, "session_id", "sessionID");
  const messageDataColumn = pickColumn(messageColumns, "data");
  const messageTypeColumn = pickColumn(messageColumns, "type");
  const messageIdColumn = pickColumn(messageColumns, "id");
  const messageCreatedColumn = pickColumn(messageColumns, "time_created");
  const partMessageColumn = pickColumn(partColumns, "message_id");
  const partDataColumn = pickColumn(partColumns, "data");
  const partTypeColumn = pickColumn(partColumns, "type");
  const partOrdinalColumn = pickColumn(partColumns, "ordinal");
  if (
    !idColumn ||
    !directoryColumn ||
    !createdColumn ||
    !updatedColumn ||
    !messageSessionColumn ||
    !messageDataColumn ||
    !messageTypeColumn ||
    !messageIdColumn
  )
    return null;

  const sessionRows = db
    .prepare(
      `SELECT ${quoted(idColumn)} AS id, ${quoted(directoryColumn)} AS directory, ${optionalColumn(titleColumn, "title")}, ${optionalColumn(modelColumn, "model")}, ${quoted(createdColumn)} AS created, ${quoted(updatedColumn)} AS updated FROM session_v2 ORDER BY ${quoted(updatedColumn)} DESC LIMIT ?`,
    )
    .all(MAX_SESSIONS + 1) as Row[];
  const truncated = sessionRows.length > MAX_SESSIONS;
  const sessions = sessionRows.slice(0, MAX_SESSIONS);
  const messageOrderColumn = pickColumn(messageColumns, "seq", "time_created") ?? "rowid";
  const countMessages = db.prepare(
    `SELECT COUNT(*) AS count FROM session_message WHERE ${quoted(messageSessionColumn)} = ? AND ${quoted(messageTypeColumn)} IN ('user', 'assistant')`,
  );
  const readMessages = db.prepare(
    `SELECT ${quoted(messageIdColumn)} AS id, ${quoted(messageTypeColumn)} AS type, ${optionalColumn(messageCreatedColumn, "created")} FROM session_message WHERE ${quoted(messageSessionColumn)} = ? AND ${quoted(messageTypeColumn)} IN ('user', 'assistant') ORDER BY ${quoted(messageOrderColumn)} DESC LIMIT ?`,
  );
  const readFirstUser = db.prepare(
    `SELECT ${quoted(messageIdColumn)} AS id, ${quoted(messageTypeColumn)} AS type, ${optionalColumn(messageCreatedColumn, "created")} FROM session_message WHERE ${quoted(messageSessionColumn)} = ? AND ${quoted(messageTypeColumn)} = 'user' ORDER BY ${quoted(messageOrderColumn)} ASC LIMIT 1`,
  );
  const readInlineText = db.prepare(
    `SELECT CASE WHEN json_valid(${quoted(messageDataColumn)}) THEN json_type(${quoted(messageDataColumn)}, '$.content') END AS contentType, CASE WHEN json_valid(${quoted(messageDataColumn)}) THEN CASE WHEN json_type(${quoted(messageDataColumn)}, '$.content') = 'text' THEN ${boundedTrimmedSqlText(`json_extract(${quoted(messageDataColumn)}, '$.content')`)} END END AS contentText, CASE WHEN json_valid(${quoted(messageDataColumn)}) THEN CASE WHEN json_type(${quoted(messageDataColumn)}, '$.text') = 'text' THEN ${boundedTrimmedSqlText(`json_extract(${quoted(messageDataColumn)}, '$.text')`)} END END AS text FROM session_message WHERE ${quoted(messageIdColumn)} = ?`,
  );
  const readInlineParts = db.prepare(
    `SELECT CASE WHEN json_type(block.value, '$.text') = 'text' THEN ${boundedTrimmedSqlText(`json_extract(block.value, '$.text')`)} END AS text FROM session_message AS message, json_each(CASE WHEN json_valid(message.${quoted(messageDataColumn)}) THEN message.${quoted(messageDataColumn)} ELSE '{}' END, '$.content') AS block WHERE message.${quoted(messageIdColumn)} = ? AND CASE WHEN json_valid(message.${quoted(messageDataColumn)}) THEN json_type(message.${quoted(messageDataColumn)}, '$.content') END = 'array' AND block.type = 'object' AND (json_type(block.value, '$.type') IS NULL OR json_extract(block.value, '$.type') IN ('text', 'input_text', 'output_text'))`,
  );
  const effectivePartType = partTypeColumn
    ? `COALESCE(${quoted(partTypeColumn)}, CASE WHEN json_valid(${quoted(partDataColumn ?? "data")}) THEN json_extract(${quoted(partDataColumn ?? "data")}, '$.type') END)`
    : partDataColumn
      ? `CASE WHEN json_valid(${quoted(partDataColumn)}) THEN json_extract(${quoted(partDataColumn)}, '$.type') END`
      : null;
  const readParts =
    partMessageColumn && partDataColumn && effectivePartType
      ? db.prepare(
          `SELECT CASE WHEN json_valid(${quoted(partDataColumn)}) THEN CASE WHEN json_type(${quoted(partDataColumn)}, '$.text') = 'text' THEN ${boundedTrimmedSqlText(`json_extract(${quoted(partDataColumn)}, '$.text')`)} END END AS text FROM session_part WHERE ${quoted(partMessageColumn)} = ? AND ${effectivePartType} = 'text' ORDER BY ${partOrdinalColumn ? quoted(partOrdinalColumn) : "rowid"} ASC`,
        )
      : null;

  let historyCharactersRemaining = MAX_TOTAL_HISTORY_CHARS;
  let discoveryTruncated = truncated;
  const imported: OpenCodeSession[] = [];
  for (const [sessionIndex, session] of sessions.entries()) {
    if (historyCharactersRemaining <= 0) {
      discoveryTruncated = true;
      break;
    }
    if (
      typeof session.id !== "string" ||
      !session.id.trim() ||
      typeof session.directory !== "string" ||
      !session.directory
    )
      continue;

    const id = session.id;
    const createdAt = isoTime(session.created, EPOCH_ISO);
    const updatedAt = isoTime(session.updated, createdAt);
    const recentRows = (readMessages.all(id, MAX_MESSAGES_PER_SESSION - 1) as Row[]).reverse();
    const firstUserRow = readFirstUser.get(id) as Row | undefined;
    const messageRows = [
      ...(firstUserRow === undefined ? [] : [firstUserRow]),
      ...recentRows.filter((row) => row.id !== firstUserRow?.id),
    ];
    const totalMessages = Number((countMessages.get(id) as Row).count);
    let examinedMessageCount = 0;
    const messages = messageRows.flatMap((row): OpenCodeSessionMessage[] => {
      if (typeof row.id !== "string" || historyCharactersRemaining <= 0) return [];
      examinedMessageCount += 1;
      const role = row.id === firstUserRow?.id ? "user" : (row.type ?? null);
      if (role !== "user" && role !== "assistant") return [];
      const charLimit = Math.min(MAX_MESSAGE_CHARS, historyCharactersRemaining);
      const partText = readPartText(readParts, row.id, charLimit);
      let text = partText;
      if (!text) {
        const inline = readInlineText.get(charLimit + 1, charLimit + 1, row.id) as Row;
        text =
          inline.contentType === "array"
            ? readPartText(readInlineParts, row.id, charLimit)
            : inline.contentType === "text"
              ? typeof inline.contentText === "string"
                ? inline.contentText.trim()
                : ""
              : inline.contentType !== null &&
                  inline.contentType !== undefined &&
                  inline.contentType !== "null"
                ? ""
                : typeof inline.text === "string"
                  ? inline.text.trim()
                  : "";
      }
      if (!text) return [];
      const retainedText = sliceSurrogateSafe(text, charLimit);
      if (!retainedText) return [];
      historyCharactersRemaining -= retainedText.length;
      return [{ role, text: retainedText, createdAt: isoTime(row.created, updatedAt) }];
    });
    // Counts eligible rows skipped by caps. Rows read without displayable text are not omitted.
    const omittedMessageCount = Math.max(0, totalMessages - examinedMessageCount);
    const metadata = {
      providerSessionId: id,
      directory: session.directory,
      title:
        typeof session.title === "string" && session.title.trim()
          ? session.title.trim()
          : "Imported OpenCode session",
      model: modelName(session.model),
      createdAt,
      updatedAt,
      messages,
      omittedMessageCount,
    };
    imported.push({ ...metadata, revision: readRevision(metadata) });
    if (historyCharactersRemaining <= 0 && examinedMessageCount < messageRows.length) {
      discoveryTruncated = true;
    }
    if (historyCharactersRemaining <= 0 && sessionIndex < sessions.length - 1) {
      discoveryTruncated = true;
      break;
    }
  }
  return { sessions: imported, truncated: discoveryTruncated };
}

function readV1(db: NodeSqlite.DatabaseSync): OpenCodeSessionDatabaseResult {
  const sessionColumns = columns(db, "session");
  const messageColumns = columns(db, "message");
  const partColumns = columns(db, "part");
  const sessionIdColumn = pickColumn(sessionColumns, "id");
  const directoryColumn = pickColumn(sessionColumns, "directory", "path");
  const createdColumn = pickColumn(sessionColumns, "time_created");
  const updatedColumn = pickColumn(sessionColumns, "time_updated");
  const titleColumn = pickColumn(sessionColumns, "title");
  const modelColumn = pickColumn(sessionColumns, "model");
  const messageSessionColumn = pickColumn(messageColumns, "session_id", "sessionID");
  const messageIdColumn = pickColumn(messageColumns, "id");
  const messageDataColumn = pickColumn(messageColumns, "data");
  const messageCreatedColumn = pickColumn(messageColumns, "time_created");
  const partMessageColumn = pickColumn(partColumns, "message_id");
  const partDataColumn = pickColumn(partColumns, "data");
  if (
    !sessionIdColumn ||
    !directoryColumn ||
    !createdColumn ||
    !updatedColumn ||
    !messageSessionColumn ||
    !messageIdColumn ||
    !messageDataColumn ||
    !partMessageColumn ||
    !partDataColumn
  )
    return { sessions: [], truncated: false };

  const sessionRows = db
    .prepare(
      `SELECT ${quoted(sessionIdColumn)} AS id, ${quoted(directoryColumn)} AS directory, ${optionalColumn(titleColumn, "title")}, ${optionalColumn(modelColumn, "model")}, ${quoted(createdColumn)} AS created, ${quoted(updatedColumn)} AS updated FROM session ORDER BY ${quoted(updatedColumn)} DESC LIMIT ?`,
    )
    .all(MAX_SESSIONS + 1) as Row[];
  const truncated = sessionRows.length > MAX_SESSIONS;
  const sessions = sessionRows.slice(0, MAX_SESSIONS);
  const roleExpression = `CASE WHEN json_valid(${quoted(messageDataColumn)}) THEN json_extract(${quoted(messageDataColumn)}, '$.role') END`;
  const countMessages = db.prepare(
    `SELECT COUNT(*) AS count FROM message WHERE ${quoted(messageSessionColumn)} = ? AND ${roleExpression} IN ('user', 'assistant')`,
  );
  const readMessages = db.prepare(
    `SELECT ${quoted(messageIdColumn)} AS id, ${optionalColumn(messageCreatedColumn, "created")} FROM message WHERE ${quoted(messageSessionColumn)} = ? AND ${roleExpression} IN ('user', 'assistant') ORDER BY rowid DESC LIMIT ?`,
  );
  const readFirstUser = db.prepare(
    `SELECT ${quoted(messageIdColumn)} AS id, ${optionalColumn(messageCreatedColumn, "created")} FROM message WHERE ${quoted(messageSessionColumn)} = ? AND ${roleExpression} = 'user' ORDER BY rowid ASC LIMIT 1`,
  );
  const readMessageFields = db.prepare(
    `SELECT CASE WHEN json_valid(${quoted(messageDataColumn)}) THEN json_extract(${quoted(messageDataColumn)}, '$.role') END AS role, CASE WHEN json_valid(${quoted(messageDataColumn)}) THEN json_extract(${quoted(messageDataColumn)}, '$.time.created') END AS created FROM message WHERE ${quoted(messageIdColumn)} = ?`,
  );
  const readParts = db.prepare(
    `SELECT CASE WHEN json_valid(${quoted(partDataColumn)}) THEN CASE WHEN json_type(${quoted(partDataColumn)}, '$.text') = 'text' THEN ${boundedTrimmedSqlText(`json_extract(${quoted(partDataColumn)}, '$.text')`)} END END AS text FROM part WHERE ${quoted(partMessageColumn)} = ? AND CASE WHEN json_valid(${quoted(partDataColumn)}) THEN json_extract(${quoted(partDataColumn)}, '$.type') END = 'text' ORDER BY rowid ASC`,
  );

  let historyCharactersRemaining = MAX_TOTAL_HISTORY_CHARS;
  let discoveryTruncated = truncated;
  const imported: OpenCodeSession[] = [];
  for (const [sessionIndex, session] of sessions.entries()) {
    if (historyCharactersRemaining <= 0) {
      discoveryTruncated = true;
      break;
    }
    if (
      typeof session.id !== "string" ||
      !session.id.trim() ||
      typeof session.directory !== "string" ||
      !session.directory
    )
      continue;

    const id = session.id;
    const createdAt = isoTime(session.created, EPOCH_ISO);
    const updatedAt = isoTime(session.updated, createdAt);
    const recentRows = (readMessages.all(id, MAX_MESSAGES_PER_SESSION - 1) as Row[]).reverse();
    const firstUserRow = readFirstUser.get(id) as Row | undefined;
    const messageRows = [
      ...(firstUserRow === undefined ? [] : [firstUserRow]),
      ...recentRows.filter((row) => row.id !== firstUserRow?.id),
    ];
    const totalMessages = Number((countMessages.get(id) as Row).count);
    let examinedMessageCount = 0;
    const messages = messageRows.flatMap((row): OpenCodeSessionMessage[] => {
      if (typeof row.id !== "string" || historyCharactersRemaining <= 0) return [];
      examinedMessageCount += 1;
      const fields = readMessageFields.get(row.id) as Row | undefined;
      if (!fields || (fields.role !== "user" && fields.role !== "assistant")) return [];
      const charLimit = Math.min(MAX_MESSAGE_CHARS, historyCharactersRemaining);
      const text = readPartText(readParts, row.id, charLimit);
      if (!text) return [];
      const retainedText = sliceSurrogateSafe(text, charLimit);
      if (!retainedText) return [];
      historyCharactersRemaining -= retainedText.length;
      const time = fields.created ?? row.created;
      return [{ role: fields.role, text: retainedText, createdAt: isoTime(time, updatedAt) }];
    });
    // Counts eligible rows skipped by caps. Rows read without displayable text are not omitted.
    const omittedMessageCount = Math.max(0, totalMessages - examinedMessageCount);
    const metadata = {
      providerSessionId: id,
      directory: session.directory,
      title:
        typeof session.title === "string" && session.title.trim()
          ? session.title.trim()
          : "Imported OpenCode session",
      model: modelName(session.model),
      createdAt,
      updatedAt,
      messages,
      omittedMessageCount,
    };
    imported.push({ ...metadata, revision: readRevision(metadata) });
    if (historyCharactersRemaining <= 0 && examinedMessageCount < messageRows.length) {
      discoveryTruncated = true;
    }
    if (historyCharactersRemaining <= 0 && sessionIndex < sessions.length - 1) {
      discoveryTruncated = true;
      break;
    }
  }
  return { sessions: imported, truncated: discoveryTruncated };
}

/** Reads OpenCode's V2 session projection, falling back to the legacy V1 tables.
 *  The database is opened read-only and is never migrated or modified.
 */
export function readOpenCodeSessions(databasePath: string): OpenCodeSessionDatabaseResult {
  const db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 100");
    db.exec("BEGIN");
    const tables = tableNames(db);
    const v2 = tables.has("session_v2") && tables.has("session_message") ? readV2(db) : null;
    const result =
      v2 !== null
        ? v2
        : tables.has("session") && tables.has("message") && tables.has("part")
          ? readV1(db)
          : { sessions: [], truncated: false };
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Preserve the read error when rollback itself fails.
    }
    throw error;
  } finally {
    db.close();
  }
}
