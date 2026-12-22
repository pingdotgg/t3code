import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { markdownLinkDestinationScanner } from "@t3tools/shared/markdownLinks";
import { INDEX_DROPPED_ACCENTS } from "@t3tools/shared/paletteSearch";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

// SQLite's ltrim needs the characters matched by isAttachmentOnlyBootstrapPrompt's \s explicitly.
const BOOTSTRAP_PREFIX_WHITESPACE =
  "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

export const nonPlaceholderMessageCondition = (sql: SqlClient.SqlClient, row = "messages") =>
  sql.literal(`
  CASE
    WHEN NOT json_valid(${row}.payload_json) THEN NULL
    WHEN substr(json_extract(${row}.payload_json, '$.text'), 1, 11) = 'Ultrathink:' COLLATE NOCASE
      THEN ltrim(substr(json_extract(${row}.payload_json, '$.text'), 12), '${BOOTSTRAP_PREFIX_WHITESPACE}')
    ELSE json_extract(${row}.payload_json, '$.text')
  END COLLATE BINARY <> '${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.replaceAll("'", "''")}'
`);

const nonListedLineageSql = (alias: string) => `
  json_valid(${alias}.payload_json) IS 1
  AND (
    json_extract(${alias}.payload_json, '$.lineage.relationshipToParent') IS 'subagent'
    OR json_extract(${alias}.payload_json, '$.lineage.sideChat') IS 1
    OR json_extract(${alias}.payload_json, '$.lineage.workflowStep') IS 1
    OR json_type(${alias}.payload_json, '$.delegatedFrom') IS 'object'
    OR json_extract(${alias}.payload_json, '$.handoff.state') IS 'departed'
  )
`;

const excludedThreadSql = (alias: string) => `
  ${alias}.deleted_at IS NOT NULL
  OR ${alias}.archived_at IS NOT NULL
  OR (${nonListedLineageSql(alias)})
`;

const excludedArchivedThreadSql = (alias: string) => `
  ${alias}.deleted_at IS NOT NULL
  OR ${alias}.archived_at IS NULL
  OR (${nonListedLineageSql(alias)})
`;

const relationshipToParentSql = (alias: string) =>
  `(CASE WHEN json_valid(${alias}.payload_json) THEN json_extract(${alias}.payload_json, '$.lineage.relationshipToParent') END)`;

const excludedSubagentThreadSql = (alias: string) => `
  ${alias}.deleted_at IS NOT NULL
  OR ${relationshipToParentSql(alias)} IS NOT 'subagent'
`;

const searchableThreadConditionFor = (sql: SqlClient.SqlClient, alias: string, archived: boolean) =>
  sql.literal(`(
  ${alias}.deleted_at IS NULL
  AND ${alias}.archived_at IS ${archived ? "NOT NULL" : "NULL"}
  AND ${relationshipToParentSql(alias)} IS NOT 'subagent'
  AND (CASE WHEN json_valid(${alias}.payload_json) THEN json_extract(${alias}.payload_json, '$.lineage.sideChat') END) IS NOT 1
  AND NOT (
    json_valid(${alias}.payload_json) IS 1
    AND (
      json_extract(${alias}.payload_json, '$.lineage.workflowStep') IS 1
      OR json_type(${alias}.payload_json, '$.delegatedFrom') IS 'object'
      OR json_extract(${alias}.payload_json, '$.handoff.state') IS 'departed'
    )
  )
)`);

/** Threads eligible for thread search (not archived, deleted, delegated, subagent, side chat, workflow step, or departed). */
export const searchableThreadCondition = (sql: SqlClient.SqlClient, alias = "threads") =>
  searchableThreadConditionFor(sql, alias, false);

/** Archived threads eligible for archived thread search (archived, not deleted, delegated, subagent, side chat, workflow step, or departed). */
export const searchableArchivedThreadCondition = (sql: SqlClient.SqlClient, alias = "threads") =>
  searchableThreadConditionFor(sql, alias, true);

/** Subagents, whose messages are found through the listed thread above them, archived or not. */
export const searchableSubagentThreadCondition = (sql: SqlClient.SqlClient, alias = "threads") =>
  sql.literal(`NOT (${excludedSubagentThreadSql(alias)})`);

const indexedMessageConditionFor = (
  sql: SqlClient.SqlClient,
  row: string,
  excludedSql: (alias: string) => string,
) =>
  sql`
  ${sql.literal(`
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
    SELECT 1 FROM orchestration_v2_projection_threads AS excluded_threads
    WHERE excluded_threads.thread_id = ${row}.thread_id
      AND (${excludedSql("excluded_threads")})
  )
`)}
  AND ${nonPlaceholderMessageCondition(sql, row)}
`;

/**
 * Exclude attachment placeholders, generated notices, and non-searchable threads
 * (subagents, remote delegates, side chats, workflow steps, departed moves, archived, deleted).
 * Migration triggers, backfill, rebuild and scans share this predicate; `row` may be `new`.
 */
export const indexedMessageCondition = (sql: SqlClient.SqlClient, row = "messages") =>
  indexedMessageConditionFor(sql, row, excludedThreadSql);

/** Same settled-message rules as `indexedMessageCondition`, scoped to archived searchable threads. */
export const indexedArchivedMessageCondition = (sql: SqlClient.SqlClient, row = "messages") =>
  indexedMessageConditionFor(sql, row, excludedArchivedThreadSql);

/** Same settled-message rules as `indexedMessageCondition`, scoped to subagents. */
export const indexedSubagentMessageCondition = (sql: SqlClient.SqlClient, row = "messages") =>
  indexedMessageConditionFor(sql, row, excludedSubagentThreadSql);

// Curly apostrophes straight, as search folds a query, since iOS keyboards
// type "’" and others type "'".
const foldApostrophes = (text: string) => `replace(replace(${text}, '’', ''''), '‘', '''')`;

const readableText = (row: string) =>
  `COALESCE(${row}.search_text, json_extract(${row}.payload_json, '$.text'))`;

// A file mention stores `__init__.py` as `[\_\_init\_\_.py](...)`; the index
// holds the label as it reads, so search can find the name as typed. As CommonMark allows, a label
// may hold balanced brackets or nested images, an address balanced or escaped parentheses, or spaces
// inside <...> (as file citations and image embeds write it), and either address may carry a "title".
const decodeLinkLabel = (label: string) =>
  label.replace(
    /\\([!-/:-@[-`{-~])|&#9(1|3);/g,
    (_match, escaped?: string, code?: string) => escaped ?? (code === "1" ? "[" : "]"),
  );

const indexLineBackticks = (text: string, start: number, limit: number) => {
  const runs = new Map<number, number[]>();
  let j = start;
  while (j < limit) {
    j = text.indexOf("`", j);
    if (j === -1 || j >= limit) break;
    let end = j + 1;
    while (end < limit && text[end] === "`") end += 1;
    const len = end - j;
    const list = runs.get(len);
    if (list) list.push(j);
    else runs.set(len, [j]);
    j = end;
  }
  return runs;
};

const HTTP_URL_PREFIX_PATTERN = /^https?:\/\//i;

export interface PlainSearchTextHttpLink {
  readonly start: number;
  readonly end: number;
  readonly label: string;
}

export interface PlainSearchTextWithHttpLinks {
  readonly text: string;
  readonly httpLinks: ReadonlyArray<PlainSearchTextHttpLink>;
}

const decodeSearchText = (text: string, includeHttpLinks = false) => {
  const base = assistantCitationsToPlainText(text);
  if (!base.includes("[") || !base.includes("](")) {
    return {
      plain: base,
      stored: base !== text ? base : null,
      httpLinks: [] as ReadonlyArray<PlainSearchTextHttpLink>,
    };
  }

  // Resolve inline links and images on raw Markdown with a delimiter stack before decoding
  // escapes, treating matched inline code spans as opaque so nested syntax strips cleanly and
  // decoded labels are never reparsed.
  const tokens: Array<{ text: string; isRaw: boolean; httpLinkLabel?: string }> = [];
  const stack: Array<{ open: "[" | "!["; tokenIndex: number; active: boolean }> = [];
  const activeLinks: Array<{ active: boolean }> = [];
  const backtickCursors = new Map<number, number>();
  let lineBackticks: Map<number, number[]> | null = null;
  let scanDestination: ReturnType<typeof markdownLinkDestinationScanner> | undefined;
  let nextLf = -2;
  let nextCr = -2;
  let decodedLink = false;
  let sliceStart = 0;

  const flushRaw = (end: number) => {
    if (end > sliceStart) tokens.push({ text: base.slice(sliceStart, end), isRaw: true });
  };

  const currentLineEnd = (from: number) => {
    if (nextLf === -2 || (nextLf !== -1 && nextLf < from)) {
      nextLf = base.indexOf("\n", from);
    }
    if (nextCr === -2 || (nextCr !== -1 && nextCr < from)) {
      nextCr = base.indexOf("\r", from);
    }
    if (nextLf === -1) return nextCr === -1 ? base.length : nextCr;
    return nextCr === -1 || nextLf < nextCr ? nextLf : nextCr;
  };

  for (let i = 0; i < base.length;) {
    const ch = base[i]!;
    if (ch === "\\" && i + 1 < base.length && base[i + 1] !== "\n" && base[i + 1] !== "\r") {
      i += 2;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      stack.length = 0;
      activeLinks.length = 0;
      lineBackticks = null;
      backtickCursors.clear();
      i += 1;
      continue;
    }
    if (ch === "`") {
      let openEnd = i + 1;
      while (openEnd < base.length && base[openEnd] === "`") openEnd += 1;
      const ticks = openEnd - i;
      if (lineBackticks === null) {
        lineBackticks = indexLineBackticks(base, openEnd, currentLineEnd(openEnd));
      }
      const positions = lineBackticks.get(ticks);
      let closeStart = -1;
      if (positions !== undefined) {
        let cursor = backtickCursors.get(ticks) ?? 0;
        while (cursor < positions.length && positions[cursor]! < openEnd) cursor += 1;
        if (cursor < positions.length) {
          closeStart = positions[cursor]!;
          cursor += 1;
        }
        backtickCursors.set(ticks, cursor);
      }
      if (closeStart !== -1) {
        const closeEnd = closeStart + ticks;
        flushRaw(i);
        tokens.push({ text: base.slice(i, closeEnd), isRaw: false });
        i = closeEnd;
        sliceStart = i;
        continue;
      }
      i = openEnd;
      continue;
    }
    if (ch === "[" || (ch === "!" && base[i + 1] === "[")) {
      const open = ch === "[" ? "[" : "![";
      flushRaw(i);
      const frame: { open: "[" | "!["; tokenIndex: number; active: boolean } = {
        open,
        tokenIndex: tokens.length,
        active: true,
      };
      stack.push(frame);
      if (open === "[") activeLinks.push(frame);
      tokens.push({ text: open, isRaw: true });
      i += open.length;
      sliceStart = i;
      continue;
    }
    if (ch === "]" && stack.length > 0) {
      flushRaw(i);
      const frame = stack.pop()!;
      if (frame.open === "[" && frame.active) activeLinks.pop();
      const destination =
        frame.active && base[i + 1] === "("
          ? (scanDestination ??= markdownLinkDestinationScanner(base))(i + 1)
          : null;
      if (
        destination !== null &&
        destination.end <= currentLineEnd(i + 1) &&
        (base[destination.hrefStart] !== "<" ||
          base.slice(destination.hrefStart, destination.hrefEnd) === "<>")
      ) {
        let resolved = "";
        for (let t = frame.tokenIndex + 1; t < tokens.length; t++) {
          const token = tokens[t]!;
          if (token.isRaw) {
            const decoded = decodeLinkLabel(token.text);
            if (decoded !== token.text) decodedLink = true;
            resolved += decoded;
          } else {
            resolved += token.text;
          }
        }
        tokens.length = frame.tokenIndex;
        tokens.push({ text: resolved, isRaw: false });
        if (includeHttpLinks && frame.open === "[") {
          const href = base.slice(destination.hrefStart, destination.hrefEnd);
          if (HTTP_URL_PREFIX_PATTERN.test(href)) {
            const bareHref = href.replace(HTTP_URL_PREFIX_PATTERN, "").replace(/\/+$/, "");
            if (bareHref.length > 0 && !resolved.toLowerCase().includes(bareHref.toLowerCase())) {
              if (resolved.trim().length > 0) {
                tokens.push({ text: " ", isRaw: false });
                tokens.push({ text: `(${href})`, isRaw: false, httpLinkLabel: resolved });
              } else {
                tokens.push({ text: href, isRaw: false, httpLinkLabel: resolved });
              }
            }
          }
        }
        if (frame.open === "[") {
          for (const ancestor of activeLinks) ancestor.active = false;
          activeLinks.length = 0;
        }
        i = destination.end;
        sliceStart = i;
        continue;
      }
      tokens.push({ text: "]", isRaw: true });
      i += 1;
      sliceStart = i;
      continue;
    }
    i += 1;
  }

  flushRaw(base.length);
  if (!includeHttpLinks) {
    const plain = tokens.map((token) => token.text).join("");
    return {
      plain,
      stored: base !== text || decodedLink ? plain : null,
      httpLinks: [] as ReadonlyArray<PlainSearchTextHttpLink>,
    };
  }
  let plain = "";
  const httpLinks: PlainSearchTextHttpLink[] = [];
  for (const token of tokens) {
    if (token.httpLinkLabel !== undefined) {
      httpLinks.push({
        start: plain.length,
        end: plain.length + token.text.length,
        label: token.httpLinkLabel,
      });
    }
    plain += token.text;
  }
  return { plain, stored: base !== text || decodedLink ? plain : null, httpLinks };
};

/**
 * What search_text holds for a message: its text as it reads, a quote's
 * percent-encoded link replaced by its words and comment. NULL when that is
 * the stored text, so most messages store nothing extra.
 */
export const readableSearchText = (text: string) => decodeSearchText(text).stored;

/** A message's text as it reads, for thread search. */
export const plainSearchText = (text: string) => decodeSearchText(text).plain;

/** Readable text with HTTP(S) Markdown link destinations appended for URL queries. */
export const plainSearchTextWithHttpLinks = (text: string): PlainSearchTextWithHttpLinks => {
  const decoded = decodeSearchText(text, true);
  return { text: decoded.plain, httpLinks: decoded.httpLinks };
};

/** Folded `expr` without the separate accents the index drops. */
export const unaccentedSearchTextSql = (sql: SqlClient.SqlClient, expr: string) => {
  const text = foldApostrophes(expr);
  const stripped = Array.from(INDEX_DROPPED_ACCENTS).reduce(
    (inner, accent) => `replace(${inner}, '${accent}', '')`,
    text,
  );
  // Each dropped accent is U+0300-U+0331, whose UTF-8 starts with byte 0xCC: a byte search
  // skips the slow character-class scan for messages that cannot hold one.
  return sql.literal(
    `CASE WHEN instr(CAST(${text} AS BLOB), x'cc') > 0 AND ${text} GLOB '*[${INDEX_DROPPED_ACCENTS}]*' THEN ${stripped} ELSE ${text} END`,
  );
};

/** What the index stores for a message, so a scan matches the folded query as the index does. */
const foldedMessageSearchText = (sql: SqlClient.SqlClient, row = "messages") =>
  sql.literal(foldApostrophes(readableText(row)));

/**
 * The folded text without the separate accents the index drops, so a scan's substring
 * filters read "resume" in "re\u0301sume\u0301" as the index does.
 */
export const unaccentedMessageSearchText = (sql: SqlClient.SqlClient) =>
  unaccentedSearchTextSql(sql, readableText("messages"));

/**
 * A message's stored text with apostrophes folded, what the index held before
 * migration 81. Migration 69's backfill uses it. `payload` is the message's
 * JSON column.
 */
export const indexedMessageText = (sql: SqlClient.SqlClient, payload: string) =>
  sql.literal(foldApostrophes(`json_extract(${payload}, '$.text')`));

// What the index stores: a message's readable text with apostrophes folded.
// Migrations 69 and 74 create the triggers before migration 81 adds
// search_text, and `t3 doctor` can rebuild a database that has not migrated,
// so those fall back to the stored text.
const indexedText = Effect.fn("MessageSearchIndex.indexedText")(function* (
  sql: SqlClient.SqlClient,
) {
  const column = yield* sql`
    SELECT 1 FROM pragma_table_info('orchestration_v2_projection_messages')
    WHERE name = 'search_text'
  `;
  return column.length > 0
    ? (row: string) => foldedMessageSearchText(sql, row)
    : (row: string) => indexedMessageText(sql, `${row}.payload_json`);
});

// Hiragana, Katakana, Han and Hangul letters, without the marks and punctuation in their blocks
// that the pair index's tokenizer would split a pair on.
const CJK_LETTER =
  "\\u3041-\\u3096\\u309d-\\u309f\\u30a1-\\u30fa\\u30fc-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uac00-\\ud7af\\uf900-\\ufaff";
const CJK_WORD = new RegExp(`^[${CJK_LETTER}]{2,}$`);
const CJK_RUNS = new RegExp(`[${CJK_LETTER}]{2,}`, "g");
// Decomposed Hangul starts at U+1100; nothing below it is or composes to a CJK letter.
const MAY_HOLD_CJK = /[\u1100-\uffff]/;

/** Whether `token` is made of the letters the CJK pair index holds, so its pairs can be looked up. */
export const isCjkWord = (token: string) => CJK_WORD.test(token);

/**
 * Every two adjacent CJK letters of `text`, each once and space-separated, or null when it has
 * none. Trigrams cannot find a two-character word, which is a common one in these scripts, so
 * the pair index holds these instead. Queries are NFC, so the text is read that way too.
 */
export const cjkSearchPairs = (text: string): string | null => {
  if (!MAY_HOLD_CJK.test(text)) return null;
  const seen = new Set<number>();
  const pairs: string[] = [];
  // The regex skips non-CJK text natively; only letters inside a run are read one by one.
  for (const [run] of text.normalize("NFC").matchAll(CJK_RUNS)) {
    for (let i = 1; i < run.length; i += 1) {
      const key = (run.charCodeAt(i - 1) << 16) | run.charCodeAt(i);
      if (!seen.has(key)) {
        seen.add(key);
        pairs.push(run.slice(i - 1, i + 1));
      }
    }
  }
  return pairs.length === 0 ? null : pairs.join(" ");
};

type TrigramSearchTable =
  | "orchestration_v2_message_search"
  | "orchestration_v2_archived_message_search"
  | "orchestration_v2_subagent_message_search";
type CjkSearchTable =
  | "orchestration_v2_message_cjk_search"
  | "orchestration_v2_archived_message_cjk_search"
  | "orchestration_v2_subagent_message_cjk_search";

const createTrigramSearchTriggers = Effect.fn("MessageSearchIndex.createTrigramTriggers")(
  function* (
    sql: SqlClient.SqlClient,
    table: TrigramSearchTable,
    excludedSql: (alias: string) => string,
    condition: (sql: SqlClient.SqlClient, row?: string) => unknown,
  ) {
    const tbl = sql.literal(table);
    const prefix = (name: string) => sql.literal(`${table}_${name}`);
    yield* sql`DROP TRIGGER IF EXISTS ${prefix("insert")}`;
    yield* sql`DROP TRIGGER IF EXISTS ${prefix("update")}`;
    yield* sql`DROP TRIGGER IF EXISTS ${prefix("delete")}`;
    yield* sql`DROP TRIGGER IF EXISTS ${prefix("thread_exclude")}`;
    yield* sql`DROP TRIGGER IF EXISTS ${prefix("thread_include")}`;
    const text = yield* indexedText(sql);
    yield* sql`
      CREATE TRIGGER ${prefix("insert")}
      AFTER INSERT ON orchestration_v2_projection_messages
      WHEN ${condition(sql, "new")}
      BEGIN
        INSERT INTO ${tbl} (rowid, text)
        SELECT new.rowid, ${text("new")}
        WHERE json_extract(new.payload_json, '$.text') IS NOT NULL;
      END
    `;
    // Streaming deltas rewrite the row many times a second; skip them until the
    // message settles. Upserts rewrite every column, so re-index only when what
    // the index stores changed; migration 81's backfill writes only search_text.
    // Deleting a rowid the index never held is a no-op.
    yield* sql`
      CREATE TRIGGER ${prefix("update")}
      AFTER UPDATE ON orchestration_v2_projection_messages
      WHEN (old.streaming = 0 OR new.streaming = 0)
        AND (
          old.streaming IS NOT new.streaming
          OR old.role IS NOT new.role
          OR NOT (json_valid(old.payload_json) AND json_valid(new.payload_json))
          OR ${text("old")} IS NOT ${text("new")}
          OR json_extract(old.payload_json, '$.createdBy')
            IS NOT json_extract(new.payload_json, '$.createdBy')
        )
      BEGIN
        DELETE FROM ${tbl} WHERE rowid = old.rowid AND old.streaming = 0;
        INSERT INTO ${tbl} (rowid, text)
        SELECT new.rowid, ${text("new")}
        WHERE ${condition(sql, "new")}
          AND json_extract(new.payload_json, '$.text') IS NOT NULL;
      END
    `;
    yield* sql`
      CREATE TRIGGER ${prefix("delete")}
      AFTER DELETE ON orchestration_v2_projection_messages
      WHEN old.streaming = 0
      BEGIN
        DELETE FROM ${tbl} WHERE rowid = old.rowid;
      END
    `;
    yield* sql`
      CREATE TRIGGER ${prefix("thread_exclude")}
      AFTER UPDATE ON orchestration_v2_projection_threads
      WHEN NOT (${sql.literal(excludedSql("old"))})
        AND (${sql.literal(excludedSql("new"))})
      BEGIN
        DELETE FROM ${tbl}
        WHERE rowid IN (
          SELECT messages.rowid
          FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = new.thread_id
            AND messages.streaming = 0
        );
      END
    `;
    yield* sql`
      CREATE TRIGGER ${prefix("thread_include")}
      AFTER UPDATE ON orchestration_v2_projection_threads
      WHEN (${sql.literal(excludedSql("old"))})
        AND NOT (${sql.literal(excludedSql("new"))})
      BEGIN
        DELETE FROM ${tbl}
        WHERE rowid IN (
          SELECT messages.rowid
          FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = new.thread_id
            AND messages.streaming = 0
        );
        INSERT INTO ${tbl} (rowid, text)
        SELECT messages.rowid, ${text("messages")}
        FROM orchestration_v2_projection_messages AS messages
        WHERE messages.thread_id = new.thread_id
          AND ${condition(sql, "messages")}
          AND json_extract(messages.payload_json, '$.text') IS NOT NULL;
      END
    `;
  },
);

export const createMessageSearchTriggers = Effect.fn("MessageSearchIndex.createTriggers")(
  function* (sql: SqlClient.SqlClient) {
    yield* createTrigramSearchTriggers(
      sql,
      "orchestration_v2_message_search",
      excludedThreadSql,
      indexedMessageCondition,
    );
  },
);

/** Keeps the archived trigram index aligned with archived searchable threads without affecting active candidate caps. */
export const createArchivedMessageSearchTriggers = Effect.fn(
  "MessageSearchIndex.createArchivedTriggers",
)(function* (sql: SqlClient.SqlClient) {
  yield* createTrigramSearchTriggers(
    sql,
    "orchestration_v2_archived_message_search",
    excludedArchivedThreadSql,
    indexedArchivedMessageCondition,
  );
});

/** Keeps the subagent trigram index aligned, so subagents never use up the other indexes' candidate caps. */
export const createSubagentMessageSearchTriggers = Effect.fn(
  "MessageSearchIndex.createSubagentTriggers",
)(function* (sql: SqlClient.SqlClient) {
  yield* createTrigramSearchTriggers(
    sql,
    "orchestration_v2_subagent_message_search",
    excludedSubagentThreadSql,
    indexedSubagentMessageCondition,
  );
});

const hasTable = (sql: SqlClient.SqlClient, name: string) =>
  sql`SELECT 1 FROM sqlite_master WHERE name = ${name}`.pipe(Effect.map((rows) => rows.length > 0));

const createCjkSearchTriggers = Effect.fn("MessageSearchIndex.createCjkTriggersFor")(function* (
  sql: SqlClient.SqlClient,
  table: CjkSearchTable,
  excludedSql: (alias: string) => string,
  condition: (sql: SqlClient.SqlClient, row?: string) => unknown,
) {
  const tbl = sql.literal(table);
  const prefix = (name: string) => sql.literal(`${table}_${name}`);
  yield* sql`DROP TRIGGER IF EXISTS ${prefix("insert")}`;
  yield* sql`DROP TRIGGER IF EXISTS ${prefix("update")}`;
  yield* sql`DROP TRIGGER IF EXISTS ${prefix("delete")}`;
  yield* sql`DROP TRIGGER IF EXISTS ${prefix("thread_exclude")}`;
  yield* sql`DROP TRIGGER IF EXISTS ${prefix("thread_include")}`;
  yield* sql`
    CREATE TRIGGER ${prefix("insert")}
    AFTER INSERT ON orchestration_v2_projection_messages
    WHEN new.cjk_bigrams IS NOT NULL AND ${condition(sql, "new")}
    BEGIN
      INSERT INTO ${tbl} (rowid, text)
      VALUES (new.rowid, new.cjk_bigrams);
    END
  `;
  yield* sql`
    CREATE TRIGGER ${prefix("update")}
    AFTER UPDATE ON orchestration_v2_projection_messages
    WHEN (old.cjk_bigrams IS NOT NULL OR new.cjk_bigrams IS NOT NULL)
      AND (
        old.cjk_bigrams IS NOT new.cjk_bigrams
        OR old.streaming IS NOT new.streaming
        OR old.role IS NOT new.role
        OR NOT (json_valid(old.payload_json) AND json_valid(new.payload_json))
        OR json_extract(old.payload_json, '$.createdBy')
          IS NOT json_extract(new.payload_json, '$.createdBy')
      )
    BEGIN
      DELETE FROM ${tbl}
      WHERE rowid = old.rowid AND old.cjk_bigrams IS NOT NULL;
      INSERT INTO ${tbl} (rowid, text)
      SELECT new.rowid, new.cjk_bigrams
      WHERE new.cjk_bigrams IS NOT NULL AND ${condition(sql, "new")};
    END
  `;
  yield* sql`
    CREATE TRIGGER ${prefix("delete")}
    AFTER DELETE ON orchestration_v2_projection_messages
    WHEN old.cjk_bigrams IS NOT NULL
    BEGIN
      DELETE FROM ${tbl} WHERE rowid = old.rowid;
    END
  `;
  yield* sql`
    CREATE TRIGGER ${prefix("thread_exclude")}
    AFTER UPDATE ON orchestration_v2_projection_threads
    WHEN NOT (${sql.literal(excludedSql("old"))})
      AND (${sql.literal(excludedSql("new"))})
    BEGIN
      DELETE FROM ${tbl}
      WHERE rowid IN (
        SELECT messages.rowid
        FROM orchestration_v2_projection_messages AS messages
        WHERE messages.thread_id = new.thread_id
          AND messages.cjk_bigrams IS NOT NULL
      );
    END
  `;
  yield* sql`
    CREATE TRIGGER ${prefix("thread_include")}
    AFTER UPDATE ON orchestration_v2_projection_threads
    WHEN (${sql.literal(excludedSql("old"))})
      AND NOT (${sql.literal(excludedSql("new"))})
    BEGIN
      DELETE FROM ${tbl}
      WHERE rowid IN (
        SELECT messages.rowid
        FROM orchestration_v2_projection_messages AS messages
        WHERE messages.thread_id = new.thread_id
          AND messages.cjk_bigrams IS NOT NULL
      );
      INSERT INTO ${tbl} (rowid, text)
      SELECT messages.rowid, messages.cjk_bigrams
      FROM orchestration_v2_projection_messages AS messages
      WHERE messages.thread_id = new.thread_id
        AND messages.cjk_bigrams IS NOT NULL
        AND ${condition(sql, "messages")};
    END
  `;
});

/**
 * Keeps the CJK pair index in step with settled messages' cjk_bigrams, under the same
 * conditions as the trigram index. Messages without CJK text never touch it.
 */
export const createMessageCjkSearchTriggers = Effect.fn("MessageSearchIndex.createCjkTriggers")(
  function* (sql: SqlClient.SqlClient) {
    yield* createCjkSearchTriggers(
      sql,
      "orchestration_v2_message_cjk_search",
      excludedThreadSql,
      indexedMessageCondition,
    );
  },
);

/** Keeps the archived CJK pair index aligned with archived searchable threads. */
export const createArchivedMessageCjkSearchTriggers = Effect.fn(
  "MessageSearchIndex.createArchivedCjkTriggers",
)(function* (sql: SqlClient.SqlClient) {
  yield* createCjkSearchTriggers(
    sql,
    "orchestration_v2_archived_message_cjk_search",
    excludedArchivedThreadSql,
    indexedArchivedMessageCondition,
  );
});

/** Keeps the subagent CJK pair index aligned with subagents' messages. */
export const createSubagentMessageCjkSearchTriggers = Effect.fn(
  "MessageSearchIndex.createSubagentCjkTriggers",
)(function* (sql: SqlClient.SqlClient) {
  yield* createCjkSearchTriggers(
    sql,
    "orchestration_v2_subagent_message_cjk_search",
    excludedSubagentThreadSql,
    indexedSubagentMessageCondition,
  );
});

/** Replaces the search triggers with their current definition, for each index that exists. */
export const recreateMessageSearchTriggers = Effect.fn("MessageSearchIndex.recreateTriggers")(
  function* (sql: SqlClient.SqlClient) {
    if (yield* hasTable(sql, "orchestration_v2_message_search")) {
      yield* createMessageSearchTriggers(sql);
    }
    if (yield* hasTable(sql, "orchestration_v2_message_cjk_search")) {
      yield* createMessageCjkSearchTriggers(sql);
    }
    if (yield* hasTable(sql, "orchestration_v2_archived_message_search")) {
      yield* createArchivedMessageSearchTriggers(sql);
    }
    if (yield* hasTable(sql, "orchestration_v2_archived_message_cjk_search")) {
      yield* createArchivedMessageCjkSearchTriggers(sql);
    }
    if (yield* hasTable(sql, "orchestration_v2_subagent_message_search")) {
      yield* createSubagentMessageSearchTriggers(sql);
    }
    if (yield* hasTable(sql, "orchestration_v2_subagent_message_cjk_search")) {
      yield* createSubagentMessageCjkSearchTriggers(sql);
    }
  },
);

const refillTrigramSearch = Effect.fn("MessageSearchIndex.refillTrigram")(function* (
  sql: SqlClient.SqlClient,
  table: TrigramSearchTable,
  condition: (sql: SqlClient.SqlClient) => ReturnType<typeof indexedMessageCondition>,
) {
  const index = sql.literal(table);
  const text = yield* indexedText(sql);
  yield* sql`INSERT INTO ${index} (${index}) VALUES ('delete-all')`;
  yield* sql`
    INSERT INTO ${index} (rowid, text)
    SELECT messages.rowid, ${text("messages")}
    FROM orchestration_v2_projection_messages AS messages
    WHERE ${condition(sql)}
      AND json_extract(messages.payload_json, '$.text') IS NOT NULL
  `;
});

const refillCjkSearch = Effect.fn("MessageSearchIndex.refillCjk")(function* (
  sql: SqlClient.SqlClient,
  table: CjkSearchTable,
  condition: (sql: SqlClient.SqlClient) => ReturnType<typeof indexedMessageCondition>,
) {
  const index = sql.literal(table);
  yield* sql`INSERT INTO ${index} (${index}) VALUES ('delete-all')`;
  yield* sql`
    INSERT INTO ${index} (rowid, text)
    SELECT messages.rowid, messages.cjk_bigrams
    FROM orchestration_v2_projection_messages AS messages
    WHERE messages.cjk_bigrams IS NOT NULL
      AND ${condition(sql)}
  `;
});

export const refillSubagentMessageSearch = (sql: SqlClient.SqlClient) =>
  refillTrigramSearch(
    sql,
    "orchestration_v2_subagent_message_search",
    indexedSubagentMessageCondition,
  );

export const refillSubagentMessageCjkSearch = (sql: SqlClient.SqlClient) =>
  refillCjkSearch(
    sql,
    "orchestration_v2_subagent_message_cjk_search",
    indexedSubagentMessageCondition,
  );

/**
 * Refills the search indexes from the messages table. They are keyed by
 * message rowid, so anything that may renumber or copy rows (VACUUM, a dev
 * database copy) rebuilds them instead of trusting them. Databases from before
 * the migration that adds one, or on an SQLite without FTS5 support for it, lack it.
 */
export const rebuildMessageSearch = Effect.fn("MessageSearchIndex.rebuild")(function* (
  sql: SqlClient.SqlClient,
) {
  // One transaction: an interrupt between clear and refill would leave an
  // empty index that nothing repairs, since search only checks the table exists.
  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const [table, condition] of [
        ["orchestration_v2_message_search", indexedMessageCondition],
        ["orchestration_v2_archived_message_search", indexedArchivedMessageCondition],
        ["orchestration_v2_subagent_message_search", indexedSubagentMessageCondition],
      ] as const) {
        if (yield* hasTable(sql, table)) yield* refillTrigramSearch(sql, table, condition);
      }
      for (const [table, condition] of [
        ["orchestration_v2_message_cjk_search", indexedMessageCondition],
        ["orchestration_v2_archived_message_cjk_search", indexedArchivedMessageCondition],
        ["orchestration_v2_subagent_message_cjk_search", indexedSubagentMessageCondition],
      ] as const) {
        if (yield* hasTable(sql, table)) yield* refillCjkSearch(sql, table, condition);
      }
    }),
  );
});
