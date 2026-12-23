import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import {
  markdownLinkDestinationScanner,
  maskMultilineCodeSpans,
  visitMarkdownLines,
} from "@t3tools/shared/markdownLinks";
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

const excludedThreadSql = (alias: string) => `
  ${alias}.deleted_at IS NOT NULL
  OR ${alias}.archived_at IS NOT NULL
  OR (
    json_valid(${alias}.payload_json) IS 1
    AND (
      json_extract(${alias}.payload_json, '$.lineage.relationshipToParent') IS 'subagent'
      OR json_extract(${alias}.payload_json, '$.lineage.sideChat') IS 1
      OR json_extract(${alias}.payload_json, '$.lineage.workflowStep') IS 1
      OR json_type(${alias}.payload_json, '$.delegatedFrom') IS 'object'
      OR json_extract(${alias}.payload_json, '$.handoff.state') IS 'departed'
    )
  )
`;

/** Threads eligible for thread search (not archived, deleted, delegated, subagent, side chat, workflow step, or departed). */
export const searchableThreadCondition = (sql: SqlClient.SqlClient, alias = "threads") =>
  sql.literal(`(
  ${alias}.deleted_at IS NULL
  AND ${alias}.archived_at IS NULL
  AND (CASE WHEN json_valid(${alias}.payload_json) THEN json_extract(${alias}.payload_json, '$.lineage.relationshipToParent') END) IS NOT 'subagent'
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

/**
 * Exclude attachment placeholders, generated notices, and non-searchable threads
 * (subagents, remote delegates, side chats, workflow steps, departed moves, archived, deleted).
 * Migration triggers, backfill, rebuild and scans share this predicate; `row` may be `new`.
 */
export const indexedMessageCondition = (sql: SqlClient.SqlClient, row = "messages") =>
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
      AND (${excludedThreadSql("excluded_threads")})
  )
`)}
  AND ${nonPlaceholderMessageCondition(sql, row)}
`;

// Curly apostrophes straight, as search folds a query, since iOS keyboards
// type "’" and others type "'".
const foldApostrophes = (text: string) => `replace(replace(${text}, '’', ''''), '‘', '''')`;

const readableText = (row: string) =>
  `COALESCE(${row}.search_text, json_extract(${row}.payload_json, '$.text'))`;

// A file mention stores `__init__.py` as `[\_\_init\_\_.py](...)`; the index
// holds the label as it reads, so search can find the name as typed. As CommonMark allows, a label
// may hold balanced brackets or nested images, an address balanced or escaped parentheses, or spaces
// inside <...> (as file citations and image embeds write it), and either address may carry a "title".
const ESCAPE = /\\([!-/:-@[-`{-~])|&#9([13]);/y;
const DRIVE_PATH = /(?<!\w)[A-Za-z]:[\\/]\S*/y;
const HTML_ANCHOR_HINT = /<\/?a(?=[\s/>])/i;
const HTML_ATTR_NAME_START = /[A-Za-z_:]/;
const HTML_ATTR_NAME_CHAR = /[A-Za-z0-9_.:-]/;

type HtmlAnchorTag =
  | { readonly kind: "close"; readonly end: number; readonly multiline: boolean }
  | {
      readonly kind: "open";
      readonly end: number;
      readonly bare: boolean;
      readonly multiline: boolean;
    };

const isBlankLineAfterNewline = (text: string, afterNewline: number) => {
  let pos = afterNewline;
  while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) pos += 1;
  return pos >= text.length || text[pos] === "\n" || text[pos] === "\r";
};

// Matches inline HTML `<a>` and `</a>` tags as rendered in assistant messages, without crossing a blank line.
const scanHtmlAnchorTag = (text: string, start: number): HtmlAnchorTag | null => {
  const next = text[start + 1];
  let multiline = false;
  const skipWs = (from: number) => {
    let pos = from;
    while (pos < text.length) {
      const ch = text[pos]!;
      if (ch === " " || ch === "\t" || ch === "\f") {
        pos += 1;
        continue;
      }
      if (ch === "\n" || ch === "\r") {
        const after = ch === "\r" && text[pos + 1] === "\n" ? pos + 2 : pos + 1;
        if (isBlankLineAfterNewline(text, after)) return -1;
        multiline = true;
        pos = after;
        continue;
      }
      break;
    }
    return pos;
  };

  if (next === "/") {
    const tag = text[start + 2];
    if (tag !== "a" && tag !== "A") return null;
    const pos = skipWs(start + 3);
    if (pos === -1 || text[pos] !== ">") return null;
    return { kind: "close", end: pos + 1, multiline };
  }

  if (next !== "a" && next !== "A") return null;
  let pos = start + 2;
  const boundary = text[pos];
  if (
    boundary !== ">" &&
    boundary !== "/" &&
    boundary !== " " &&
    boundary !== "\t" &&
    boundary !== "\f" &&
    boundary !== "\n" &&
    boundary !== "\r"
  ) {
    return null;
  }

  let hasAttributes = false;
  while (pos < text.length) {
    const wsStart = pos;
    pos = skipWs(pos);
    if (pos === -1 || pos >= text.length) return null;
    const ch = text[pos]!;
    if (ch === ">") {
      return { kind: "open", end: pos + 1, bare: !hasAttributes, multiline };
    }
    if (ch === "/" && text[pos + 1] === ">") {
      return { kind: "open", end: pos + 2, bare: !hasAttributes, multiline };
    }
    if (pos === wsStart || !HTML_ATTR_NAME_START.test(ch)) return null;
    pos += 1;
    while (pos < text.length && HTML_ATTR_NAME_CHAR.test(text[pos]!)) pos += 1;
    hasAttributes = true;
    const afterName = pos;
    const eqPos = skipWs(pos);
    if (eqPos === -1) return null;
    if (text[eqPos] !== "=") {
      pos = afterName;
      continue;
    }
    pos = skipWs(eqPos + 1);
    if (pos === -1 || pos >= text.length) return null;
    const quote = text[pos]!;
    if (quote === '"' || quote === "'") {
      pos += 1;
      while (pos < text.length && text[pos] !== quote) {
        const qch = text[pos]!;
        if (qch === "\n" || qch === "\r") {
          const after = qch === "\r" && text[pos + 1] === "\n" ? pos + 2 : pos + 1;
          if (isBlankLineAfterNewline(text, after)) return null;
          multiline = true;
          pos = after;
          continue;
        }
        pos += 1;
      }
      if (text[pos] !== quote) return null;
      pos += 1;
    } else {
      const valueStart = pos;
      while (pos < text.length) {
        const vch = text[pos]!;
        if (
          vch === " " ||
          vch === "\t" ||
          vch === "\f" ||
          vch === "\n" ||
          vch === "\r" ||
          vch === '"' ||
          vch === "'" ||
          vch === "=" ||
          vch === "<" ||
          vch === ">" ||
          vch === "`"
        ) {
          break;
        }
        pos += 1;
      }
      if (pos === valueStart) return null;
    }
  }
  return null;
};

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

const decodeSearchText = (base: string, parseRawHtml = false) => {
  if (
    !base.includes("\\") &&
    !base.includes("&#9") &&
    (!base.includes("[") || !base.includes("](")) &&
    (!parseRawHtml || !HTML_ANCHOR_HINT.test(base))
  ) {
    return { plain: base, stored: null };
  }

  // Quoted passages and comments are plain text, even when they contain Markdown escapes.
  const literals = new Map<number, { end: number; replacement?: string }>();
  for (const { start, end, citation } of collectAssistantCitations(base)) {
    const comment = citation.comment === undefined ? "" : `\nComment: ${citation.comment}`;
    literals.set(start, { end, replacement: citation.text + comment });
  }
  if (/ {4}|\t|```|~~~/.test(base)) {
    visitMarkdownLines(base.replace(/\r(?!\n)/g, "\n"), (line, start, code) => {
      if (code) literals.set(start, { end: start + line.length });
    });
  }
  const htmlSource =
    parseRawHtml && base.includes("`") && /[\r\n]/.test(base)
      ? maskMultilineCodeSpans(base.replace(/\r(?!\n)/g, "\n"))
      : base;

  // Scan raw Markdown for delimiters. Decode only the prose we emit so escapes in
  // code stay literal and decoded brackets never become link syntax.
  const tokens: string[] = [];
  const stack: Array<{ open: "[" | "!["; tokenIndex: number; active: boolean }> = [];
  const activeLinks: Array<{ active: boolean }> = [];
  const htmlAnchors: Array<{ readonly tokenIndex: number; readonly nested: boolean } | null> = [];
  const backtickCursors = new Map<number, number>();
  let lineBackticks: Map<number, number[]> | null = null;
  let scanDestination: ReturnType<typeof markdownLinkDestinationScanner> | undefined;
  let nextLf = -2;
  let nextCr = -2;
  let changed = false;
  let driveEnd = 0;
  let sliceStart = 0;

  const flushRaw = (end: number) => {
    if (end > sliceStart) tokens.push(base.slice(sliceStart, end));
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
    const literal = literals.get(i);
    if (literal) {
      if (literal.replacement !== undefined) {
        flushRaw(i);
        tokens.push(literal.replacement);
        changed = true;
        sliceStart = literal.end;
      }
      i = literal.end;
      continue;
    }
    // Keep drive paths intact across brackets, as in C:\logs[old]\.t3.
    if (ch === ":" && i > 0 && i >= driveEnd) {
      DRIVE_PATH.lastIndex = i - 1;
      if (DRIVE_PATH.test(base)) driveEnd = DRIVE_PATH.lastIndex;
    }
    if ((ch === "\\" && i >= driveEnd) || ch === "&") {
      ESCAPE.lastIndex = i;
      const escape = ESCAPE.exec(base);
      if (escape) {
        flushRaw(i);
        tokens.push(escape[1] ?? (escape[2] === "1" ? "[" : "]"));
        changed = true;
        i = ESCAPE.lastIndex;
        sliceStart = i;
        continue;
      }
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
        tokens.push(base.slice(i, closeEnd));
        i = closeEnd;
        sliceStart = i;
        continue;
      }
      i = openEnd;
      continue;
    }
    if (parseRawHtml && htmlSource[i] === "<") {
      const tag = scanHtmlAnchorTag(base, i);
      if (tag !== null) {
        flushRaw(i);
        if (tag.kind === "open") {
          if (tag.bare) {
            const nested = htmlAnchors.at(-1) === null;
            htmlAnchors.push({ tokenIndex: tokens.length, nested });
            tokens.push(base.slice(i, tag.end));
          } else {
            const outer = htmlAnchors.lastIndexOf(null);
            if (outer >= 0) htmlAnchors.splice(outer);
            htmlAnchors.push(null);
            changed = true;
          }
        } else {
          const anchor = htmlAnchors.pop();
          if (anchor) {
            tokens[anchor.tokenIndex] = "";
            if (anchor.nested) htmlAnchors.pop();
          }
          changed = true;
        }
        if (tag.multiline) {
          stack.length = 0;
          activeLinks.length = 0;
          lineBackticks = null;
          backtickCursors.clear();
        }
        i = tag.end;
        sliceStart = i;
        continue;
      }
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
      tokens.push(open);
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
        tokens[frame.tokenIndex] = "";
        if (frame.open === "[") {
          for (const ancestor of activeLinks) ancestor.active = false;
          activeLinks.length = 0;
          if (parseRawHtml) {
            const outer = htmlAnchors.lastIndexOf(null);
            if (outer >= 0) htmlAnchors.splice(outer);
          }
        }
        i = destination.end;
        sliceStart = i;
        continue;
      }
      tokens.push("]");
      i += 1;
      sliceStart = i;
      continue;
    }
    i += 1;
  }

  flushRaw(base.length);
  const plain = tokens.join("");
  return { plain, stored: changed ? plain : null };
};

/**
 * What search_text holds for a message: its text as it reads, a quote's
 * percent-encoded link replaced by its words and comment. NULL when that is
 * the stored text, so most messages store nothing extra.
 */
export const readableSearchText = (text: string, role?: string) =>
  decodeSearchText(text, role === "assistant").stored;

/** A message's text as it reads, for thread search. */
export const plainSearchText = (text: string, role?: string) =>
  decodeSearchText(text, role === "assistant").plain;

/** What the index stores for a message, so a scan matches the folded query as the index does. */
const foldedMessageSearchText = (sql: SqlClient.SqlClient, row = "messages") =>
  sql.literal(foldApostrophes(readableText(row)));

/**
 * The folded text without the separate accents the index drops, so a scan's substring
 * filters read "resume" in "re\u0301sume\u0301" as the index does.
 */
export const unaccentedMessageSearchText = (sql: SqlClient.SqlClient) => {
  const text = foldApostrophes(readableText("messages"));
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

const dropMessageSearchTriggers = Effect.fn("MessageSearchIndex.dropTriggers")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_insert`;
  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_update`;
  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_delete`;
  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_thread_exclude`;
  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_thread_include`;
});

export const createMessageSearchTriggers = Effect.fn("MessageSearchIndex.createTriggers")(
  function* (sql: SqlClient.SqlClient) {
    yield* dropMessageSearchTriggers(sql);
    const text = yield* indexedText(sql);
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_search_insert
      AFTER INSERT ON orchestration_v2_projection_messages
      WHEN ${indexedMessageCondition(sql, "new")}
      BEGIN
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT new.rowid, ${text("new")}
        WHERE json_extract(new.payload_json, '$.text') IS NOT NULL;
      END
    `;
    // Streaming deltas rewrite the row many times a second; skip them until the
    // message settles. Upserts rewrite every column, so re-index only when what
    // the index stores changed; migration 81's backfill writes only search_text.
    // Deleting a rowid the index never held is a no-op.
    yield* sql`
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
        )
      BEGIN
        DELETE FROM orchestration_v2_message_search WHERE rowid = old.rowid AND old.streaming = 0;
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT new.rowid, ${text("new")}
        WHERE ${indexedMessageCondition(sql, "new")}
          AND json_extract(new.payload_json, '$.text') IS NOT NULL;
      END
    `;
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_search_delete
      AFTER DELETE ON orchestration_v2_projection_messages
      WHEN old.streaming = 0
      BEGIN
        DELETE FROM orchestration_v2_message_search WHERE rowid = old.rowid;
      END
    `;
    // Keep archived, deleted, and departed threads out of FTS5 so they never eat the candidate cap.
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_search_thread_exclude
      AFTER UPDATE OF deleted_at, archived_at, payload_json ON orchestration_v2_projection_threads
      WHEN NOT (${sql.literal(excludedThreadSql("old"))})
        AND (${sql.literal(excludedThreadSql("new"))})
      BEGIN
        DELETE FROM orchestration_v2_message_search
        WHERE rowid IN (
          SELECT messages.rowid
          FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = new.thread_id
            AND messages.streaming = 0
        );
      END
    `;
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_search_thread_include
      AFTER UPDATE OF deleted_at, archived_at, payload_json ON orchestration_v2_projection_threads
      WHEN (${sql.literal(excludedThreadSql("old"))})
        AND NOT (${sql.literal(excludedThreadSql("new"))})
      BEGIN
        DELETE FROM orchestration_v2_message_search
        WHERE rowid IN (
          SELECT messages.rowid
          FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = new.thread_id
            AND messages.streaming = 0
        );
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT messages.rowid, ${text("messages")}
        FROM orchestration_v2_projection_messages AS messages
        WHERE messages.thread_id = new.thread_id
          AND ${indexedMessageCondition(sql, "messages")}
          AND json_extract(messages.payload_json, '$.text') IS NOT NULL;
      END
    `;
  },
);

const hasTable = (sql: SqlClient.SqlClient, name: string) =>
  sql`SELECT 1 FROM sqlite_master WHERE name = ${name}`.pipe(Effect.map((rows) => rows.length > 0));

/**
 * Keeps the CJK pair index in step with settled messages' cjk_bigrams, under the same
 * conditions as the trigram index. Messages without CJK text never touch it.
 */
export const createMessageCjkSearchTriggers = Effect.fn("MessageSearchIndex.createCjkTriggers")(
  function* (sql: SqlClient.SqlClient) {
    yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_cjk_search_insert`;
    yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_cjk_search_update`;
    yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_cjk_search_delete`;
    yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_cjk_search_thread_exclude`;
    yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_cjk_search_thread_include`;
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_cjk_search_insert
      AFTER INSERT ON orchestration_v2_projection_messages
      WHEN new.cjk_bigrams IS NOT NULL AND ${indexedMessageCondition(sql, "new")}
      BEGIN
        INSERT INTO orchestration_v2_message_cjk_search (rowid, text)
        VALUES (new.rowid, new.cjk_bigrams);
      END
    `;
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_cjk_search_update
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
        DELETE FROM orchestration_v2_message_cjk_search
        WHERE rowid = old.rowid AND old.cjk_bigrams IS NOT NULL;
        INSERT INTO orchestration_v2_message_cjk_search (rowid, text)
        SELECT new.rowid, new.cjk_bigrams
        WHERE new.cjk_bigrams IS NOT NULL AND ${indexedMessageCondition(sql, "new")};
      END
    `;
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_cjk_search_delete
      AFTER DELETE ON orchestration_v2_projection_messages
      WHEN old.cjk_bigrams IS NOT NULL
      BEGIN
        DELETE FROM orchestration_v2_message_cjk_search WHERE rowid = old.rowid;
      END
    `;
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_cjk_search_thread_exclude
      AFTER UPDATE OF deleted_at, archived_at, payload_json ON orchestration_v2_projection_threads
      WHEN NOT (${sql.literal(excludedThreadSql("old"))})
        AND (${sql.literal(excludedThreadSql("new"))})
      BEGIN
        DELETE FROM orchestration_v2_message_cjk_search
        WHERE rowid IN (
          SELECT messages.rowid
          FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = new.thread_id
            AND messages.cjk_bigrams IS NOT NULL
        );
      END
    `;
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_cjk_search_thread_include
      AFTER UPDATE OF deleted_at, archived_at, payload_json ON orchestration_v2_projection_threads
      WHEN (${sql.literal(excludedThreadSql("old"))})
        AND NOT (${sql.literal(excludedThreadSql("new"))})
      BEGIN
        DELETE FROM orchestration_v2_message_cjk_search
        WHERE rowid IN (
          SELECT messages.rowid
          FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = new.thread_id
            AND messages.cjk_bigrams IS NOT NULL
        );
        INSERT INTO orchestration_v2_message_cjk_search (rowid, text)
        SELECT messages.rowid, messages.cjk_bigrams
        FROM orchestration_v2_projection_messages AS messages
        WHERE messages.thread_id = new.thread_id
          AND messages.cjk_bigrams IS NOT NULL
          AND ${indexedMessageCondition(sql, "messages")};
      END
    `;
  },
);

/** Replaces the search triggers with their current definition, for each index that exists. */
export const recreateMessageSearchTriggers = Effect.fn("MessageSearchIndex.recreateTriggers")(
  function* (sql: SqlClient.SqlClient) {
    if (yield* hasTable(sql, "orchestration_v2_message_search")) {
      yield* createMessageSearchTriggers(sql);
    }
    if (yield* hasTable(sql, "orchestration_v2_message_cjk_search")) {
      yield* createMessageCjkSearchTriggers(sql);
    }
  },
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
  const text = (yield* hasTable(sql, "orchestration_v2_message_search"))
    ? yield* indexedText(sql)
    : null;
  const hasCjkIndex = yield* hasTable(sql, "orchestration_v2_message_cjk_search");
  // One transaction: an interrupt between clear and refill would leave an
  // empty index that nothing repairs, since search only checks the table exists.
  yield* sql.withTransaction(
    Effect.gen(function* () {
      if (text !== null) {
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
      }
      if (hasCjkIndex) {
        yield* sql`
          INSERT INTO orchestration_v2_message_cjk_search (orchestration_v2_message_cjk_search)
          VALUES ('delete-all')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_message_cjk_search (rowid, text)
          SELECT messages.rowid, messages.cjk_bigrams
          FROM orchestration_v2_projection_messages AS messages
          WHERE messages.cjk_bigrams IS NOT NULL
            AND ${indexedMessageCondition(sql)}
        `;
      }
    }),
  );
});
