import { conversationEvidenceText } from "@t3tools/provider-core/server/conversationEvidence";
import {
  messageEvidenceDigestInput,
  messageProvenance,
} from "@t3tools/provider-core/server/messageProvenance";
import { graphemeSegmenter } from "../utils/graphemePrefix.ts";

import {
  IsoDateTime,
  MessageId,
  ThreadSearchCursor,
  OrchestrationThreadSearchSource,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ThreadOpens,
  OrchestrationV2MessageProvenance,
  ThreadLinkedPullRequest,
  ThreadIssueLink,
  ThreadPullRequestLink,
  type OrchestrationSearchThreadsInput,
  type OrchestrationSearchThreadsResult,
  type OrchestrationV2SearchThreadsInput,
  type OrchestrationV2SearchThreadsResult,
  type OrchestrationV2ThreadShellSnapshot,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  EXACT_PHRASE_GAP,
  PHRASE_WORD_ACCENTS,
  messageSearchTokens,
  foldSearchQuery,
  rankMessageMatches,
  rankSearchItems,
  messageMatcher,
  scoreThreadSearch,
  type ThreadSearchSubject,
} from "@t3tools/shared/paletteSearch";
import { threadSearchPullRequests } from "@t3tools/shared/threadPullRequests";
import {
  unaccentedMessageSearchText,
  indexedMessageCondition,
  nonPlaceholderMessageCondition,
  plainSearchText,
  searchableThreadCondition,
} from "./messageSearchIndex.ts";
import { loadOlderSettledThreadsPage } from "./ShellStream.ts";
import { withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";

// When the user last wrote in the thread aliased `threads`, as the clients
// rank recency; agent notices and scheduled task prompts in the user role do not count.
const latestUserMessageAt = (sql: SqlClient.SqlClient) => sql`(
  SELECT messages.updated_at
  FROM orchestration_v2_projection_messages AS messages
  WHERE messages.thread_id = threads.thread_id
    AND messages.role = 'user'
    AND COALESCE(json_extract(messages.payload_json, '$.createdBy'), 'user') = 'user'
    AND json_extract(messages.payload_json, '$.scheduledTaskId') IS NULL
  ORDER BY messages.updated_at DESC, messages.message_id DESC
  LIMIT 1
)`;

const hasAnyUserRoleMessage = (sql: SqlClient.SqlClient) => sql`EXISTS (
  SELECT 1
  FROM orchestration_v2_projection_messages AS messages
  WHERE messages.thread_id = threads.thread_id
    AND messages.role = 'user'
)`;

export class ThreadSearchError extends Schema.TaggedError<ThreadSearchError>()(
  "ThreadSearchError",
  {
    operation: Schema.Literals(["query", "decode", "cursor"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Thread search ${this.operation} failed.`;
  }
}

// Token lists bind as JSON arrays, so any number of them is one parameter.
const ExactSearchRequest = Schema.Struct({
  phrase: Schema.String,
  terms: Schema.fromJsonString(Schema.Array(Schema.String)),
  limit: Schema.Int,
  projectId: Schema.NullOr(ProjectId),
  includeArchived: Schema.Boolean,
  cursor: Schema.NullOr(ThreadSearchCursor),
});
const MessageProvenancePayload = Schema.fromJsonString(
  Schema.Struct({
    ...OrchestrationV2MessageProvenance.fields,
    notification: Schema.optional(Schema.Unknown),
    delegatedCompletion: Schema.optional(Schema.Unknown),
    scheduledTaskId: Schema.optional(Schema.Unknown),
  }),
);
const ExactSearchRow = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  source: OrchestrationThreadSearchSource,
  messageId: MessageId,
  updatedAt: IsoDateTime,
  archived: Schema.Number,
  rank: Schema.Literals([0, 1, 2, 3]),
  matchText: Schema.String,
  provenance: MessageProvenancePayload,
  messageCreatedAt: Schema.NullOr(IsoDateTime),
});

function escapeLikePattern(value: string): string {
  return value.replaceAll("!", "!!").replaceAll("%", "!%").replaceAll("_", "!_");
}

function exactSearchTerms(query: string): ReadonlyArray<string> {
  const terms = Array.from(query.matchAll(/"([^"]+)"|(\S+)/g), (match) =>
    (match[1] ?? match[2] ?? "").trim(),
  ).filter((term) => term.length > 0);
  return [...new Set(terms)];
}

function foldAsciiCase(value: string): string {
  return value.replace(/[A-Z]/g, (character) => character.toLowerCase());
}

function buildExactSearchSnippet(text: string, query: string): string {
  const normalizedText = conversationEvidenceText(text).replace(/\s+/g, " ").trim();
  if (normalizedText.length <= 240) {
    return normalizedText;
  }
  const folded = foldAsciiCase(normalizedText);
  const phraseIndex = folded.indexOf(foldAsciiCase(query.replace(/\s+/g, " ").trim()));
  const termIndexes = exactSearchTerms(query)
    .map((term) => folded.indexOf(foldAsciiCase(term)))
    .filter((index) => index !== -1);
  const matchIndex =
    phraseIndex !== -1 ? phraseIndex : termIndexes.length === 0 ? 0 : Math.min(...termIndexes);
  const bodyLength = 236;
  const idealStart = Math.max(0, matchIndex - 72);
  const start = Math.min(idealStart, normalizedText.length - bodyLength);
  const end = Math.min(normalizedText.length, start + bodyLength);
  return `${start > 0 ? "…" : ""}${normalizedText.slice(start, end)}${
    end < normalizedText.length ? "…" : ""
  }`;
}

const TokenList = Schema.fromJsonString(Schema.Array(Schema.String));
const SearchRequest = Schema.Struct({
  /** The FTS5 query, or null to scan messages instead. */
  match: Schema.NullOr(Schema.String),
  /** Tokens every hit must contain, as typed or as their GLOB folding case and Latin accents. */
  substrings: Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        token: Schema.String,
        accentInsensitive: Schema.String,
        needsGlob: Schema.Boolean,
      }),
    ),
  ),
  /** For each short word outside ASCII and folded Latin letters, the spellings a hit must contain one of. */
  shortSpellings: Schema.fromJsonString(Schema.Array(Schema.Array(Schema.String))),
  /** How many of the newest hits to read. */
  hitLimit: Schema.Number,
  projectIds: Schema.NullOr(TokenList),
  /** Threads the caller already lists, left out before the hit limit. */
  excludedThreadIds: TokenList,
});
const SearchRow = Schema.Struct({
  messageId: MessageId,
  threadId: ThreadId,
  projectId: ProjectId,
  source: OrchestrationThreadSearchSource,
  text: Schema.String,
  provenance: MessageProvenancePayload,
  hasSearchText: Schema.Number,
  messageCreatedAt: Schema.NullOr(IsoDateTime),
});

const ThreadOpensRow = Schema.Struct({
  threadId: ThreadId,
  opens: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  latestUserMessageAt: Schema.NullOr(IsoDateTime),
  hasAnyUserRoleMessage: Schema.Number,
  createdBy: Schema.NullOr(Schema.String),
  settledOverride: Schema.NullOr(Schema.String),
  pinnedAt: Schema.NullOr(Schema.String),
});
const decodeThreadOpens = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ThreadOpens),
);

const SNIPPET_LENGTH = 240;
// The newest hits read per query. A common word stops here instead of reading
// every message, so time stays flat as history grows.
const MESSAGE_HIT_LIMIT = 2000;
// How many of the newest index hits the filters may pass over to fill that
// limit: a rare short word or hidden threads would otherwise read every hit.
const MESSAGE_CANDIDATE_LIMIT = 10_000;
// Without the index, how many of the newest messages a search scans.
const MESSAGE_SCAN_LIMIT = 20_000;
const NON_ASCII = /[\u0080-\uffff]/;

/** SQLite's lower() folds ASCII only, so a short word is checked as each spelling it can match. */
function shortTokenSpellings(token: string): ReadonlyArray<string> {
  const chars = Array.from(token);
  const forms = (char: string, index: number) => {
    // messageMatcher folds ς into σ. ς only ends a word, and a short word must start
    // one, so only a last letter after the first gains ς; elsewhere it matches mid-word.
    if (char === "σ" || char === "ς") {
      return index > 0 && index === chars.length - 1 ? ["σ", "ς", "Σ"] : [char, "Σ"];
    }
    const plain = char.normalize("NFD").replace(/\p{M}/gu, "");
    // A plain letter also matches its accented forms, as Turkish "İ" for "i".
    const accented = /^[a-z]$/.test(char) ? (accentedForms.get(char) ?? []) : [];
    return [char, char.toUpperCase(), plain, plain.toUpperCase(), ...accented];
  };
  const spellings = chars.reduce<ReadonlyArray<string>>(
    (prefixes, char, index) =>
      prefixes.flatMap((prefix) => forms(char, index).map((form) => prefix + form)),
    [""],
  );
  // Lowercasing "İ" splits it into "i\u0307", so include NFC forms to match precomposed "İ".
  return [...new Set(spellings.flatMap((spelling) => [spelling, spelling.normalize("NFC")]))];
}

// Latin-1 Supplement and Extended-A/B/Additional letters that fold to ASCII,
// including Romanian and Vietnamese letters SQLite's lower() leaves alone.
const accentedForms = Map.groupBy(
  [
    ...Array.from({ length: 0x250 - 0xc0 }, (_, offset) => String.fromCharCode(0xc0 + offset)),
    ...Array.from({ length: 0x1f00 - 0x1e00 }, (_, offset) => String.fromCharCode(0x1e00 + offset)),
  ].filter((char) => /^[a-z]$/.test(foldSearchQuery(char))),
  (char) => foldSearchQuery(char),
);
const ACCENTED_LATIN = new Set([...accentedForms.values()].flat());
const isLatinSubstringToken = (token: string) =>
  Array.from(token).every((char) => !NON_ASCII.test(char) || ACCENTED_LATIN.has(char));
// For ASCII tokens, only text that may hold an accented letter (by UTF-8
// lead byte) needs the GLOB: lower() already folds ASCII case.
const MESSAGE_HOLDS_ACCENTED_LATIN = [
  ...new Set(Array.from(ACCENTED_LATIN, (char) => Buffer.from(char).toString("hex", 0, 1))),
]
  .map((lead) => `instr(CAST(message.text AS BLOB), x'${lead}') > 0`)
  .join(" OR ");

/** A GLOB pattern for `token` anywhere, in any case and with or without Latin accents. */
function accentInsensitiveGlob(token: string): string {
  const pattern = Array.from(token, (char) => {
    const letter = foldSearchQuery(char);
    if (/^[a-z]$/.test(letter)) {
      return `[${letter}${letter.toUpperCase()}${accentedForms.get(letter)?.join("") ?? ""}]`;
    }
    if (char === "σ" || char === "ς") return "[σςΣ]";
    const upper = char.toUpperCase();
    if (upper !== char && upper.length === char.length) return `[${char}${upper}]`;
    return /[*?[]/.test(char) ? `[${char}]` : char;
  });
  return `*${pattern.join("")}*`;
}

/**
 * The SQL inputs for a message search, or null when the query has no token
 * long enough to search. Tokens of three or more characters go to the
 * trigram index as quoted phrases; shorter ones, and every token when the
 * index cannot serve the query, are checked as substrings of the hits.
 */
function buildMessageSearch(
  query: string,
  hasIndex: boolean,
): Omit<typeof SearchRequest.Type, "projectIds" | "excludedThreadIds"> | null {
  const { long, short, words, exact } = messageSearchTokens(query);
  if (long.length === 0) return null;
  // Two-character CJK words are too short for trigrams.
  const indexed = hasIndex && long.every((token) => Array.from(token).length >= 3);
  const narrowing = short.filter(isLatinSubstringToken);
  const phrases = long.map((token) => `"${token.replaceAll('"', '""')}"`).join(" ");
  // An exact query's words sit together, so the index reads only hits that hold them that
  // close. The distance covers the widest phrase the matcher accepts, so it never drops a match.
  const near =
    exact && long.length > 1
      ? words.join(" ").length + (words.length - 1) * (EXACT_PHRASE_GAP + PHRASE_WORD_ACCENTS)
      : null;
  return {
    match: !indexed ? null : near === null ? phrases : `NEAR(${phrases}, ${near})`,
    // The matcher drops most hits that hold a phrase's words but not together, so a
    // phrase reads every candidate: the newest ones would otherwise hide an older match.
    hitLimit: exact && words.length > 1 ? MESSAGE_CANDIDATE_LIMIT : MESSAGE_HIT_LIMIT,
    substrings: (indexed ? narrowing : [...long, ...narrowing]).map((token) => ({
      token,
      accentInsensitive: accentInsensitiveGlob(token),
      needsGlob: Array.from(token).some(
        (char) => ACCENTED_LATIN.has(char) || (NON_ASCII.test(char) && char.toUpperCase() !== char),
      ),
    })),
    shortSpellings: short.filter((token) => !isLatinSubstringToken(token)).map(shortTokenSpellings),
  };
}

// Result rows show one line, so the match must sit near the start to be seen.
const SNIPPET_LEAD = 24;
const SNIPPET_MARKS = /`+|\*\*|\n[^\S\n]*\n/g;

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
// Marks, joiners, presentation selectors and skin tones draw on the character before them.
const ATTACHED = /^[\p{Mark}\p{Emoji_Modifier}\u200d]/u;

// ASCII, the Katakana block, and basic Han break between one another, except for CRLF.
const isSimpleGrapheme = (code: number) =>
  code < 0x80 || (code >= 0x30a0 && code <= 0x30ff) || (code >= 0x4e00 && code <= 0x9fff);

function hasSimpleGraphemesAround(text: string, index: number): boolean {
  return isSimpleGrapheme(text.charCodeAt(index - 1)) && isSimpleGrapheme(text.charCodeAt(index));
}

/**
 * `text` from `start` to `end` without the bold and code marks a thread hides. Stars that are
 * not a bold pair stay: inside a code span, with a space on the wrong side, or unpaired.
 * Marks pair over the whole paragraphs around the range, because the excerpt can hold only
 * one end of a span.
 */
function sliceWithoutMarks(text: string, start: number, end: number): string {
  // A missed blank line only widens the context; the scan below finds every paragraph break.
  const from = Math.max(0, text.lastIndexOf("\n\n", start), text.lastIndexOf("\n\r\n", start));
  const breaks = [text.indexOf("\n\n", end - 1), text.indexOf("\n\r\n", end - 1)];
  const to = Math.max(end, Math.min(text.length, ...breaks.filter((index) => index !== -1)));
  const context = text.slice(from, to);
  const marks = Array.from(context.matchAll(SNIPPET_MARKS), (found) => ({
    at: found.index,
    mark: found[0],
  }));
  const codeClosers = new Map<number, number>();
  const laterRuns = new Map<string, number>();
  for (let index = marks.length - 1; index >= 0; index--) {
    const mark = marks[index]!.mark;
    if (mark.startsWith("\n")) {
      laterRuns.clear();
    } else if (mark.startsWith("`")) {
      const closer = laterRuns.get(mark);
      if (closer !== undefined) codeClosers.set(index, closer);
      laterRuns.set(mark, index);
    }
  }
  const hidden = new Set<number>();
  let opener: number | undefined;
  for (let index = 0; index < marks.length; index++) {
    const { at, mark } = marks[index]!;
    if (mark.startsWith("\n")) {
      opener = undefined;
    } else if (mark.startsWith("`")) {
      hidden.add(index);
      const closer = codeClosers.get(index);
      if (closer !== undefined) {
        hidden.add(closer);
        index = closer;
      }
    } else if (opener !== undefined && /\S/.test(context[at - 1] ?? " ")) {
      hidden.add(opener).add(index);
      opener = undefined;
    } else if (/\S/.test(context[at + 2] ?? " ")) {
      opener = index;
    }
  }
  const last = end - from;
  let cursor = start - from;
  let shown = "";
  for (const index of Array.from(hidden).sort((a, b) => a - b)) {
    const { at, mark } = marks[index]!;
    if (at >= last) break;
    if (at + mark.length <= cursor) continue;
    shown += context.slice(cursor, Math.max(cursor, at));
    cursor = at + mark.length;
  }
  return shown + context.slice(cursor, last);
}

/**
 * Up to 240 characters starting a few words before the match at `matchStart`,
 * whitespace collapsed, with ellipses where the text was cut. The client finds
 * the highlights again in the result.
 */
export function buildSearchSnippet(text: string, matchStart: number): string {
  let start = Math.max(0, matchStart - SNIPPET_LEAD);
  const wordStart = text.slice(start, matchStart).search(/\s/);
  if (start > 0 && wordStart !== -1) start += wordStart + 1;
  // Cut between characters, not inside an emoji's surrogate pair or before a detached mark.
  while (
    start < matchStart &&
    (isLowSurrogate(text.charCodeAt(start)) || ATTACHED.test(text.slice(start, start + 2)))
  )
    start++;
  if (start > 0 && start < text.length && !hasSimpleGraphemesAround(text, start)) {
    // Start at a pair that resets flag pairing. Starting at LF also resets it.
    let segmentStart = start;
    while (segmentStart > 0 && !hasSimpleGraphemesAround(text, segmentStart)) {
      segmentStart--;
    }
    const segmentEnd = Math.min(text.length, start + SNIPPET_LENGTH * 2);
    const grapheme = graphemeSegmenter()
      .segment(text.slice(segmentStart, segmentEnd))
      .containing(start - segmentStart);
    if (grapheme && grapheme.index < start - segmentStart) {
      const graphemeStart = segmentStart + grapheme.index;
      const afterGrapheme = graphemeStart + grapheme.segment.length;
      if (afterGrapheme <= matchStart) {
        start = afterGrapheme;
      } else if (matchStart - graphemeStart <= SNIPPET_LEAD) {
        start = graphemeStart;
      }
    }
  }
  // Collapsing whitespace shortens the text, so read more of it.
  let rawEnd = Math.min(text.length, start + SNIPPET_LENGTH * 2);
  if (rawEnd < text.length) {
    if (text[rawEnd - 1] === "\r" && text[rawEnd] === "\n") {
      rawEnd++;
    } else if (!hasSimpleGraphemesAround(text, rawEnd)) {
      const lastRaw = graphemeSegmenter()
        .segment(text.slice(start, rawEnd + SNIPPET_LENGTH))
        .containing(rawEnd - start - 1);
      if (lastRaw) rawEnd = start + lastRaw.index + lastRaw.segment.length;
    }
  }
  const shown = sliceWithoutMarks(text, start, rawEnd).replace(/\s+/g, " ").trim();
  // Stop between grapheme clusters: half a flag or a joined emoji draws as another character.
  let end = Math.min(shown.length, SNIPPET_LENGTH - 2);
  if (end < shown.length && !hasSimpleGraphemesAround(shown, end)) {
    end = graphemeSegmenter().segment(shown).containing(end)?.index ?? end;
  }
  const cut = end < shown.length || rawEnd < text.length;
  return `${start > 0 ? "…" : ""}${shown.slice(0, end)}${cut ? "…" : ""}`;
}

// Settled predicates repeat the active shell index expressions so SQLite filters on the index
// before it reads and parses payload_json.
export const olderSettledTitleCandidatesQuery = (
  sql: SqlClient.SqlClient,
  { before, projectIds }: { readonly before: string; readonly projectIds: string | null },
) => sql`
  SELECT
    threads.thread_id AS id,
    json_extract(threads.payload_json, '$.title') AS title,
    json_extract(threads.payload_json, '$.branch') AS branch,
    json_extract(threads.payload_json, '$.pullRequests') AS "pullRequests",
    json_extract(threads.payload_json, '$.linkedPullRequest') AS "linkedPullRequest",
    json_extract(threads.payload_json, '$.branchPullRequest') AS "branchPullRequest",
    json_extract(threads.payload_json, '$.issues') AS issues,
    json_extract(threads.payload_json, '$.opens') AS opens,
    json_extract(threads.payload_json, '$.createdAt') AS "createdAt",
    json_extract(threads.payload_json, '$.createdBy') AS "createdBy",
    json_extract(threads.payload_json, '$.pinnedAt') AS "pinnedAt",
    projects.title AS "projectTitle"
  FROM orchestration_v2_projection_threads AS threads
  INNER JOIN projection_projects AS projects
    ON projects.project_id = threads.project_id
  WHERE (CASE WHEN json_valid(threads.payload_json) THEN json_extract(threads.payload_json, '$.settledOverride') END) = 'settled'
    AND (CASE WHEN json_valid(threads.payload_json) THEN json_extract(threads.payload_json, '$.settledAt') END) < ${before}
    AND ${searchableThreadCondition(sql, "threads")}
    AND projects.deleted_at IS NULL
    ${projectIds === null ? sql`` : sql`AND threads.project_id IN (SELECT value FROM json_each(${projectIds}))`}
`;

// Filter hidden subagents and side chats before the hit limit; JS checks word starts and ranking.
// Both paths narrow Latin tokens with Latin-1 and Extended-A/B/Additional accent variants.
// Without FTS5 trigrams, or for two-character CJK words, scan the same eligible messages;
// accented queries and non-Latin case can still miss: "fermée"/"fermee", "ОШИБКА"/"ошибка".
export const messageHitsQuery = (
  sql: SqlClient.SqlClient,
  {
    match,
    substrings,
    shortSpellings,
    hitLimit,
    projectIds,
    excludedThreadIds,
  }: typeof SearchRequest.Encoded,
) => sql`
    WITH eligible AS MATERIALIZED (
      SELECT threads.thread_id, threads.project_id
      FROM orchestration_v2_projection_threads AS threads
      INNER JOIN projection_projects AS projects
        ON projects.project_id = threads.project_id
      WHERE ${searchableThreadCondition(sql, "threads")}
        AND projects.deleted_at IS NULL
        ${projectIds === null ? sql`` : sql`AND threads.project_id IN (SELECT value FROM json_each(${projectIds}))`}
        AND threads.thread_id NOT IN (SELECT value FROM json_each(${excludedThreadIds}))
    )${
      match === null
        ? sql`
          SELECT
            messages.message_id AS "messageId",
            messages.thread_id AS "threadId",
            eligible.project_id AS "projectId",
            messages.role AS source,
            COALESCE(messages.search_text, json_extract(messages.payload_json, '$.text')) AS text,
            messages.search_text IS NOT NULL AS "hasSearchText",
            messages.payload_json AS provenance,
            messages.created_at AS "messageCreatedAt"
          FROM orchestration_v2_projection_messages AS messages
          INNER JOIN eligible ON eligible.thread_id = messages.thread_id
          WHERE ${indexedMessageCondition(sql)}
            -- A scan reads every message it passes, so it stops at the newest ones.
            AND messages.rowid > (
              SELECT coalesce(max(rowid), 0) FROM orchestration_v2_projection_messages
            ) - ${MESSAGE_SCAN_LIMIT}
        `
        : sql`,
          fts_hits AS (
            SELECT orchestration_v2_message_search.rowid AS rowid
            FROM orchestration_v2_message_search
            WHERE orchestration_v2_message_search MATCH ${match}
            ORDER BY orchestration_v2_message_search.rowid DESC
            LIMIT ${MESSAGE_CANDIDATE_LIMIT}
          )
          SELECT
            messages.message_id AS "messageId",
            messages.thread_id AS "threadId",
            eligible.project_id AS "projectId",
            messages.role AS source,
            COALESCE(messages.search_text, json_extract(messages.payload_json, '$.text')) AS text,
            messages.search_text IS NOT NULL AS "hasSearchText",
            messages.payload_json AS provenance,
            messages.created_at AS "messageCreatedAt"
          FROM fts_hits
          CROSS JOIN orchestration_v2_projection_messages AS messages
            ON messages.rowid = fts_hits.rowid
          INNER JOIN eligible ON eligible.thread_id = messages.thread_id
          WHERE ${nonPlaceholderMessageCondition(sql)}
        `
    }
      -- Answers to an agent's question show inside its question card, where
      -- neither find nor a jump can reach them.
      AND messages.message_id NOT LIKE 'async-answer:%'
      -- Nor can they reach a rolled-back turn, or a message of a stopped turn
      -- that no shown item carries, such as a queued prompt that never ran.
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS runs
        WHERE runs.run_id = messages.run_id
          AND (
            runs.status = 'rolled_back'
            OR (
              runs.status = 'cancelled'
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items AS items
                -- Seeks migration 94's message index rather than reading every item of
                -- the run; + drops the column's affinity, which would stop the seek.
                WHERE items.thread_id = messages.thread_id
                  AND items.type IN ('user_message', 'assistant_message')
                  AND json_valid(items.payload_json)
                  AND json_extract(items.payload_json, '$.messageId') = +messages.message_id
                  AND items.run_id = runs.run_id
                  AND (
                    json_extract(items.payload_json, '$.inputIntent') IS NOT 'queued_turn'
                    OR json_extract(runs.payload_json, '$.startedAt') IS NOT NULL
                  )
              )
            )
          )
      )
      -- SQLite normalizes each message once per filter, even when json_each has no rows.
      ${
        substrings === "[]"
          ? sql``
          : sql`
            AND NOT EXISTS (
              SELECT 1 FROM (SELECT ${unaccentedMessageSearchText(sql)} AS text) AS message,
                json_each(${substrings}) AS substring
              WHERE instr(lower(message.text), json_extract(substring.value, '$.token')) = 0
                AND NOT (
                  (json_extract(substring.value, '$.needsGlob') OR ${sql.literal(MESSAGE_HOLDS_ACCENTED_LATIN)})
                  AND message.text GLOB json_extract(substring.value, '$.accentInsensitive')
                )
            )
          `
      }
      ${
        shortSpellings === "[]"
          ? sql``
          : sql`
            AND NOT EXISTS (
              SELECT 1 FROM (SELECT ${unaccentedMessageSearchText(sql)} AS text) AS message,
                json_each(${shortSpellings}) AS token
              WHERE NOT EXISTS (
                SELECT 1 FROM json_each(token.value) AS spelling
                WHERE instr(message.text, spelling.value) > 0
              )
            )
          `
      }
    -- The index's own rowid, so FTS5 returns hits newest first and stops at
    -- the limit; ordering by the messages table's rowid sorts every hit.
    ORDER BY ${match === null ? sql`messages.rowid` : sql`fts_hits.rowid`} DESC
    LIMIT ${hitLimit}
  `;

const TitleCandidateRow = Schema.Struct({
  thread: Schema.fromJsonString(OrchestrationV2AppThreadJson),
  projectTitle: Schema.String,
});

const LatestUserMessageRow = Schema.Struct({
  threadId: ThreadId,
  latestUserMessageAt: Schema.NullOr(IsoDateTime),
  hasAnyUserRoleMessage: Schema.Number,
});

export interface ThreadSearchHit {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly source: "title" | OrchestrationThreadSearchSource;
  readonly provenance?: OrchestrationV2MessageProvenance;
  readonly snippet?: string;
  readonly messageCreatedAt?: string | null;
}

export class ThreadSearch extends Context.Service<
  ThreadSearch,
  {
    /** Message text matches, for clients that rank their own thread list. */
    readonly search: (
      input: OrchestrationSearchThreadsInput &
        Pick<OrchestrationV2SearchThreadsInput, "projectIds">,
    ) => Effect.Effect<OrchestrationSearchThreadsResult, ThreadSearchError>;
    /**
     * Title, branch, pull request, and project matches ranked as the command
     * palette ranks them, then message matches for the remaining threads.
     */
    readonly searchThreads: (
      input: OrchestrationSearchThreadsInput & { readonly projectId?: ProjectId | undefined },
    ) => Effect.Effect<{ readonly matches: ReadonlyArray<ThreadSearchHit> }, ThreadSearchError>;
    /**
     * The settled threads before `before` that clients omitting older settled threads should
     * receive for a query: the best title, branch, pull request and project matches, ranked as
     * the palette ranks them, then the older ones among `messageThreadIds`, in their order.
     */
    readonly searchOlderSettled: (input: {
      readonly query: string;
      readonly before: string;
      readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
      /** The caller's name for this environment, which its palette also matches. */
      readonly environmentLabel?: string | undefined;
      readonly messageThreadIds: ReadonlyArray<ThreadId>;
    }) => Effect.Effect<ReadonlyArray<ThreadId>, ThreadSearchError>;
  }
>()("t3/orchestration-v2/ThreadSearch") {}

// Title rows a client gets per search: the best ones, since a common word can match every thread.
// Each message hit gets its row: lists show every hit, and the search already caps the hits.
const OLDER_SETTLED_TITLE_ROWS = 15;

// Only the fields the palette scorer reads, so an interactive search does not decode payloads.
const OlderSettledTitleRow = Schema.Struct({
  id: ThreadId,
  title: Schema.String,
  branch: Schema.NullOr(Schema.String),
  pullRequests: Schema.NullOr(Schema.fromJsonString(Schema.Array(ThreadPullRequestLink))),
  linkedPullRequest: Schema.NullOr(Schema.fromJsonString(ThreadLinkedPullRequest)),
  branchPullRequest: Schema.NullOr(Schema.fromJsonString(ThreadLinkedPullRequest)),
  issues: Schema.NullOr(Schema.fromJsonString(Schema.Array(ThreadIssueLink))),
  opens: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  createdBy: Schema.NullOr(Schema.String),
  pinnedAt: Schema.NullOr(Schema.String),
  projectTitle: Schema.String,
});

const isUntouchedAutomated = (
  createdBy: string | null | undefined,
  latestUserMessageAt: string | null,
  hasAnyUserRoleMessage: number,
  opens: ThreadSearchSubject["opens"],
): boolean =>
  latestUserMessageAt === null &&
  opens === null &&
  ((createdBy !== null && createdBy !== undefined && createdBy !== "user") ||
    hasAnyUserRoleMessage > 0);

/** @public */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* Digest.Digest;
  const exactSearchRows = SqlSchema.findAll({
    Request: ExactSearchRequest,
    Result: ExactSearchRow,
    execute: ({ phrase, terms, limit, projectId, includeArchived, cursor }) => sql`
      WITH candidate AS (
        SELECT
          threads.thread_id,
          threads.project_id,
          json_extract(threads.payload_json, '$.title') AS thread_title,
          threads.archived_at,
          messages.role,
          json_extract(messages.payload_json, '$.text') AS match_text,
          messages.payload_json AS provenance,
          messages.created_at AS message_created_at,
          messages.message_id,
          threads.updated_at AS thread_updated_at
        FROM orchestration_v2_projection_messages AS messages
        INNER JOIN orchestration_v2_projection_threads AS threads
          ON threads.thread_id = messages.thread_id
        INNER JOIN projection_projects AS projects
          ON projects.project_id = threads.project_id
        WHERE threads.deleted_at IS NULL
          AND (${includeArchived ? 1 : 0} = 1 OR threads.archived_at IS NULL)
          AND (${projectId} IS NULL OR threads.project_id = ${projectId})
          AND projects.deleted_at IS NULL
          AND messages.streaming = 0
          AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs AS run
            WHERE run.run_id = messages.run_id AND run.status = 'rolled_back')
          AND messages.role IN ('user', 'assistant')
          AND NOT EXISTS (SELECT 1 FROM json_each(${terms}) AS term
            WHERE json_extract(messages.payload_json, '$.text') NOT LIKE term.value ESCAPE '!')
      ),
      ranked AS (
        SELECT
          thread_id,
          project_id,
          thread_title,
          role AS source,
          message_id,
          archived_at,
          match_text,
          provenance,
          message_created_at,
          CASE WHEN match_text LIKE ${phrase} ESCAPE '!' THEN 0 ELSE 2 END
            + CASE role WHEN 'user' THEN 0 ELSE 1 END AS match_rank,
          thread_updated_at,
          ROW_NUMBER() OVER (
            PARTITION BY thread_id
            ORDER BY
              CASE WHEN match_text LIKE ${phrase} ESCAPE '!' THEN 0 ELSE 2 END
                + CASE role WHEN 'user' THEN 0 ELSE 1 END ASC,
              message_created_at DESC,
              message_id ASC
          ) AS thread_match_rank
        FROM candidate
      )
      SELECT
        thread_id AS "threadId",
        project_id AS "projectId",
        thread_title AS title,
        source,
        message_id AS "messageId",
        thread_updated_at AS "updatedAt",
        archived_at IS NOT NULL AS archived,
        match_rank AS rank,
        match_text AS "matchText",
        provenance,
        message_created_at AS "messageCreatedAt"
      FROM ranked
      WHERE thread_match_rank = 1
        AND (${cursor === null ? 1 : 0} = 1
          OR match_rank > ${cursor?.rank ?? 0}
          OR (match_rank = ${cursor?.rank ?? 0} AND thread_updated_at < ${cursor?.updatedAt ?? ""})
          OR (match_rank = ${cursor?.rank ?? 0} AND thread_updated_at = ${cursor?.updatedAt ?? ""}
            AND thread_id > ${cursor?.threadId ?? ""}))
      ORDER BY match_rank ASC, thread_updated_at DESC, thread_id ASC
      LIMIT ${limit}
    `,
  });

  const messageItemRows = SqlSchema.findAll({
    Request: Schema.Struct({
      hits: Schema.fromJsonString(
        Schema.Array(
          Schema.Struct({
            threadId: ThreadId,
            messageId: MessageId,
            serverDerivedItemId: TurnItemId,
          }),
        ),
      ),
    }),
    Result: Schema.Struct({ messageId: MessageId, itemId: TurnItemId }),
    execute: ({ hits }) => sql`
      SELECT "messageId", "itemId" FROM (
        SELECT
          json_extract(hit.value, '$.messageId') AS "messageId",
          coalesce(
            (SELECT items.turn_item_id FROM orchestration_v2_projection_turn_items AS items
              WHERE items.turn_item_id = json_extract(hit.value, '$.serverDerivedItemId')
                AND items.thread_id = json_extract(hit.value, '$.threadId')),
            (SELECT items.turn_item_id FROM orchestration_v2_projection_turn_items AS items
              WHERE items.thread_id = json_extract(hit.value, '$.threadId')
                AND items.type IN ('user_message', 'assistant_message')
                AND json_extract(items.payload_json, '$.messageId')
                  = json_extract(hit.value, '$.messageId')
              LIMIT 1)
          ) AS "itemId"
        FROM json_each(${hits}) AS hit
      ) WHERE "itemId" IS NOT NULL
    `,
  });

  const searchExact: ThreadSearch["Service"]["search"] = Effect.fn("ThreadSearch.search")(
    function* (input) {
      const limit = input.limit ?? 50;
      if (
        input.cursor !== undefined &&
        ((input.cursor.source ?? "messages") !== "messages" ||
          input.cursor.query !== input.query ||
          input.cursor.projectId !== (input.projectId ?? null) ||
          input.cursor.includeArchived !== (input.includeArchived ?? false))
      ) {
        return yield* new ThreadSearchError({ operation: "cursor", cause: "Search scope changed" });
      }
      // The scan reads every message, so run it on the reader worker rather
      // than the event loop.
      const rows = yield* sql
        .withTransaction(
          exactSearchRows({
            phrase: `%${escapeLikePattern(input.query)}%`,
            terms: exactSearchTerms(input.query).map((term) => `%${escapeLikePattern(term)}%`),
            limit: limit + 1,
            projectId: input.projectId ?? null,
            includeArchived: input.includeArchived ?? false,
            cursor: input.cursor ?? null,
          }),
        )
        .pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError(
            (cause) =>
              new ThreadSearchError({
                operation: Schema.isSchemaError(cause) ? "decode" : "query",
                cause,
              }),
          ),
        );
      const page = rows.slice(0, limit);
      const itemIds = new Map(
        (yield* messageItemRows({
          hits: page.map((row) => ({
            threadId: row.threadId,
            messageId: row.messageId,
            serverDerivedItemId: IdAllocator.derive.userTurnItem({ messageId: row.messageId }),
          })),
        }).pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError(
            (cause) =>
              new ThreadSearchError({
                operation: Schema.isSchemaError(cause) ? "decode" : "query",
                cause,
              }),
          ),
        )).map((row) => [row.messageId, row.itemId]),
      );
      const last = page.at(-1);
      return {
        nextCursor:
          rows.length > limit && last
            ? {
                query: input.query,
                source: "messages" as const,
                projectId: input.projectId ?? null,
                includeArchived: input.includeArchived ?? false,
                rank: last.rank,
                updatedAt: last.updatedAt,
                threadId: last.threadId,
              }
            : null,
        matches: yield* Effect.forEach(page, (row) => {
          const itemId = itemIds.get(row.messageId);
          const provenance = row.source === "user" ? messageProvenance(row.provenance) : undefined;
          return crypto
            .digest(
              Digest.sha256,
              new TextEncoder().encode(messageEvidenceDigestInput(row.matchText, provenance)),
            )
            .pipe(
              Effect.map((hash) => ({
                threadId: row.threadId,
                projectId: row.projectId,
                title: row.title,
                source: row.source,
                ...(provenance === undefined ? {} : { provenance }),
                messageId: row.messageId,
                ...(itemId === undefined ? {} : { itemId }),
                digest: Hex.encode(hash),
                archived: row.archived === 1,
                snippet: buildExactSearchSnippet(row.matchText, input.query),
                messageCreatedAt: row.messageCreatedAt,
              })),
              Effect.mapError((cause) => new ThreadSearchError({ operation: "query", cause })),
            );
        }),
      };
    },
  );

  const searchRows = SqlSchema.findAll({
    Request: SearchRequest,
    Result: SearchRow,
    execute: (request) => messageHitsQuery(sql, request),
  });

  const threadOpens = SqlSchema.findAll({
    Request: Schema.Struct({ threadIds: TokenList }),
    Result: ThreadOpensRow,
    execute: ({ threadIds }) => sql`
      SELECT
        threads.thread_id AS "threadId",
        json_extract(threads.payload_json, '$.opens') AS opens,
        json_extract(threads.payload_json, '$.createdAt') AS "createdAt",
        ${latestUserMessageAt(sql)} AS "latestUserMessageAt",
        ${hasAnyUserRoleMessage(sql)} AS "hasAnyUserRoleMessage",
        json_extract(threads.payload_json, '$.createdBy') AS "createdBy",
        json_extract(threads.payload_json, '$.settledOverride') AS "settledOverride",
        json_extract(threads.payload_json, '$.pinnedAt') AS "pinnedAt"
      FROM orchestration_v2_projection_threads AS threads
      WHERE threads.thread_id IN (SELECT value FROM json_each(${threadIds}))
    `,
  });

  const latestUserMessagesByThread = SqlSchema.findAll({
    Request: Schema.Struct({ threadIds: TokenList }),
    Result: LatestUserMessageRow,
    execute: ({ threadIds }) => sql`
      SELECT
        threads.thread_id AS "threadId",
        ${latestUserMessageAt(sql)} AS "latestUserMessageAt",
        ${hasAnyUserRoleMessage(sql)} AS "hasAnyUserRoleMessage"
      FROM orchestration_v2_projection_threads AS threads
      WHERE threads.thread_id IN (SELECT value FROM json_each(${threadIds}))
    `,
  });

  const titleCandidates = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.NullOr(ProjectId) }),
    Result: TitleCandidateRow,
    execute: ({ projectId }) => sql`
      SELECT
        threads.payload_json AS thread,
        projects.title AS "projectTitle"
      FROM orchestration_v2_projection_threads AS threads
      INNER JOIN projection_projects AS projects
        ON projects.project_id = threads.project_id
      WHERE ${searchableThreadCondition(sql, "threads")}
        AND projects.deleted_at IS NULL
        ${projectId === null ? sql`` : sql`AND threads.project_id = ${projectId}`}
    `,
  });

  const olderSettledTitleCandidates = SqlSchema.findAll({
    Request: Schema.Struct({
      before: Schema.String,
      projectIds: Schema.NullOr(TokenList),
    }),
    Result: OlderSettledTitleRow,
    execute: (request) => olderSettledTitleCandidatesQuery(sql, request),
  });

  const olderSettledIds = SqlSchema.findAll({
    Request: Schema.Struct({
      before: Schema.String,
      threadIds: TokenList,
      projectIds: Schema.NullOr(TokenList),
    }),
    Result: Schema.Struct({ id: ThreadId }),
    execute: ({ before, threadIds, projectIds }) => sql`
      SELECT threads.thread_id AS id
      FROM orchestration_v2_projection_threads AS threads
      WHERE threads.thread_id IN (SELECT value FROM json_each(${threadIds}))
        AND (CASE WHEN json_valid(threads.payload_json) THEN json_extract(threads.payload_json, '$.settledOverride') END) = 'settled'
        AND (CASE WHEN json_valid(threads.payload_json) THEN json_extract(threads.payload_json, '$.settledAt') END) < ${before}
        AND ${searchableThreadCondition(sql, "threads")}
        AND (${projectIds} IS NULL
          OR threads.project_id IN (SELECT value FROM json_each(${projectIds})))
    `,
  });

  const read = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    sql.withTransaction(effect).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        (cause) =>
          new ThreadSearchError({
            operation: Schema.isSchemaError(cause) ? "decode" : "query",
            cause,
          }),
      ),
    );

  // A project scope applies before ranking, so other projects' stronger hits
  // cannot use up the limit.
  const searchMessages = Effect.fn("ThreadSearch.search")(function* (
    input: Omit<OrchestrationSearchThreadsInput, "projectId"> & {
      readonly projectIds: ReadonlyArray<ProjectId> | null;
      /** Threads the caller already lists, which must not use up the limit. */
      readonly excludedThreadIds?: ReadonlySet<ThreadId>;
      /** Off for an agent's search, which has no use for the user's picks. */
      readonly picks?: boolean;
    },
  ) {
    // One message per thread: the best word match, then what the user wrote,
    // since that is what they remember asking, then the newest by when it was
    // written. Row order is not age: imported histories arrive in one batch.
    type Hit = {
      readonly row: typeof SearchRow.Type;
      /** The message as it reads, links as their text. */
      readonly text: string;
      readonly quality: number;
      readonly offset: number;
    };
    const limit = input.limit ?? 50;
    const rows = yield* read(
      Effect.gen(function* () {
        const index = yield* sql`
          SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_message_search'
        `;
        const messageSearch = buildMessageSearch(input.query, index.length > 0);
        if (messageSearch === null) return [];
        return yield* searchRows({
          ...messageSearch,
          projectIds: input.projectIds,
          excludedThreadIds: [...(input.excludedThreadIds ?? [])],
        });
      }),
    );
    const best = new Map<ThreadId, Hit>();
    // Matching messages per thread at its best quality: a thread that keeps
    // using the word ranks above a passing mention, and weaker hits ("Trust"
    // for "rust") never add to a whole word's count.
    const hitCounts = new Map<ThreadId, number>();
    const hitCount = (threadId: ThreadId) => hitCounts.get(threadId) ?? 1;
    const matchMessage = messageMatcher(input.query);
    for (const row of rows) {
      // A thread shows a link as its text, so messages are matched as they read. Webhook URL
      // tokens are withheld before matching, so a snippet cut inside the URL has none.
      // search_text is already the readable text; streaming rows have none yet.
      const readable = row.hasSearchText === 1 ? row.text : plainSearchText(row.text);
      const text = readable.includes("/hooks/") ? withoutWebhookUrlToken(readable) : readable;
      const match = matchMessage(text);
      if (match === null) continue;
      const current = best.get(row.threadId);
      if (current === undefined || match.quality > current.quality) {
        hitCounts.set(row.threadId, 1);
        best.set(row.threadId, { row, text, quality: match.quality, offset: match.offset });
      } else if (match.quality === current.quality) {
        hitCounts.set(row.threadId, hitCount(row.threadId) + 1);
        const hitIsUser = row.source === "user";
        const currentIsUser = current.row.source === "user";
        if (
          (hitIsUser && !currentIsUser) ||
          (hitIsUser === currentIsUser &&
            (current.row.messageCreatedAt ?? "").localeCompare(row.messageCreatedAt ?? "") < 0)
        ) {
          best.set(row.threadId, { row, text, quality: match.quality, offset: match.offset });
        }
      }
    }
    // Ranked as clients rank them, with picks and use, before the limit cuts:
    // a thread picked for this query must come back even when it only
    // matches in a few old messages.
    const opens = best.size === 0 ? [] : yield* read(threadOpens({ threadIds: [...best.keys()] }));
    const subjectById = new Map(
      opens.map((row): [ThreadId, ThreadSearchSubject] => {
        const decodedOpens = Option.getOrNull(decodeThreadOpens(row.opens));
        return [
          row.threadId,
          {
            title: "",
            activityAt: Date.parse(row.latestUserMessageAt ?? row.createdAt),
            opens: decodedOpens,
            untouchedAutomated: isUntouchedAutomated(
              row.createdBy,
              row.latestUserMessageAt,
              row.hasAnyUserRoleMessage,
              decodedOpens,
            ),
            settled: row.settledOverride === "settled",
            pinned: row.pinnedAt !== null,
          },
        ];
      }),
    );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const ranked = rankMessageMatches(
      [...best.values()].map((hit) => ({
        ...hit,
        source: hit.row.source,
        hits: hitCount(hit.row.threadId),
        messageCreatedAt: hit.row.messageCreatedAt,
      })),
      (hit) => subjectById.get(hit.row.threadId),
      foldSearchQuery(input.query),
      now,
      { picks: input.picks ?? true },
    );
    return {
      matches: ranked.slice(0, limit).map(({ row, text, quality, offset }) => {
        const provenance = row.source === "user" ? messageProvenance(row.provenance) : undefined;
        return {
          hits: hitCount(row.threadId),
          threadId: row.threadId,
          messageId: row.messageId,
          projectId: row.projectId,
          source: row.source,
          ...(provenance === undefined ? {} : { provenance }),
          snippet: buildSearchSnippet(text, offset),
          messageCreatedAt: row.messageCreatedAt,
          quality,
        };
      }),
    };
  });

  const search: ThreadSearch["Service"]["search"] = (input) =>
    input.projectId !== undefined ||
    input.includeArchived !== undefined ||
    input.cursor !== undefined
      ? searchExact(input)
      : searchMessages({ ...input, projectIds: input.projectIds ?? null });

  const emptyLatest = { latestUserMessageAt: null, hasAnyUserRoleMessage: 0 } as const;
  const rankTitles = Effect.fn("ThreadSearch.rankTitles")(function* <Row>(input: {
    readonly candidates: ReadonlyArray<Row>;
    readonly idOf: (row: Row) => ThreadId;
    readonly subjectOf: (
      row: Row,
      latest: {
        readonly latestUserMessageAt: string | null;
        readonly hasAnyUserRoleMessage: number;
      },
    ) => ThreadSearchSubject;
    readonly normalizedQuery: string;
    readonly now: number;
    readonly picks: boolean;
  }) {
    // Filter matches first so latestUserMessageAt only scans matched threads, not all history.
    const baseSubjects = new Map<Row, ThreadSearchSubject>();
    const baseSubjectOf = (row: Row) => {
      let subject = baseSubjects.get(row);
      if (subject === undefined) {
        subject = input.subjectOf(row, emptyLatest);
        baseSubjects.set(row, subject);
      }
      return subject;
    };
    const noTypoOptions = { typos: false, picks: input.picks } as const;
    const typoOptions = { typos: true, picks: input.picks } as const;
    const matched = rankSearchItems(input.candidates, (row, options) =>
      scoreThreadSearch(
        input.normalizedQuery,
        baseSubjectOf(row),
        input.now,
        options.typos ? typoOptions : noTypoOptions,
      ),
    );
    if (matched.length <= 1) return matched;
    const latestRows = yield* read(
      latestUserMessagesByThread({ threadIds: matched.map(({ item }) => input.idOf(item)) }),
    );
    if (
      latestRows.every((row) => row.latestUserMessageAt === null && row.hasAnyUserRoleMessage === 0)
    ) {
      return matched;
    }
    const latestById = new Map(latestRows.map((row) => [row.threadId, row] as const));
    return rankSearchItems(
      matched.map(({ item }) => item),
      (row, options) => {
        const latest = latestById.get(input.idOf(row));
        const subject =
          latest === undefined ||
          (latest.latestUserMessageAt === null && latest.hasAnyUserRoleMessage === 0)
            ? baseSubjectOf(row)
            : input.subjectOf(row, latest);
        return scoreThreadSearch(
          input.normalizedQuery,
          subject,
          input.now,
          options.typos ? typoOptions : noTypoOptions,
        );
      },
    );
  });

  const searchThreads: ThreadSearch["Service"]["searchThreads"] = Effect.fn(
    "ThreadSearch.searchThreads",
  )(function* (input) {
    const limit = input.limit ?? 50;
    const normalizedQuery = foldSearchQuery(input.query);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    // Agents call this rarely, and a project has hundreds of threads, not
    // millions, so ranking every active thread in memory stays cheap.
    const candidates = yield* read(titleCandidates({ projectId: input.projectId ?? null }));
    const titleById = new Map(candidates.map((row) => [row.thread.id, row.thread.title] as const));
    const titleRanked = yield* rankTitles({
      candidates,
      idOf: (row) => row.thread.id,
      subjectOf: (row, latest) => {
        const opens = row.thread.opens ?? null;
        return {
          id: row.thread.id,
          title: row.thread.title,
          branch: row.thread.branch,
          projectTitle: row.projectTitle,
          pullRequests: threadSearchPullRequests(row.thread),
          ...(row.thread.issues ? { issues: row.thread.issues } : {}),
          // Like the clients: what the user last wrote, else when the thread began.
          activityAt: Date.parse(
            latest.latestUserMessageAt ?? DateTime.formatIso(row.thread.createdAt),
          ),
          opens,
          untouchedAutomated: isUntouchedAutomated(
            row.thread.createdBy,
            latest.latestUserMessageAt,
            latest.hasAnyUserRoleMessage,
            opens,
          ),
          settled: row.thread.settledOverride === "settled",
          pinned: row.thread.pinnedAt != null,
        };
      },
      normalizedQuery,
      now,
      // An agent's search has no use for the user's palette picks.
      picks: false,
    });
    const titleHits: ThreadSearchHit[] = titleRanked.slice(0, limit).map(({ item }) => ({
      threadId: item.thread.id,
      projectId: item.thread.projectId,
      title: item.thread.title,
      source: "title",
    }));
    // The message slots are for threads the titles miss: a weaker title match
    // found again by its messages would push out a better one.
    const shown = new Set(titleRanked.map(({ item }) => item.thread.id));
    const { matches } = yield* searchMessages({
      query: input.query,
      limit: 50,
      projectIds: input.projectId === undefined ? null : [input.projectId],
      excludedThreadIds: shown,
      picks: false,
    });
    const messageHits = matches
      .filter((match) => titleById.has(match.threadId))
      .map(({ quality: _quality, hits: _hits, messageId: _messageId, ...match }) => ({
        ...match,
        title: titleById.get(match.threadId)!,
      }));
    // Titles come first, but a fifth of the slots stay for message matches,
    // as the palette keeps its "In messages" section.
    const messageSlots = Math.min(messageHits.length, Math.floor(limit / 5));
    return {
      matches: [...titleHits.slice(0, limit - messageSlots), ...messageHits].slice(0, limit),
    };
  });

  const searchOlderSettled: ThreadSearch["Service"]["searchOlderSettled"] = Effect.fn(
    "ThreadSearch.searchOlderSettled",
  )(function* ({ query, before, projectIds, environmentLabel, messageThreadIds }) {
    const normalizedQuery = foldSearchQuery(query);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const candidates = yield* read(
      olderSettledTitleCandidates({ before, projectIds: projectIds ?? null }),
    );
    const ranked = yield* rankTitles({
      candidates,
      idOf: (row) => row.id,
      subjectOf: (row, latest) => {
        const opens = Option.getOrNull(decodeThreadOpens(row.opens));
        return {
          id: row.id,
          title: row.title,
          branch: row.branch,
          projectTitle: row.projectTitle,
          environmentLabel: environmentLabel ?? null,
          pullRequests: threadSearchPullRequests({
            pullRequests: row.pullRequests ?? undefined,
            linkedPullRequest: row.linkedPullRequest,
            branchPullRequest: row.branchPullRequest,
          }),
          ...(row.issues ? { issues: row.issues } : {}),
          // Like the clients: what the user last wrote, else when the thread began.
          activityAt: Date.parse(latest.latestUserMessageAt ?? row.createdAt),
          opens,
          untouchedAutomated: isUntouchedAutomated(
            row.createdBy,
            latest.latestUserMessageAt,
            latest.hasAnyUserRoleMessage,
            opens,
          ),
          settled: true,
          pinned: row.pinnedAt !== null,
        };
      },
      normalizedQuery,
      now,
      picks: true,
    });
    const titleIds = ranked.slice(0, OLDER_SETTLED_TITLE_ROWS).map(({ item }) => item.id);
    const shown = new Set(titleIds);
    const messageCandidates = [...new Set(messageThreadIds)].filter((id) => !shown.has(id));
    const older =
      messageCandidates.length === 0
        ? new Set<ThreadId>()
        : new Set(
            (yield* read(
              olderSettledIds({
                before,
                threadIds: messageCandidates,
                projectIds: projectIds ?? null,
              }),
            )).map((row) => row.id),
          );
    return [...titleIds, ...messageCandidates.filter((id) => older.has(id))];
  });

  return ThreadSearch.of({ search, searchThreads, searchOlderSettled });
});

export const layer = Layer.effect(ThreadSearch, make);

/**
 * The client search: message hits, and with `olderSettledBefore`, the rows of the best older
 * settled matches, which shells that omit them do not hold.
 */
export const searchThreadsWithOlderSettledRows = Effect.fn(
  "ThreadSearch.searchThreadsWithOlderSettledRows",
)(function* <E1, E2, E3, E4, E5>(input: {
  readonly request: OrchestrationV2SearchThreadsInput;
  readonly search: (
    input: Parameters<ThreadSearch["Service"]["search"]>[0],
  ) => Effect.Effect<OrchestrationSearchThreadsResult, E1>;
  readonly searchOlderSettled: (
    input: Parameters<ThreadSearch["Service"]["searchOlderSettled"]>[0],
  ) => Effect.Effect<ReadonlyArray<ThreadId>, E2>;
  readonly sql: SqlClient.SqlClient;
  readonly readThreads: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Effect.Effect<OrchestrationV2ThreadShellSnapshot, E4>, E3>;
  readonly latestSequence: Effect.Effect<number, E5>;
}) {
  const { olderSettledBefore, environmentLabel, titlesOnly, ...request } = input.request;
  const messages: OrchestrationV2SearchThreadsResult =
    titlesOnly === true ? { matches: [] } : yield* input.search(request);
  if (olderSettledBefore === undefined) return messages;
  // Ranked before the rows' transaction, so scoring never holds the shared reader.
  const threadIds = yield* input.searchOlderSettled({
    query: request.query,
    before: olderSettledBefore,
    projectIds: request.projectIds,
    environmentLabel,
    messageThreadIds: messages.matches.map((match) => match.threadId),
  });
  const older = yield* loadOlderSettledThreadsPage({
    sql: input.sql,
    listThreads: Effect.succeed({ threadIds, counts: [] }),
    readThreads: input.readThreads,
    latestSequence: input.latestSequence,
  });
  return { ...messages, snapshotSequence: older.snapshotSequence, threads: older.threads };
});
