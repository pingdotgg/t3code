import { graphemePrefix, graphemeSegmenter } from "@t3tools/shared/graphemes";

import {
  IsoDateTime,
  MessageId,
  OrchestrationThreadSearchSource,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ThreadOpens,
  ThreadLinkedPullRequest,
  ThreadIssueLink,
  ThreadPullRequestLink,
  type OrchestrationSearchThreadsInput,
  type OrchestrationSearchThreadsResult,
  type OrchestrationV2SearchThreadsInput,
  type OrchestrationV2SearchThreadsResult,
  type OrchestrationV2ThreadShellSnapshot,
  ProjectId,
  THREAD_SEARCH_EXPANDED_LIMIT,
  ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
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
  WORDS_APART_QUALITY,
  hasWebUrlQueryToken,
  messageSearchTokens,
  foldSearchQuery,
  queryWebUrlTokens,
  rankMessageMatches,
  rankSearchItems,
  messageMatcher,
  scoreThreadSearch,
  type ThreadSearchSubject,
} from "@t3tools/shared/paletteSearch";
import { threadSearchPullRequests } from "@t3tools/shared/threadPullRequests";
import {
  unaccentedMessageSearchText,
  unaccentedSearchTextSql,
  indexedArchivedMessageCondition,
  indexedMessageCondition,
  indexedSubagentMessageCondition,
  isCjkWord,
  nonPlaceholderMessageCondition,
  plainSearchText,
  plainSearchTextWithHttpLinks,
  searchableArchivedThreadCondition,
  searchableSubagentThreadCondition,
  searchableThreadCondition,
  type PlainSearchTextWithHttpLinks,
} from "./messageSearchIndex.ts";
import { type CommandHit, makeCommandSearch } from "./commandSearch.ts";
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
    operation: Schema.Literals(["query", "decode"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Thread search ${this.operation} failed.`;
  }
}

// Token lists bind as JSON arrays, so any number of them is one parameter.
const TokenList = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeTokenList = Schema.encodeSync(TokenList);
const SubstringFilter = Schema.Struct({
  token: Schema.String,
  asciiToken: Schema.optional(Schema.String),
  accentInsensitive: Schema.String,
  needsGlob: Schema.Boolean,
});
const SubstringList = Schema.fromJsonString(Schema.Array(SubstringFilter));
const encodeSubstringList = Schema.encodeSync(SubstringList);
const SearchScopeFields = {
  /** Tokens every hit must contain, as typed or as their GLOB folding case and Latin accents. */
  substrings: SubstringList,
  /** For each short word outside ASCII and folded Latin letters, the spellings a hit must contain one of. */
  shortSpellings: Schema.fromJsonString(Schema.Array(Schema.Array(Schema.String))),
  /** How many of the newest hits to read. */
  hitLimit: Schema.Number,
  projectIds: Schema.NullOr(TokenList),
  /** Threads the caller already lists, left out before the hit limit. */
  excludedThreadIds: TokenList,
  /** The only threads to read, when the caller already knows them. */
  onlyThreadIds: Schema.optionalKey(TokenList),
  archived: Schema.optionalKey(Schema.Boolean),
  /** Reads subagents' messages, each for the listed thread above it, instead of the threads' own. */
  subagents: Schema.optionalKey(Schema.Boolean),
};
const SearchRequest = Schema.Struct({
  /** The trigram index's FTS5 query, or null when it cannot serve the query. */
  match: Schema.NullOr(Schema.String),
  /** The CJK pair index's FTS5 query, or null. With both null, search scans messages instead. */
  cjkMatch: Schema.NullOr(Schema.String),
  ...SearchScopeFields,
  /** Reads only messages older than this row, where the page before it stopped. */
  beforeRowid: Schema.optionalKey(Schema.Number),
});
/** One word of a query as one message index finds it. */
const WordInIndex = Schema.Struct({
  table: Schema.String,
  match: Schema.String,
  /** How many messages hold it, up to MESSAGE_CANDIDATE_LIMIT. */
  hits: Schema.Number,
});
/** Where a word of a query can be: a thread's messages, its title, or its subagents' messages. */
const SearchedWord = Schema.Struct({
  word: Schema.String,
  own: WordInIndex,
  titledThreadIds: TokenList,
  subagents: Schema.NullOr(WordInIndex),
  linkWordFilter: Schema.NullOr(SubstringList),
});
const SearchTextHttpLinkRequest = Schema.Struct(SearchScopeFields);
const WordsApartRequest = Schema.Struct({
  words: Schema.Array(SearchedWord),
  projectIds: Schema.NullOr(TokenList),
  excludedThreadIds: TokenList,
  archived: Schema.Boolean,
  limit: Schema.Number,
});
const SearchRow = Schema.Struct({
  rowid: Schema.Number,
  messageId: MessageId,
  threadId: ThreadId,
  /** The subagent that holds the message, when it is not the thread's own. */
  subagentThreadId: Schema.NullOr(ThreadId),
  projectId: ProjectId,
  source: OrchestrationThreadSearchSource,
  text: Schema.String,
  textIsPlain: Schema.Number,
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
// Up to this many index hits, visibility is checked only on the threads they belong to.
const HIT_THREAD_PROBE_LIMIT = 200;
// Without the index, how many of the newest messages a search scans.
const MESSAGE_SCAN_LIMIT = 20_000;
// How many such reads an expanded search makes. Each skips the threads already found, so even a
// word in every message runs out of new threads long before this.
const EXPANDED_PAGE_LIMIT = 25;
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

function substringFilterOf(token: string): typeof SubstringFilter.Type {
  return {
    token,
    // The only ASCII spelling admitted by each Latin GLOB class, ignoring case.
    asciiToken:
      NON_ASCII.test(token) && !token.includes("\0") && isLatinSubstringToken(token)
        ? Array.from(token, (char) =>
            ACCENTED_LATIN.has(char) ? foldSearchQuery(char) : char,
          ).join("")
        : undefined,
    accentInsensitive: accentInsensitiveGlob(token),
    needsGlob: Array.from(token).some(
      (char) => ACCENTED_LATIN.has(char) || (NON_ASCII.test(char) && char.toUpperCase() !== char),
    ),
  };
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
  hasCjkIndex: boolean,
): Omit<typeof SearchRequest.Type, "projectIds" | "excludedThreadIds"> | null {
  const { long, short, words, exact } = messageSearchTokens(query);
  if (long.length === 0) return null;
  const quoted = (tokens: ReadonlyArray<string>) =>
    tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" ");
  const indexed = hasIndex && long.every((token) => Array.from(token).length >= 3);
  // A two-character CJK word is too short for trigrams, so such a query reads the pair index
  // for its CJK words: a message holding one holds each pair of its letters. A pair is the
  // whole of a two-letter word; a longer one stays a substring, since its pairs can sit apart.
  const cjkWords = !indexed && hasCjkIndex ? long.filter(isCjkWord) : [];
  const cjkPairs = cjkWords.flatMap((word) =>
    Array.from({ length: word.length - 1 }, (_, index) => word.slice(index, index + 2)),
  );
  const narrowing = short.filter(isLatinSubstringToken);
  const phrases = quoted(long);
  // An exact query's words sit together, so the index reads only hits that hold them that
  // close. The distance covers the widest phrase the matcher accepts, so it never drops a match.
  const near =
    exact && long.length > 1
      ? words.join(" ").length + (words.length - 1) * (EXACT_PHRASE_GAP + PHRASE_WORD_ACCENTS)
      : null;
  return {
    match: !indexed ? null : near === null ? phrases : `NEAR(${phrases}, ${near})`,
    cjkMatch: cjkPairs.length === 0 ? null : quoted(cjkPairs),
    // The matcher drops most hits that hold a phrase's words but not together, so a
    // phrase reads every candidate: the newest ones would otherwise hide an older match.
    hitLimit: exact && words.length > 1 ? MESSAGE_CANDIDATE_LIMIT : MESSAGE_HIT_LIMIT,
    substrings: (indexed
      ? narrowing
      : [...long.filter((token) => token.length > 2 || !cjkWords.includes(token)), ...narrowing]
    ).map(substringFilterOf),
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
  // Only delimiters overlapping this slice can remove characters from it.
  const excerpt = text.slice(start, end);
  if (!excerpt.includes("*") && !excerpt.includes("`")) return excerpt;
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
      const closer = codeClosers.get(index);
      if (closer !== undefined) {
        hidden.add(index).add(closer);
        index = closer;
      } else if (
        mark.length >= 3 &&
        /(?:^|\n) {0,3}$/.test(context.slice(Math.max(0, at - 4), at))
      ) {
        // A fence may run to the end of a block; an unmatched inline mark is literal text.
        hidden.add(index);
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
// before it reads and parses payload_json. One multi-path extract returns the scored fields as a
// JSON array, in decodeOlderSettledFields order, so each row's payload is parsed once.
export const olderSettledTitleCandidatesQuery = (
  sql: SqlClient.SqlClient,
  { before, projectIds }: { readonly before: string; readonly projectIds: string | null },
) => sql`
  SELECT
    threads.thread_id AS id,
    json_extract(
      threads.payload_json,
      '$.title', '$.branch', '$.pullRequests', '$.linkedPullRequest', '$.branchPullRequest',
      '$.issues', '$.opens', '$.createdAt', '$.createdBy', '$.pinnedAt'
    ) AS fields,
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

const messageIndexTables = (scope: {
  readonly archived?: boolean | undefined;
  readonly subagents?: boolean | undefined;
}) =>
  scope.subagents === true
    ? {
        trigram: "orchestration_v2_subagent_message_search",
        cjk: "orchestration_v2_subagent_message_cjk_search",
      }
    : scope.archived === true
      ? {
          trigram: "orchestration_v2_archived_message_search",
          cjk: "orchestration_v2_archived_message_cjk_search",
        }
      : {
          trigram: "orchestration_v2_message_search",
          cjk: "orchestration_v2_message_cjk_search",
        };

/** The threads one list can show: active or archived, within the caller's scope. */
const visibleThreadsQuery = (
  sql: SqlClient.SqlClient,
  {
    archived,
    projectIds,
    excludedThreadIds,
    onlyThreadIds,
  }: {
    readonly archived: boolean | undefined;
    readonly projectIds: string | null;
    readonly excludedThreadIds: string;
    readonly onlyThreadIds?: string | undefined;
  },
) => sql`
  SELECT threads.thread_id, threads.project_id
  FROM orchestration_v2_projection_threads AS threads
  INNER JOIN projection_projects AS projects
    ON projects.project_id = threads.project_id
  WHERE ${archived === true ? searchableArchivedThreadCondition(sql, "threads") : searchableThreadCondition(sql, "threads")}
    AND projects.deleted_at IS NULL
    ${projectIds === null ? sql`` : sql`AND threads.project_id IN (SELECT value FROM json_each(${projectIds}))`}
    AND threads.thread_id NOT IN (SELECT value FROM json_each(${excludedThreadIds}))
    ${onlyThreadIds === undefined ? sql`` : sql`AND threads.thread_id IN (SELECT value FROM json_each(${onlyThreadIds}))`}
`;

const subagentThreadsQuery = (sql: SqlClient.SqlClient) => sql`
  SELECT
    threads.thread_id,
    json_extract(threads.payload_json, '$.lineage.parentThreadId') AS parent_id
  FROM orchestration_v2_projection_threads AS threads
  WHERE ${searchableSubagentThreadCondition(sql, "threads")}
`;

/** `subagent_parents`: each of `subagents` with every thread above it. */
const subagentParents = (
  sql: SqlClient.SqlClient,
  subagents: ReturnType<typeof subagentThreadsQuery>,
) => sql`
  -- Up from each subagent to the first thread that is not one. UNION drops repeats, so a
  -- lineage that loops still ends.
  subagent_parents(thread_id, parent_id) AS (
    ${subagents}
    UNION
    SELECT subagent_parents.thread_id, parents.parent_id
    FROM subagent_parents
    INNER JOIN (${subagentThreadsQuery(sql)}) AS parents
      ON parents.thread_id = subagent_parents.parent_id
  )
`;

const searchTextHttpLinkCondition = (sql: SqlClient.SqlClient) => sql`
  messages.search_text IS NOT NULL
  AND (messages.payload_json LIKE '%](http%' OR messages.payload_json LIKE '%]( http%')
`;

const combinedSearchAndPayloadText = (sql: SqlClient.SqlClient) =>
  unaccentedSearchTextSql(
    sql,
    "messages.search_text || ' ' || COALESCE(json_extract(messages.payload_json, '$.text'), '')",
  );

/** Whether the thread `threadId` names has a message that holds the word. */
const hasMessageWithWord = (
  sql: SqlClient.SqlClient,
  threadId: "threads.thread_id" | "subagent_parents.thread_id",
  { table, match, hits }: typeof WordInIndex.Encoded,
  { linkWordFilter }: typeof SearchedWord.Encoded,
  scope: { readonly archived: boolean; readonly subagents: boolean },
) => {
  const index = sql.literal(table);
  // Keep link checks in a separate EXISTS so SQLite can still use the partial search_text index
  // and enforce scope and reachability without correlating the FTS IN subquery.
  const linkExists =
    linkWordFilter === null
      ? sql``
      : sql`OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = ${sql.literal(threadId)}
            AND ${searchTextHttpLinkCondition(sql)}
            AND ${indexedConditionForScope(sql, scope.subagents, scope.archived)}
            ${reachableMessageCondition(sql)}
            ${messageTextFilterConditions(sql, {
              substrings: linkWordFilter,
              shortSpellings: "[]",
              normalizedText: combinedSearchAndPayloadText(sql),
            })}
        )`;
  // A rare word's few messages name its threads. For a common one, the thread's own
  // index is checked instead: reading a row per hit is slow when they are not cached.
  // The + keeps SQLite on that index rather than looking up each hit's row.
  return hits <= HIT_THREAD_PROBE_LIMIT
    ? sql`(${sql.literal(threadId)} IN (
        SELECT messages.thread_id
        FROM ${index}
        CROSS JOIN orchestration_v2_projection_messages AS messages
          ON messages.rowid = ${index}.rowid
        WHERE ${index} MATCH ${match}
      ) ${linkExists})`
    : sql`(EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages AS messages
        WHERE messages.thread_id = ${sql.literal(threadId)}
          AND +messages.rowid IN (SELECT rowid FROM ${index} WHERE ${index} MATCH ${match})
      ) ${linkExists})`;
};

/** The threads that hold every word, wherever each one is, latest first. */
const wordsApartThreadsQuery = (
  sql: SqlClient.SqlClient,
  input: typeof WordsApartRequest.Encoded,
) => sql`
  ${
    input.words.some(({ subagents }) => subagents !== null)
      ? sql`WITH RECURSIVE ${subagentParents(sql, subagentThreadsQuery(sql))}`
      : sql``
  }
  ${visibleThreadsQuery(sql, input)}
    AND ${sql.and(
      input.words.map(
        (word) => sql`(
          ${hasMessageWithWord(sql, "threads.thread_id", word.own, word, {
            archived: input.archived,
            subagents: false,
          })}
          OR threads.thread_id IN (SELECT value FROM json_each(${word.titledThreadIds}))
          ${
            word.subagents === null
              ? sql``
              : sql`OR threads.thread_id IN (
                  SELECT subagent_parents.parent_id FROM subagent_parents
                  WHERE ${hasMessageWithWord(
                    sql,
                    "subagent_parents.thread_id",
                    word.subagents,
                    word,
                    {
                      archived: false,
                      subagents: true,
                    },
                  )}
                )`
          }
        )`,
      ),
    )}
  ORDER BY threads.updated_at DESC
  LIMIT ${input.limit}
`;

const reachableMessageCondition = (sql: SqlClient.SqlClient) => sql`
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
`;

const messageTextFilterConditions = (
  sql: SqlClient.SqlClient,
  {
    substrings,
    shortSpellings,
    normalizedText,
  }: {
    readonly substrings: (typeof SearchRequest.Encoded)["substrings"];
    readonly shortSpellings: (typeof SearchRequest.Encoded)["shortSpellings"];
    readonly normalizedText: ReturnType<typeof unaccentedMessageSearchText>;
  },
) => {
  const substringMissWithGlob = sql`
    instr(lower(message.text), json_extract(substring.value, '$.token')) = 0
      AND NOT (
        (json_extract(substring.value, '$.needsGlob') OR ${sql.literal(MESSAGE_HOLDS_ACCENTED_LATIN)})
        AND message.text GLOB json_extract(substring.value, '$.accentInsensitive')
      )
  `;
  // Only accented Latin filters have an ASCII alternative. Keep plain searches
  // free of per-message length checks.
  const substringMiss = substrings.includes('"asciiToken":')
    ? sql`CASE
        -- Equal UTF-8 byte and character counts exclude multibyte text and NULs.
        WHEN json_extract(substring.value, '$.asciiToken') IS NOT NULL
          AND length(message.text) = length(CAST(message.text AS BLOB))
        THEN instr(lower(message.text), json_extract(substring.value, '$.asciiToken')) = 0
        ELSE ${substringMissWithGlob}
      END`
    : substringMissWithGlob;
  return sql`
    -- SQLite normalizes each message once per filter, even when json_each has no rows.
    ${
      substrings === "[]"
        ? sql``
        : sql`
          AND NOT EXISTS (
            SELECT 1 FROM (SELECT ${normalizedText} AS text) AS message,
              json_each(${substrings}) AS substring
            WHERE ${substringMiss}
          )
        `
    }
    ${
      shortSpellings === "[]"
        ? sql``
        : sql`
          AND NOT EXISTS (
            SELECT 1 FROM (SELECT ${normalizedText} AS text) AS message,
              json_each(${shortSpellings}) AS token
            WHERE NOT EXISTS (
              SELECT 1 FROM json_each(token.value) AS spelling
              WHERE instr(message.text, spelling.value) > 0
            )
          )
        `
    }
  `;
};

const indexedConditionForScope = (
  sql: SqlClient.SqlClient,
  isSubagents: boolean,
  isArchived: boolean,
) =>
  isSubagents
    ? indexedSubagentMessageCondition(sql)
    : isArchived
      ? indexedArchivedMessageCondition(sql)
      : indexedMessageCondition(sql);

/** Scans only rows with non-null search_text via its partial index to check HTTP(S) Markdown links. */
export const searchTextHttpLinkRowsQuery = (
  sql: SqlClient.SqlClient,
  {
    substrings,
    shortSpellings,
    hitLimit,
    projectIds,
    excludedThreadIds,
    onlyThreadIds,
    archived,
    subagents,
  }: typeof SearchTextHttpLinkRequest.Encoded,
) => {
  const isArchived = archived === true;
  const isSubagents = subagents === true;
  const visibleThreads = visibleThreadsQuery(sql, {
    archived,
    projectIds,
    excludedThreadIds,
    onlyThreadIds,
  });
  const eligible = isSubagents
    ? sql`
        ${subagentParents(sql, subagentThreadsQuery(sql))},
        eligible AS MATERIALIZED (
          SELECT subagent_parents.thread_id, listed.project_id, listed.thread_id AS listed_id
          FROM subagent_parents
          INNER JOIN (${visibleThreads}) AS listed
            ON listed.thread_id = subagent_parents.parent_id
        )
      `
    : sql`eligible AS MATERIALIZED (${visibleThreads})`;
  const threadColumns = isSubagents
    ? sql`eligible.listed_id AS "threadId", messages.thread_id AS "subagentThreadId"`
    : sql`messages.thread_id AS "threadId", NULL AS "subagentThreadId"`;
  return sql`
    WITH ${eligible}
    SELECT
      messages.rowid AS rowid,
      messages.message_id AS "messageId",
      ${threadColumns},
      eligible.project_id AS "projectId",
      messages.role AS source,
      json_extract(messages.payload_json, '$.text') AS text,
      0 AS "textIsPlain",
      messages.created_at AS "messageCreatedAt"
    FROM orchestration_v2_projection_messages AS messages
    CROSS JOIN eligible ON eligible.thread_id = messages.thread_id
    WHERE ${searchTextHttpLinkCondition(sql)}
      AND ${indexedConditionForScope(sql, isSubagents, isArchived)}
      ${reachableMessageCondition(sql)}
      ${messageTextFilterConditions(sql, {
        substrings,
        shortSpellings,
        normalizedText: combinedSearchAndPayloadText(sql),
      })}
    -- Unary + stops SQLite from preferring a full rowid scan over the partial search_text index.
    ORDER BY +messages.rowid DESC
    LIMIT ${hitLimit}
  `;
};

// Filter hidden subagents and side chats before the hit limit; JS checks word starts and ranking.
// Both paths narrow Latin tokens with Latin-1 and Extended-A/B/Additional accent variants.
// Without an index that serves the query, scan the same eligible messages;
// accented queries and non-Latin case can still miss: "fermée"/"fermee", "ОШИБКА"/"ошибка".
export const messageHitsQuery = (
  sql: SqlClient.SqlClient,
  {
    match,
    cjkMatch,
    substrings,
    shortSpellings,
    hitLimit,
    projectIds,
    excludedThreadIds,
    onlyThreadIds,
    archived,
    subagents,
    beforeRowid,
  }: typeof SearchRequest.Encoded,
) => {
  const isArchived = archived === true;
  const isSubagents = subagents === true;
  const tables = messageIndexTables({ archived, subagents });
  const index = sql.literal(cjkMatch === null ? tables.trigram : tables.cjk);
  const indexMatch = cjkMatch ?? match;
  const visibleThreads = visibleThreadsQuery(sql, {
    archived,
    projectIds,
    excludedThreadIds,
    onlyThreadIds,
  });
  const threadsWithHits = (threads: typeof visibleThreads) =>
    indexMatch === null
      ? threads
      : sql`
          -- With few hits, only their threads are checked: scanning every thread costs a rare
          -- word its speed. With many, each thread is checked once, as checking each hit would
          -- cost a common word or a busy thread.
          ${threads}
            AND (SELECT count(*) FROM few_hits) > ${HIT_THREAD_PROBE_LIMIT}
          UNION ALL
          ${threads}
            AND threads.thread_id IN (
              SELECT messages.thread_id
              FROM few_hits
              CROSS JOIN orchestration_v2_projection_messages AS messages
                ON messages.rowid = few_hits.rowid
              WHERE (SELECT count(*) FROM few_hits) <= ${HIT_THREAD_PROBE_LIMIT}
            )
        `;
  const eligible = isSubagents
    ? sql`
        ${subagentParents(sql, threadsWithHits(subagentThreadsQuery(sql)))},
        eligible AS MATERIALIZED (
          SELECT subagent_parents.thread_id, listed.project_id, listed.thread_id AS listed_id
          FROM subagent_parents
          INNER JOIN (${visibleThreads}) AS listed
            ON listed.thread_id = subagent_parents.parent_id
        )
      `
    : sql`eligible AS MATERIALIZED (${threadsWithHits(visibleThreads)})`;
  const threadColumns = isSubagents
    ? sql`eligible.listed_id AS "threadId", messages.thread_id AS "subagentThreadId"`
    : sql`messages.thread_id AS "threadId", NULL AS "subagentThreadId"`;
  // SQLite checks the join to eligible after every WHERE term, so with a project scope most
  // hits would pay for the run lookups and text checks below before eligible drops them.
  // Wrapped in a CASE on eligible's row, they run only after that probe; AND still short-circuits.
  const deferToEligible = indexMatch !== null && projectIds !== null;
  return sql`
    WITH ${
      indexMatch === null
        ? sql``
        : sql`few_hits AS MATERIALIZED (
            -- Unordered: any order finds every hit under the limit, and FTS5 reads
            -- ascending without first reversing each doclist.
            SELECT ${index}.rowid AS rowid
            FROM ${index}
            WHERE ${index} MATCH ${indexMatch}
            LIMIT ${HIT_THREAD_PROBE_LIMIT + 1}
          ),`
    }
    ${eligible}${
      indexMatch === null
        ? sql`
          SELECT
            messages.rowid AS rowid,
            messages.message_id AS "messageId",
            ${threadColumns},
            eligible.project_id AS "projectId",
            messages.role AS source,
            COALESCE(messages.search_text, json_extract(messages.payload_json, '$.text')) AS text,
            messages.search_text IS NOT NULL AS "textIsPlain",
            messages.created_at AS "messageCreatedAt"
          FROM orchestration_v2_projection_messages AS messages
          INNER JOIN eligible ON eligible.thread_id = messages.thread_id
          WHERE ${indexedConditionForScope(sql, isSubagents, isArchived)}
            -- A scan reads every message it passes, so it stops at the newest ones.
            ${
              beforeRowid === undefined
                ? sql`AND messages.rowid > (
                    SELECT coalesce(max(rowid), 0) FROM orchestration_v2_projection_messages
                  ) - ${MESSAGE_SCAN_LIMIT}`
                : sql`AND messages.rowid < ${beforeRowid}
                  AND messages.rowid >= ${beforeRowid - MESSAGE_SCAN_LIMIT}`
            }
        `
        : sql`,
          fts_hits AS (
            SELECT ${index}.rowid AS rowid
            FROM ${index}
            WHERE ${index} MATCH ${indexMatch}
              ${beforeRowid === undefined ? sql`` : sql`AND ${index}.rowid < ${beforeRowid}`}
            ORDER BY ${index}.rowid DESC
            -- A CJK pair is common, and the words beside it are only checked below: a limit
            -- here would drop an older message holding all of them behind newer ones holding
            -- only the pair. Pair hits are read until enough pass, at most every message
            -- holding the pair.
            ${cjkMatch === null ? sql`LIMIT ${MESSAGE_CANDIDATE_LIMIT}` : sql``}
          )
          SELECT
            fts_hits.rowid AS rowid,
            messages.message_id AS "messageId",
            ${threadColumns},
            eligible.project_id AS "projectId",
            messages.role AS source,
            COALESCE(messages.search_text, json_extract(messages.payload_json, '$.text')) AS text,
            messages.search_text IS NOT NULL AS "textIsPlain",
            messages.created_at AS "messageCreatedAt"
          FROM fts_hits
          CROSS JOIN orchestration_v2_projection_messages AS messages
            ON messages.rowid = fts_hits.rowid
          INNER JOIN eligible ON eligible.thread_id = messages.thread_id
          WHERE ${deferToEligible ? sql`CASE WHEN eligible.thread_id IS NOT NULL AND` : sql``}
            ${nonPlaceholderMessageCondition(sql)}
        `
    }
      ${reachableMessageCondition(sql)}
      ${messageTextFilterConditions(sql, {
        substrings,
        shortSpellings,
        normalizedText: unaccentedMessageSearchText(sql),
      })}
    ${deferToEligible ? sql`THEN 1 ELSE 0 END` : sql``}
    -- The index's own rowid, so FTS5 returns hits newest first and stops at
    -- the limit; ordering by the messages table's rowid sorts every hit.
    ORDER BY ${indexMatch === null ? sql`messages.rowid` : sql`fts_hits.rowid`} DESC
    LIMIT ${hitLimit}
  `;
};

const LatestUserMessageRow = Schema.Struct({
  threadId: ThreadId,
  latestUserMessageAt: Schema.NullOr(IsoDateTime),
  hasAnyUserRoleMessage: Schema.Number,
});

interface MessageHit {
  readonly row: typeof SearchRow.Type;
  /** The message as it reads, links as their text (or with HTTP(S) destinations for URL queries). */
  readonly text: string;
  readonly quality: number;
  readonly offset: number;
  /** Visible link label to open Find on when the hit came from a Markdown link destination. */
  readonly findQuery?: string | undefined;
  /**
   * The thread's matching messages at this quality: a thread that keeps using the word ranks above
   * a passing mention, and weaker hits ("Trust" for "rust") never add to a whole word's count.
   */
  readonly hits: number;
}

const cleanFindLabel = (label: string) =>
  graphemePrefix(
    withoutWebhookUrlToken(label)
      .replace(/`+([^`]+)`+/g, "$1")
      .replace(/\*\*(\S(?:[\s\S]*?\S)?)\*\*/g, "$1")
      .replace(/~~(\S(?:[\s\S]*?\S)?)~~/g, "$1")
      .replace(/(?<!\*)\*(?!\*)(\S(?:[\s\S]*?\S)?)(?<!\*)\*(?!\*)/g, "$1")
      .replace(/(?<![\p{L}\p{N}_])_(?!_)(\S(?:[\s\S]*?\S)?)(?<!_)_(?![\p{L}\p{N}_])/gu, "$1")
      .replace(/\s+/g, " ")
      .trim(),
    SNIPPET_LENGTH,
  );

const resolveLinkFindQuery = (
  withLinks: PlainSearchTextWithHttpLinks,
  sanitized: string,
  offset: number,
  webUrlMatchers: ReadonlyArray<(text: string) => unknown>,
): string | undefined => {
  const direct =
    sanitized === withLinks.text
      ? withLinks.httpLinks.find((link) => link.start <= offset && offset < link.end)
      : undefined;
  const target =
    direct ??
    withLinks.httpLinks
      .filter((link) => {
        const span = withoutWebhookUrlToken(withLinks.text.slice(link.start, link.end));
        return webUrlMatchers.some((matches) => matches(span) !== null);
      })
      .reduce<(typeof withLinks.httpLinks)[number] | undefined>(
        (closest, link) =>
          closest === undefined || Math.abs(link.start - offset) < Math.abs(closest.start - offset)
            ? link
            : closest,
        undefined,
      );
  if (!target) return undefined;
  const cleaned = cleanFindLabel(target.label);
  return cleaned.length > 0 ? cleaned : undefined;
};

export interface ThreadSearchHit {
  readonly threadId: ThreadId;
  /** The subagent of `threadId` that wrote the matching message or ran the matching command. */
  readonly subagentThreadId?: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly source: "title" | OrchestrationThreadSearchSource;
  /** The matching command's own item. */
  readonly turnItemId?: TurnItemId;
  readonly snippet?: string;
  readonly messageCreatedAt?: string | null;
  readonly archived?: boolean;
}

interface ThreadRowMatches {
  readonly threadIds: ReadonlyArray<ThreadId>;
  /** More titles match than the rows sent. */
  readonly hasMore: boolean;
}

export class ThreadSearch extends Context.Service<
  ThreadSearch,
  {
    /** Message text matches, for clients that rank their own thread list. */
    readonly search: (
      input: OrchestrationSearchThreadsInput &
        Pick<
          OrchestrationV2SearchThreadsInput,
          "projectIds" | "expanded" | "includeSubagents" | "includeCommands"
        > & {
          readonly archived?: boolean | undefined;
        },
    ) => Effect.Effect<OrchestrationSearchThreadsResult, ThreadSearchError>;
    /**
     * Title, branch, pull request, and project matches ranked as the command
     * palette ranks them, then message matches for the remaining threads.
     */
    readonly searchThreads: (
      input: OrchestrationSearchThreadsInput & {
        readonly projectId?: ProjectId | undefined;
        readonly includeArchived?: boolean | undefined;
        readonly allProjects?: boolean | undefined;
      },
    ) => Effect.Effect<
      {
        readonly matches: ReadonlyArray<ThreadSearchHit>;
        /** More threads match than `matches` lists. */
        readonly hasMore?: true;
      },
      ThreadSearchError
    >;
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
      readonly expanded?: boolean | undefined;
    }) => Effect.Effect<ThreadRowMatches, ThreadSearchError>;
    /**
     * Archived threads matching a query by title, branch, pull request, project, or environment,
     * followed by the archived searchable entries in `messageThreadIds`.
     */
    readonly searchArchived: (input: {
      readonly query: string;
      readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
      readonly environmentLabel?: string | undefined;
      readonly messageThreadIds: ReadonlyArray<ThreadId>;
      readonly expanded?: boolean | undefined;
    }) => Effect.Effect<ThreadRowMatches, ThreadSearchError>;
  }
>()("t3/orchestration-v2/ThreadSearch") {}

// Title rows a client gets per search: the best ones, since a common word can match every thread.
// Each message hit gets its row: lists show every hit, and the search already caps the hits.
const TITLE_ROWS = 15;
const titleRowLimit = (expanded: boolean | undefined) =>
  expanded === true ? THREAD_SEARCH_EXPANDED_LIMIT : TITLE_ROWS;

// Only the fields the palette scorer reads, so an interactive search does not decode payloads.
const OlderSettledTitleRow = Schema.Struct({
  id: ThreadId,
  fields: Schema.String,
  projectTitle: Schema.String,
});
const decodeOlderSettledFields = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Tuple([
      Schema.String,
      Schema.NullOr(Schema.String),
      Schema.NullOr(Schema.Array(ThreadPullRequestLink)),
      Schema.NullOr(ThreadLinkedPullRequest),
      Schema.NullOr(ThreadLinkedPullRequest),
      Schema.NullOr(Schema.Array(ThreadIssueLink)),
      // Malformed opens score as never opened, as they always have.
      Schema.Unknown,
      IsoDateTime,
      Schema.NullOr(Schema.String),
      Schema.NullOr(Schema.String),
    ]),
  ),
);
const decodeOpensValue = Schema.decodeUnknownOption(OrchestrationV2ThreadOpens);
const decodeOpens = (rawOpens: unknown) =>
  rawOpens === null ? null : Option.getOrNull(decodeOpensValue(rawOpens));

// An agent's search scores the same fields, decoded as the thread contract decodes them, plus
// the ids and title its hits carry and the settled state it reads from the thread.
const TitleCandidateRow = Schema.Struct({
  id: ThreadId,
  fields: Schema.String,
  projectTitle: Schema.String,
});
const appThreadFields = OrchestrationV2AppThreadJson.fields;
const decodeTitleCandidateFields = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Tuple([
      appThreadFields.id,
      appThreadFields.projectId,
      appThreadFields.title,
      appThreadFields.branch,
      Schema.NullOr(Schema.Array(ThreadPullRequestLink)),
      Schema.NullOr(ThreadLinkedPullRequest),
      Schema.NullOr(ThreadLinkedPullRequest),
      Schema.NullOr(Schema.Array(ThreadIssueLink)),
      // Opens decode leniently, as the thread contract decodes them.
      Schema.Unknown,
      appThreadFields.createdAt,
      appThreadFields.createdBy,
      Schema.NullOr(Schema.DateTimeUtcFromString),
      Schema.NullOr(Schema.Literals(["settled", "active"])),
    ]),
  ),
);

// Thread fields rarely change between searches, so each search keeps the subjects it scored and
// the next one of its kind reuses those whose extracted fields are unchanged. Reusing a subject
// also reuses the palette scorer's prepared fields. Past these bounds nothing is kept.
const SUBJECTS_KEPT = 20_000;
const SUBJECT_CHARS_KEPT = 8_000_000;

interface CachedSubject {
  readonly fields: string;
  readonly projectTitle: string;
  readonly createdAt: string;
  readonly createdBy: string | null;
  /** Scored as a thread without user messages. */
  readonly base: ThreadSearchSubject & { readonly id: ThreadId };
}

interface OlderSettledSubject extends CachedSubject {
  readonly environmentLabel: string | null;
}

interface TitleCandidateSubject extends CachedSubject {
  readonly projectId: ProjectId;
  readonly title: string;
}

const subjectWithLatest = (
  subject: CachedSubject,
  latest: { readonly latestUserMessageAt: string | null; readonly hasAnyUserRoleMessage: number },
): ThreadSearchSubject =>
  latest.latestUserMessageAt === null && latest.hasAnyUserRoleMessage === 0
    ? subject.base
    : {
        ...subject.base,
        // Like the clients: what the user last wrote, else when the thread began.
        activityAt: Date.parse(latest.latestUserMessageAt ?? subject.createdAt),
        untouchedAutomated: isUntouchedAutomated(
          subject.createdBy,
          latest.latestUserMessageAt,
          latest.hasAnyUserRoleMessage,
          subject.base.opens ?? null,
        ),
      };

// Keeps the subjects whose stored fields and project title are unchanged since the last search.
const reuseSubjects = Effect.fn("ThreadSearch.reuseSubjects")(function* <
  Row extends { readonly id: ThreadId; readonly fields: string; readonly projectTitle: string },
  S extends CachedSubject,
  E,
>(
  rows: ReadonlyArray<Row>,
  previous: ReadonlyMap<ThreadId, S>,
  isCurrent: (kept: S) => boolean,
  build: (row: Row) => Effect.Effect<S, E>,
) {
  const subjects: S[] = [];
  const next = new Map<ThreadId, S>();
  let chars = 0;
  for (const row of rows) {
    const kept = previous.get(row.id);
    const subject =
      kept !== undefined &&
      kept.fields === row.fields &&
      kept.projectTitle === row.projectTitle &&
      isCurrent(kept)
        ? kept
        : yield* build(row);
    subjects.push(subject);
    next.set(row.id, subject);
    chars += row.fields.length + row.projectTitle.length;
  }
  const kept =
    next.size <= SUBJECTS_KEPT && chars <= SUBJECT_CHARS_KEPT ? next : new Map<ThreadId, S>();
  return { subjects, kept };
});

const sameScope = (
  left: ReadonlyArray<ProjectId> | undefined,
  right: ReadonlyArray<ProjectId> | undefined,
) =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    left.length === right.length &&
    left.every((projectId, index) => projectId === right[index]));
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

  const searchRows = SqlSchema.findAll({
    Request: SearchRequest,
    Result: SearchRow,
    execute: (request) => messageHitsQuery(sql, request),
  });

  const searchTextHttpLinkRows = SqlSchema.findAll({
    Request: SearchTextHttpLinkRequest,
    Result: SearchRow,
    execute: (request) => searchTextHttpLinkRowsQuery(sql, request),
  });

  const wordsApartThreads = SqlSchema.findAll({
    Request: WordsApartRequest,
    Result: Schema.Struct({ thread_id: ThreadId }),
    execute: (request) => wordsApartThreadsQuery(sql, request),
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

  // One multi-path extract returns the scored fields in decodeTitleCandidateFields order. A
  // payload that is not JSON yields NULL, which fails to decode as the whole payload did.
  const titleCandidates = SqlSchema.findAll({
    Request: Schema.Struct({ projectIds: Schema.NullOr(TokenList), archived: Schema.Boolean }),
    Result: TitleCandidateRow,
    execute: ({ projectIds, archived }) => sql`
      SELECT
        threads.thread_id AS id,
        CASE WHEN json_valid(threads.payload_json) THEN json_extract(
          threads.payload_json,
          '$.id', '$.projectId', '$.title', '$.branch', '$.pullRequests', '$.linkedPullRequest',
          '$.branchPullRequest', '$.issues', '$.opens', '$.createdAt', '$.createdBy', '$.pinnedAt',
          '$.settledOverride'
        ) END AS fields,
        projects.title AS "projectTitle"
      FROM orchestration_v2_projection_threads AS threads
      INNER JOIN projection_projects AS projects
        ON projects.project_id = threads.project_id
      WHERE ${archived ? searchableArchivedThreadCondition(sql, "threads") : searchableThreadCondition(sql, "threads")}
        AND projects.deleted_at IS NULL
        ${projectIds === null ? sql`` : sql`AND threads.project_id IN (SELECT value FROM json_each(${projectIds}))`}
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

  const archivedSearchableIds = SqlSchema.findAll({
    Request: Schema.Struct({
      threadIds: TokenList,
      projectIds: Schema.NullOr(TokenList),
    }),
    Result: Schema.Struct({ id: ThreadId }),
    execute: ({ threadIds, projectIds }) => sql`
      SELECT threads.thread_id AS id
      FROM orchestration_v2_projection_threads AS threads
      INNER JOIN projection_projects AS projects
        ON projects.project_id = threads.project_id
      WHERE threads.thread_id IN (SELECT value FROM json_each(${threadIds}))
        AND ${searchableArchivedThreadCondition(sql, "threads")}
        AND projects.deleted_at IS NULL
        AND (${projectIds} IS NULL
          OR threads.project_id IN (SELECT value FROM json_each(${projectIds})))
    `,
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

  const collectCommands = makeCommandSearch(sql, read);

  const indexNames = (tables: ReturnType<typeof messageIndexTables>) =>
    sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master
      WHERE name IN (${tables.trigram}, ${tables.cjk})
    `.pipe(Effect.map((indexes) => new Set(indexes.map(({ name }) => name))));

  /**
   * The threads whose messages match, one message each: the best word match, then what the user
   * wrote, since that is what they remember asking, then the newest by when it was written. Row
   * order is not age: imported histories arrive in one batch.
   */
  const collectHits = Effect.fn("ThreadSearch.collectHits")(function* (input: {
    readonly query: string;
    readonly projectIds: ReadonlyArray<ProjectId> | null;
    readonly excludedThreadIds: ReadonlyArray<ThreadId>;
    readonly onlyThreadIds?: ReadonlyArray<ThreadId>;
    readonly archived: boolean;
    readonly subagents: boolean;
    readonly expanded: boolean;
    readonly limit: number;
    readonly allowHttpLinkDestinations?: boolean;
  }) {
    const allowHttpLinkDestinations =
      input.allowHttpLinkDestinations ?? hasWebUrlQueryToken(input.query);
    const tables = messageIndexTables(input);
    const best = new Map<ThreadId, MessageHit>();
    const seenRowids = new Set<number>();
    /** One page of the newest hits, and the row the next page starts before, if any are left. */
    const readPage = Effect.fn("ThreadSearch.readPage")(function* (
      beforeRowid: number | undefined,
    ) {
      const indexes = yield* indexNames(tables);
      const messageSearch = buildMessageSearch(
        input.query,
        indexes.has(tables.trigram),
        indexes.has(tables.cjk),
      );
      if (messageSearch === null) return { rows: [], next: null };
      const rows = yield* searchRows({
        ...messageSearch,
        projectIds: input.projectIds,
        excludedThreadIds: [...input.excludedThreadIds, ...best.keys()],
        ...(input.onlyThreadIds === undefined ? {} : { onlyThreadIds: input.onlyThreadIds }),
        archived: input.archived,
        subagents: input.subagents,
        ...(beforeRowid === undefined ? {} : { beforeRowid }),
      });
      if (rows.length === messageSearch.hitLimit) return { rows, next: rows.at(-1)!.rowid };
      // Pair hits are read to the end, so a page short of its limit was the last.
      if (messageSearch.cjkMatch !== null) return { rows, next: null };
      // The filters may have used up the page's candidates, or its scan, before its hits.
      const [last] =
        messageSearch.match === null
          ? yield* sql<{ readonly rowid: number | null }>`
              SELECT coalesce(${beforeRowid ?? null}, max(rowid) + 1) - ${MESSAGE_SCAN_LIMIT} AS rowid
              FROM orchestration_v2_projection_messages
            `
          : yield* sql<{ readonly rowid: number | null }>`
              SELECT rowid FROM ${sql.literal(tables.trigram)}
              WHERE ${sql.literal(tables.trigram)} MATCH ${messageSearch.match}
                ${beforeRowid === undefined ? sql`` : sql`AND rowid < ${beforeRowid}`}
              ORDER BY rowid DESC
              LIMIT 1 OFFSET ${MESSAGE_CANDIDATE_LIMIT - 1}
            `;
      const next = last?.rowid ?? null;
      return { rows, next: next !== null && next > 1 ? next : null };
    });
    const matchMessage = messageMatcher(input.query);
    const rawWebUrlMatchers = allowHttpLinkDestinations
      ? [...queryWebUrlTokens(input.query)].map((token) => messageMatcher(token))
      : [];
    const webUrlMatchers =
      allowHttpLinkDestinations && rawWebUrlMatchers.length === 0
        ? [matchMessage]
        : rawWebUrlMatchers;
    const recordHit = (
      row: typeof SearchRow.Type,
      text: string,
      match: { readonly quality: number; readonly offset: number },
      findQuery: string | undefined,
    ) => {
      if (seenRowids.has(row.rowid)) return;
      seenRowids.add(row.rowid);
      const current = best.get(row.threadId);
      if (current === undefined || match.quality > current.quality) {
        best.set(row.threadId, {
          row,
          text,
          ...match,
          ...(findQuery === undefined ? {} : { findQuery }),
          hits: 1,
        });
      } else if (match.quality === current.quality) {
        const hits = current.hits + 1;
        const hitIsUser = row.source === "user";
        const currentIsUser = current.row.source === "user";
        const isPreferred =
          (hitIsUser && !currentIsUser) ||
          (hitIsUser === currentIsUser &&
            (current.row.messageCreatedAt ?? "").localeCompare(row.messageCreatedAt ?? "") < 0);
        best.set(
          row.threadId,
          isPreferred
            ? {
                row,
                text,
                ...match,
                ...(findQuery === undefined ? {} : { findQuery }),
                hits,
              }
            : { ...current, hits },
        );
      }
    };
    const addRow = (row: typeof SearchRow.Type) => {
      // A thread shows a link as its text, so messages are matched as they read. Webhook URL
      // tokens are withheld before matching, so a snippet cut inside the URL has none.
      // search_text is already the readable text; streaming rows have none yet.
      const readable = row.textIsPlain === 1 ? row.text : plainSearchText(row.text);
      const text = withoutWebhookUrlToken(readable);
      const match = matchMessage(text);
      if (match !== null) {
        recordHit(row, text, match, undefined);
        return;
      }
      if (!allowHttpLinkDestinations || row.textIsPlain !== 0 || !row.text.includes("](")) {
        return;
      }
      const withLinks = plainSearchTextWithHttpLinks(row.text);
      if (withLinks.httpLinks.length === 0) return;
      const sanitized = withoutWebhookUrlToken(withLinks.text);
      const linkMatch = matchMessage(sanitized);
      if (linkMatch === null) return;
      const findQuery = resolveLinkFindQuery(
        withLinks,
        sanitized,
        linkMatch.offset,
        webUrlMatchers,
      );
      recordHit(row, sanitized, linkMatch, findQuery);
    };
    // Each page is its own transaction, so a long expanded search holds no reader throughout.
    let next: number | null = null;
    for (let page = 0; page < (input.expanded ? EXPANDED_PAGE_LIMIT : 1); page++) {
      const found: { rows: (typeof SearchRow.Type)[]; next: number | null } = yield* read(
        readPage(next ?? undefined),
      );
      for (const row of found.rows) addRow(row);
      next = found.next;
      if (next === null || best.size > input.limit || best.size === input.onlyThreadIds?.length) {
        break;
      }
    }
    if (allowHttpLinkDestinations) {
      const rawSearch = buildMessageSearch(input.query, false, false);
      if (rawSearch !== null) {
        const linkRows = yield* read(
          searchTextHttpLinkRows({
            substrings: rawSearch.substrings,
            shortSpellings: rawSearch.shortSpellings,
            hitLimit: rawSearch.hitLimit,
            projectIds: input.projectIds,
            excludedThreadIds: input.excludedThreadIds,
            ...(input.onlyThreadIds === undefined ? {} : { onlyThreadIds: input.onlyThreadIds }),
            archived: input.archived,
            subagents: input.subagents,
          }),
        );
        for (const row of linkRows) addRow(row);
      }
    }
    return { best, hasMore: next !== null };
  });

  const visibleTitles = SqlSchema.findAll({
    Request: Schema.Struct({
      projectIds: Schema.NullOr(TokenList),
      excludedThreadIds: TokenList,
      archived: Schema.Boolean,
    }),
    Result: Schema.Struct({ threadId: ThreadId, title: Schema.String }),
    execute: (request) => sql`
      SELECT threads.thread_id AS "threadId", threads.title
      FROM (${visibleThreadsQuery(sql, request)}) AS listed
      INNER JOIN orchestration_v2_projection_threads AS threads
        ON threads.thread_id = listed.thread_id
    `,
  });

  /** The word in one message index, or null without an index that finds it. */
  const wordInIndex = Effect.fn("ThreadSearch.wordInIndex")(function* (
    word: string,
    tables: ReturnType<typeof messageIndexTables>,
  ) {
    const indexes = yield* indexNames(tables);
    const search = buildMessageSearch(word, indexes.has(tables.trigram), indexes.has(tables.cjk));
    const match = search?.match ?? search?.cjkMatch ?? null;
    if (search === null || match === null) return null;
    const table = search.match === null ? tables.cjk : tables.trigram;
    const [counted] = yield* sql<{ readonly hits: number }>`
      SELECT count(*) AS hits FROM (
        SELECT 1 FROM ${sql.literal(table)}
        WHERE ${sql.literal(table)} MATCH ${match}
        LIMIT ${MESSAGE_CANDIDATE_LIMIT}
      )
    `;
    return { table, match, hits: counted?.hits ?? 0 };
  });

  /**
   * The threads that hold every word of the query, but not in one message: in several, in the
   * title, or in a subagent's messages. Each shows its hit for the rarest word that is not in the
   * title, which says the most about the thread. Words too short to search on their own are
   * ignored: nearly every thread holds them somewhere.
   */
  const collectWordsApart = Effect.fn("ThreadSearch.collectWordsApart")(function* (input: {
    readonly query: string;
    readonly projectIds: ReadonlyArray<ProjectId> | null;
    readonly excludedThreadIds: ReadonlyArray<ThreadId>;
    readonly archived: boolean;
    readonly includeSubagents: boolean;
    readonly limit: number;
  }) {
    const none = { best: new Map<ThreadId, MessageHit>(), hasMore: false };
    const { long, exact } = messageSearchTokens(input.query);
    const typed = [...new Set(long)];
    if (exact || typed.length < 2) return none;
    const webUrlTokens = queryWebUrlTokens(input.query);
    const candidates = yield* read(
      Effect.gen(function* () {
        const titles = yield* visibleTitles(input);
        const words: Array<typeof SearchedWord.Type & { readonly hits: number }> = [];
        for (const word of typed) {
          const own = yield* wordInIndex(word, messageIndexTables(input));
          // Without an index, each word would scan every message.
          if (own === null) return null;
          const subagents = input.includeSubagents
            ? yield* wordInIndex(word, messageIndexTables({ subagents: true }))
            : null;
          const matchTitle = messageMatcher(word);
          const titledThreadIds = titles.flatMap(({ threadId, title }) =>
            matchTitle(title) === null ? [] : [threadId],
          );
          const linkFilter = webUrlTokens.has(word) ? [substringFilterOf(word)] : null;
          let hits = own.hits + (subagents?.hits ?? 0) + titledThreadIds.length;
          if (linkFilter !== null) {
            const encodedLinkFilter = encodeSubstringList(linkFilter);
            const [linkCounted] = yield* sql<{ readonly hits: number }>`
              SELECT count(*) AS hits FROM (
                SELECT 1 FROM orchestration_v2_projection_messages AS messages
                WHERE ${searchTextHttpLinkCondition(sql)}
                  AND (
                    ${indexedConditionForScope(sql, false, input.archived)}
                    ${input.includeSubagents ? sql`OR ${indexedConditionForScope(sql, true, false)}` : sql``}
                  )
                  ${reachableMessageCondition(sql)}
                  ${messageTextFilterConditions(sql, {
                    substrings: encodedLinkFilter,
                    shortSpellings: "[]",
                    normalizedText: combinedSearchAndPayloadText(sql),
                  })}
                LIMIT ${MESSAGE_CANDIDATE_LIMIT}
              )
            `;
            hits += linkCounted?.hits ?? 0;
          }
          if (hits === 0) return null;
          words.push({
            word,
            own,
            subagents,
            titledThreadIds,
            linkWordFilter: linkFilter,
            hits,
          });
        }
        words.sort((left, right) => left.hits - right.hits);
        // A title with every word has no hit here, as its title match lists the thread. Many of
        // them would use up the limit.
        const inTitle = words.reduce<ReadonlyArray<ThreadId>>(
          (threadIds, { titledThreadIds }) => {
            const titled = new Set(titledThreadIds);
            return threadIds.filter((threadId) => titled.has(threadId));
          },
          titles.map(({ threadId }) => threadId),
        );
        const threads = yield* wordsApartThreads({
          ...input,
          excludedThreadIds: [...input.excludedThreadIds, ...inTitle],
          words,
          limit: input.limit + 1,
        });
        return { words, threadIds: threads.map((thread) => thread.thread_id) };
      }),
    );
    if (candidates === null) return none;
    let { threadIds } = candidates;
    let hasMore = threadIds.length > input.limit;
    const best = new Map<ThreadId, MessageHit>();
    // The index also holds a word inside another one, or in a message no one can reach, so each
    // word is matched as a search for it alone would be.
    for (const { word, titledThreadIds, subagents, linkWordFilter } of candidates.words) {
      const titled = new Set<string>(titledThreadIds);
      let missing = threadIds.filter((threadId) => !titled.has(threadId));
      for (const inSubagents of subagents === null ? [false] : [false, true]) {
        if (missing.length === 0) break;
        const found = yield* collectHits({
          ...input,
          query: word,
          onlyThreadIds: missing,
          subagents: inSubagents,
          expanded: true,
          allowHttpLinkDestinations: linkWordFilter !== null,
        });
        for (const [threadId, hit] of found.best) {
          if (!best.has(threadId)) best.set(threadId, { ...hit, quality: WORDS_APART_QUALITY });
        }
        missing = missing.filter((threadId) => !found.best.has(threadId));
        hasMore ||= found.hasMore && missing.length > 0;
      }
      const without = new Set(missing);
      threadIds = threadIds.filter((threadId) => !without.has(threadId));
      for (const threadId of missing) best.delete(threadId);
    }
    return { best, hasMore };
  });

  // A project scope applies before ranking, so other projects' stronger hits
  // cannot use up the limit.
  const searchMessages = Effect.fn("ThreadSearch.search")(function* (
    input: OrchestrationSearchThreadsInput & {
      readonly projectIds: ReadonlyArray<ProjectId> | null;
      /** Threads the caller already lists, which must not use up the limit. */
      readonly excludedThreadIds?: ReadonlySet<ThreadId>;
      /** Off for an agent's search, which has no use for the user's picks. */
      readonly picks?: boolean;
      readonly archived?: boolean | undefined;
      readonly expanded?: boolean | undefined;
      readonly includeSubagents?: boolean | undefined;
      readonly includeCommands?: boolean | undefined;
    },
  ) {
    const expanded = input.expanded === true;
    const limit = expanded ? THREAD_SEARCH_EXPANDED_LIMIT : (input.limit ?? 50);
    const scope = {
      query: input.query,
      projectIds: input.projectIds,
      archived: input.archived === true,
      expanded,
      limit,
    };
    const excludedThreadIds = [...(input.excludedThreadIds ?? [])];
    const own = yield* collectHits({ ...scope, excludedThreadIds, subagents: false });
    const best = new Map<ThreadId, MessageHit | CommandHit>(own.best);
    let { hasMore } = own;
    // Opening a thread shows its own messages, so subagents only add the threads those miss.
    if (input.includeSubagents === true && best.size <= limit) {
      const below = yield* collectHits({
        ...scope,
        excludedThreadIds: [...excludedThreadIds, ...best.keys()],
        subagents: true,
      });
      for (const [threadId, hit] of below.best) best.set(threadId, hit);
      hasMore ||= below.hasMore;
    }
    if (best.size <= limit) {
      const apart = yield* collectWordsApart({
        ...scope,
        includeSubagents: input.includeSubagents === true,
        excludedThreadIds: [...excludedThreadIds, ...best.keys()],
      });
      for (const [threadId, hit] of apart.best) best.set(threadId, hit);
      hasMore ||= apart.hasMore;
    }
    if (input.includeCommands === true && best.size <= limit) {
      const commands = yield* collectCommands({
        query: input.query,
        limit,
        listedThreads: visibleThreadsQuery(sql, {
          archived: scope.archived,
          projectIds: input.projectIds === null ? null : encodeTokenList(input.projectIds),
          excludedThreadIds: encodeTokenList([...excludedThreadIds, ...best.keys()]),
        }),
      });
      for (const [threadId, hit] of commands.best) best.set(threadId, hit);
      hasMore ||= commands.hasMore;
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
        messageCreatedAt: hit.row.messageCreatedAt,
        subagentThreadId: hit.row.subagentThreadId ?? undefined,
      })),
      (hit) => subjectById.get(hit.row.threadId),
      foldSearchQuery(input.query),
      now,
      { picks: input.picks ?? true },
    );
    return {
      matches: ranked.slice(0, limit).map(({ row, text, quality, offset, hits, findQuery }) => ({
        hits,
        threadId: row.threadId,
        ...(row.subagentThreadId === null ? {} : { subagentThreadId: row.subagentThreadId }),
        ...(row.messageId === null ? {} : { messageId: row.messageId }),
        ...("turnItemId" in row ? { turnItemId: row.turnItemId } : {}),
        ...("runId" in row && row.runId !== null ? { runId: row.runId } : {}),
        projectId: row.projectId,
        source: row.source,
        snippet: buildSearchSnippet(text, offset),
        messageCreatedAt: row.messageCreatedAt,
        quality,
        ...(findQuery === undefined ? {} : { findQuery }),
      })),
      ...(hasMore || ranked.length > limit ? { hasMore: true } : {}),
    };
  });

  const search: ThreadSearch["Service"]["search"] = (input) =>
    searchMessages({ ...input, projectIds: input.projectIds ?? null });

  const rankTitles = Effect.fn("ThreadSearch.rankTitles")(function* <
    Row extends CachedSubject,
  >(input: {
    readonly candidates: ReadonlyArray<Row>;
    readonly normalizedQuery: string;
    readonly now: number;
    readonly picks: boolean;
  }) {
    // Filter matches first so latestUserMessageAt only scans matched threads, not all history.
    const noTypoOptions = { typos: false, picks: input.picks } as const;
    const typoOptions = { typos: true, picks: input.picks } as const;
    const matched = rankSearchItems(input.candidates, (row, options) =>
      scoreThreadSearch(
        input.normalizedQuery,
        row.base,
        input.now,
        options.typos ? typoOptions : noTypoOptions,
      ),
    );
    if (matched.length <= 1) return matched;
    const latestRows = yield* read(
      latestUserMessagesByThread({ threadIds: matched.map(({ item }) => item.base.id) }),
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
        const latest = latestById.get(row.base.id);
        return scoreThreadSearch(
          input.normalizedQuery,
          latest === undefined ? row.base : subjectWithLatest(row, latest),
          input.now,
          options.typos ? typoOptions : noTypoOptions,
        );
      },
    );
  });

  let titleCandidateSubjects = new Map<ThreadId, TitleCandidateSubject>();
  const titleCandidateSubject = (row: typeof TitleCandidateRow.Type) =>
    decodeTitleCandidateFields(row.fields).pipe(
      Effect.map(
        ([
          id,
          projectId,
          title,
          branch,
          pullRequests,
          linkedPullRequest,
          branchPullRequest,
          issues,
          rawOpens,
          createdAt,
          createdBy,
          pinnedAt,
          settledOverride,
        ]): TitleCandidateSubject => {
          const opens = decodeOpens(rawOpens);
          const createdAtIso = DateTime.formatIso(createdAt);
          return {
            fields: row.fields,
            projectTitle: row.projectTitle,
            projectId,
            title,
            createdAt: createdAtIso,
            createdBy,
            base: {
              id,
              title,
              branch,
              projectTitle: row.projectTitle,
              pullRequests: threadSearchPullRequests({
                pullRequests: pullRequests ?? undefined,
                linkedPullRequest,
                branchPullRequest,
              }),
              ...(issues ? { issues } : {}),
              activityAt: Date.parse(createdAtIso),
              opens,
              untouchedAutomated: isUntouchedAutomated(createdBy, null, 0, opens),
              settled: settledOverride === "settled",
              pinned: pinnedAt !== null,
            },
          };
        },
      ),
      Effect.mapError((cause) => new ThreadSearchError({ operation: "decode", cause })),
    );

  // Archived threads read and decode as active ones do, so the two cannot drift apart.
  const archivedTitleSubjects = Effect.fn("ThreadSearch.archivedTitleSubjects")(function* (
    projectIds: ReadonlyArray<ProjectId> | null,
    environmentLabel: string | null,
  ) {
    const rows = yield* read(titleCandidates({ projectIds, archived: true }));
    const subjects = yield* Effect.forEach(rows, titleCandidateSubject);
    // Being settled ranks a thread below unsettled ones, which means nothing once archived.
    return subjects.map((subject): TitleCandidateSubject => ({
      ...subject,
      base: { ...subject.base, environmentLabel, settled: false },
    }));
  });

  const searchThreads: ThreadSearch["Service"]["searchThreads"] = Effect.fn(
    "ThreadSearch.searchThreads",
  )(function* (input) {
    const limit = input.limit ?? 50;
    const effectiveProjectId = input.allProjects === true ? null : (input.projectId ?? null);
    const projectIds = effectiveProjectId === null ? null : [effectiveProjectId];
    const normalizedQuery = foldSearchQuery(input.query);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    // Agents call this rarely, and a project has hundreds of threads, not
    // millions, so ranking every active thread in memory stays cheap.
    const rows = yield* read(titleCandidates({ projectIds, archived: false }));
    const { subjects: candidates, kept } = yield* reuseSubjects(
      rows,
      titleCandidateSubjects,
      () => true,
      titleCandidateSubject,
    );
    titleCandidateSubjects = kept;
    const titleById = new Map(
      candidates.map((subject) => [subject.base.id, subject.title] as const),
    );
    const titleRanked = yield* rankTitles({
      candidates,
      normalizedQuery,
      now,
      // An agent's search has no use for the user's palette picks.
      picks: false,
    });
    const titleHits: ThreadSearchHit[] = titleRanked.slice(0, limit).map(({ item }) => ({
      threadId: item.base.id,
      projectId: item.projectId,
      title: item.title,
      source: "title",
    }));
    // The message slots are for threads the titles miss: a weaker title match
    // found again by its messages would push out a better one.
    const shown = new Set(titleRanked.map(({ item }) => item.base.id));
    const { matches, hasMore: hasMoreMessages } = yield* searchMessages({
      query: input.query,
      limit: 50,
      projectIds,
      excludedThreadIds: shown,
      picks: false,
      includeSubagents: true,
      includeCommands: true,
    });
    const toMessageThreadHits = (
      items: OrchestrationSearchThreadsResult["matches"],
      titles: ReadonlyMap<ThreadId, string>,
      archived?: true,
    ): ThreadSearchHit[] =>
      items
        .filter((match) => titles.has(match.threadId))
        .map(
          ({
            quality: _quality,
            hits: _hits,
            messageId: _messageId,
            findQuery: _findQuery,
            ...match
          }) => ({
            ...match,
            title: titles.get(match.threadId)!,
            ...(archived === true ? { archived: true } : {}),
          }),
        );
    const messageHits = toMessageThreadHits(matches, titleById);
    // Titles come first, but a fifth of the slots stay for message matches,
    // as the palette keeps its "In messages" section.
    const messageSlots = Math.min(messageHits.length, Math.floor(limit / 5));
    const activeHits = [...titleHits.slice(0, limit - messageSlots), ...messageHits].slice(
      0,
      limit,
    );
    const activeTotal = titleRanked.length + messageHits.length;
    const activeResult = {
      matches: activeHits,
      ...(hasMoreMessages || activeTotal > activeHits.length ? { hasMore: true as const } : {}),
    };
    if (input.includeArchived !== true) return activeResult;

    const archivedCandidates = yield* archivedTitleSubjects(projectIds, null);
    const archivedTitleById = new Map(
      archivedCandidates.map((subject) => [subject.base.id, subject.title] as const),
    );
    const archivedTitleRanked = yield* rankTitles({
      candidates: archivedCandidates,
      normalizedQuery,
      now,
      picks: false,
    });
    const archivedShown = new Set(archivedTitleRanked.map(({ item }) => item.base.id));
    const { matches: archivedMessageMatches, hasMore: hasMoreArchivedMessages } =
      yield* searchMessages({
        query: input.query,
        limit: 50,
        projectIds,
        excludedThreadIds: archivedShown,
        picks: false,
        archived: true,
        includeSubagents: true,
        includeCommands: true,
      });
    const archivedMessageHits = toMessageThreadHits(
      archivedMessageMatches,
      archivedTitleById,
      true,
    );
    const archivedTitleHits: ThreadSearchHit[] = archivedTitleRanked
      .slice(0, limit)
      .map(({ item }) => ({
        threadId: item.base.id,
        projectId: item.projectId,
        title: item.title,
        source: "title",
        archived: true,
      }));
    const totalArchived = archivedTitleHits.length + archivedMessageHits.length;
    if (totalArchived === 0) return activeResult;
    const reservedArchivedSlots =
      activeHits.length < limit
        ? Math.min(totalArchived, Math.max(limit - activeHits.length, Math.floor(limit / 4)))
        : Math.min(totalArchived, Math.floor(limit / 4));
    const archivedMessageSlots = Math.min(
      archivedMessageHits.length,
      Math.floor(reservedArchivedSlots / 5),
    );
    const archivedHits = [
      ...archivedTitleHits.slice(0, reservedArchivedSlots - archivedMessageSlots),
      ...archivedMessageHits,
    ].slice(0, reservedArchivedSlots);
    const activeBudget = Math.min(activeHits.length, limit - archivedHits.length);
    const listed = [...activeHits.slice(0, activeBudget), ...archivedHits];
    const total = activeTotal + archivedTitleRanked.length + archivedMessageHits.length;
    return {
      matches: listed,
      ...(hasMoreMessages || hasMoreArchivedMessages || total > listed.length
        ? { hasMore: true as const }
        : {}),
    };
  });

  const searchArchived: ThreadSearch["Service"]["searchArchived"] = Effect.fn(
    "ThreadSearch.searchArchived",
  )(function* ({ query, projectIds, environmentLabel, messageThreadIds, expanded }) {
    const normalizedQuery = foldSearchQuery(query);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const ranked = yield* rankTitles({
      candidates: yield* archivedTitleSubjects(projectIds ?? null, environmentLabel ?? null),
      normalizedQuery,
      now,
      picks: false,
    });
    const titleRows = titleRowLimit(expanded);
    const titleIds = ranked.slice(0, titleRows).map(({ item }) => item.base.id);
    const shown = new Set(titleIds);
    const messageCandidates = [...new Set(messageThreadIds)].filter((id) => !shown.has(id));
    const archived =
      messageCandidates.length === 0
        ? new Set<ThreadId>()
        : new Set(
            (yield* read(
              archivedSearchableIds({
                threadIds: messageCandidates,
                projectIds: projectIds ?? null,
              }),
            )).map((row) => row.id),
          );
    return {
      threadIds: [...titleIds, ...messageCandidates.filter((id) => archived.has(id))],
      hasMore: ranked.length > titleRows,
    };
  });

  let olderSettledSubjects = new Map<ThreadId, OlderSettledSubject>();
  // The last search's candidates, in row order, reused while its connection has seen no commit:
  // data_version moves on other connections' commits, total_changes() on its own.
  let olderSettledCandidates: {
    readonly connection: unknown;
    readonly dataVersion: number;
    readonly writes: number;
    readonly before: string;
    readonly projectIds: ReadonlyArray<ProjectId> | undefined;
    readonly environmentLabel: string | null;
    readonly subjects: ReadonlyArray<OlderSettledSubject>;
  } | null = null;
  const olderSettledSubject = (
    row: typeof OlderSettledTitleRow.Type,
    environmentLabel: string | null,
  ) =>
    decodeOlderSettledFields(row.fields).pipe(
      Effect.map(
        ([
          title,
          branch,
          pullRequests,
          linkedPullRequest,
          branchPullRequest,
          issues,
          rawOpens,
          createdAt,
          createdBy,
          pinnedAt,
        ]): OlderSettledSubject => {
          const opens = decodeOpens(rawOpens);
          return {
            fields: row.fields,
            projectTitle: row.projectTitle,
            environmentLabel,
            createdAt,
            createdBy,
            base: {
              id: row.id,
              title,
              branch,
              projectTitle: row.projectTitle,
              environmentLabel,
              pullRequests: threadSearchPullRequests({
                pullRequests: pullRequests ?? undefined,
                linkedPullRequest,
                branchPullRequest,
              }),
              ...(issues ? { issues } : {}),
              activityAt: Date.parse(createdAt),
              opens,
              untouchedAutomated: isUntouchedAutomated(createdBy, null, 0, opens),
              settled: true,
              pinned: pinnedAt !== null,
            },
          };
        },
      ),
      Effect.mapError((cause) => new ThreadSearchError({ operation: "decode", cause })),
    );

  const searchOlderSettled: ThreadSearch["Service"]["searchOlderSettled"] = Effect.fn(
    "ThreadSearch.searchOlderSettled",
  )(function* ({ query, before, projectIds, environmentLabel, messageThreadIds, expanded }) {
    const normalizedQuery = foldSearchQuery(query);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const label = environmentLabel ?? null;
    const found = yield* read(
      Effect.gen(function* () {
        const readRows = olderSettledTitleCandidates({ before, projectIds: projectIds ?? null });
        const [connection, depth] = Option.getOrThrow(
          yield* Effect.serviceOption(sql.transactionService),
        );
        // Inside a caller's transaction a rollback could undo what this search read, so no reuse.
        if (depth > 0) return { rows: yield* readRows, version: null };
        const [probe] = yield* sql<{ readonly dataVersion: number; readonly writes: number }>`
          SELECT data_version AS "dataVersion", total_changes() AS writes FROM pragma_data_version
        `;
        const version = { connection, dataVersion: probe!.dataVersion, writes: probe!.writes };
        const cached = olderSettledCandidates;
        if (
          cached !== null &&
          cached.connection === version.connection &&
          cached.dataVersion === version.dataVersion &&
          cached.writes === version.writes &&
          cached.before === before &&
          sameScope(cached.projectIds, projectIds) &&
          cached.environmentLabel === label
        ) {
          return { subjects: cached.subjects };
        }
        return { rows: yield* readRows, version };
      }),
    );
    let candidates: ReadonlyArray<OlderSettledSubject>;
    if ("subjects" in found) {
      candidates = found.subjects;
    } else {
      const reused = yield* reuseSubjects(
        found.rows,
        olderSettledSubjects,
        (subject) => subject.environmentLabel === label,
        (row) => olderSettledSubject(row, label),
      );
      candidates = reused.subjects;
      olderSettledSubjects = reused.kept;
      if (found.version !== null) {
        // Past the subject bounds reuseSubjects keeps nothing, and neither does this.
        olderSettledCandidates =
          reused.kept.size === candidates.length
            ? {
                ...found.version,
                before,
                projectIds: projectIds && [...projectIds],
                environmentLabel: label,
                subjects: candidates,
              }
            : null;
      }
    }
    const ranked = yield* rankTitles({
      candidates,
      normalizedQuery,
      now,
      picks: true,
    });
    const titleRows = titleRowLimit(expanded);
    const titleIds = ranked.slice(0, titleRows).map(({ item }) => item.base.id);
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
    return {
      threadIds: [...titleIds, ...messageCandidates.filter((id) => older.has(id))],
      hasMore: ranked.length > titleRows,
    };
  });

  return ThreadSearch.of({ search, searchThreads, searchOlderSettled, searchArchived });
});

export const layer = Layer.effect(ThreadSearch, make);

const readArchivedShellRows = Effect.fn("ThreadSearch.readArchivedShellRows")(function* <E1, E2>(
  sql: SqlClient.SqlClient,
  threadIds: ReadonlyArray<ThreadId>,
  readArchivedThreads: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Effect.Effect<OrchestrationV2ThreadShellSnapshot, E2>, E1>,
) {
  if (threadIds.length === 0) return [];
  const decodeArchived = yield* sql
    .withTransaction(readArchivedThreads(threadIds))
    .pipe(NodeSqliteClient.readOnly);
  const snapshot = yield* decodeArchived;
  const order = new Map(threadIds.map((threadId, index) => [threadId, index]));
  return snapshot.archivedThreads.toSorted(
    (left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0),
  );
});

/**
 * The client search: message hits, with `olderSettledBefore` the rows of the best older settled
 * matches, and with `includeArchived` separate archived matches and shells. `archivedOnly`
 * queries only archived messages and skips active and older settled results.
 */
export const searchThreadsWithOlderSettledRows = Effect.fn(
  "ThreadSearch.searchThreadsWithOlderSettledRows",
)(function* <E1, E2, E3, E4, E5, E6 = never, E7 = never, E8 = never>(input: {
  readonly request: OrchestrationV2SearchThreadsInput;
  readonly search: (
    input: Parameters<ThreadSearch["Service"]["search"]>[0],
  ) => Effect.Effect<OrchestrationSearchThreadsResult, E1>;
  readonly searchOlderSettled: (
    input: Parameters<ThreadSearch["Service"]["searchOlderSettled"]>[0],
  ) => Effect.Effect<ThreadRowMatches, E2>;
  readonly searchArchived?: (
    input: Parameters<ThreadSearch["Service"]["searchArchived"]>[0],
  ) => Effect.Effect<ThreadRowMatches, E6>;
  readonly sql: SqlClient.SqlClient;
  readonly readThreads: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Effect.Effect<OrchestrationV2ThreadShellSnapshot, E4>, E3>;
  readonly readArchivedThreads?: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Effect.Effect<OrchestrationV2ThreadShellSnapshot, E8>, E7>;
  readonly latestSequence: Effect.Effect<number, E5>;
}) {
  const {
    olderSettledBefore,
    environmentLabel,
    titlesOnly,
    includeArchived,
    archivedOnly,
    ...request
  } = input.request;
  if (archivedOnly === true) {
    const only: OrchestrationV2SearchThreadsResult =
      titlesOnly === true ? { matches: [] } : yield* input.search({ ...request, archived: true });
    return only;
  }
  const messages: OrchestrationV2SearchThreadsResult =
    titlesOnly === true ? { matches: [] } : yield* input.search(request);
  let base: OrchestrationV2SearchThreadsResult = messages;
  if (olderSettledBefore !== undefined) {
    // Ranked before the rows' transaction, so scoring never holds the shared reader.
    const { threadIds, hasMore } = yield* input.searchOlderSettled({
      query: request.query,
      before: olderSettledBefore,
      projectIds: request.projectIds,
      environmentLabel,
      messageThreadIds: messages.matches.map((match) => match.threadId),
      expanded: request.expanded,
    });
    const older = yield* loadOlderSettledThreadsPage({
      sql: input.sql,
      listThreads: Effect.succeed({ threadIds, counts: [] }),
      readThreads: input.readThreads,
      latestSequence: input.latestSequence,
    });
    base = {
      ...messages,
      ...(hasMore ? { hasMore } : {}),
      snapshotSequence: older.snapshotSequence,
      threads: older.threads,
    };
  }
  if (
    includeArchived !== true ||
    input.searchArchived === undefined ||
    input.readArchivedThreads === undefined
  ) {
    return base;
  }
  const archivedMessageResult: OrchestrationSearchThreadsResult =
    titlesOnly === true
      ? { matches: [] }
      : yield* input.search({
          ...request,
          limit: Math.min(request.limit ?? 50, 25),
          archived: true,
        });
  const archived = yield* input.searchArchived({
    query: request.query,
    projectIds: request.projectIds,
    environmentLabel,
    messageThreadIds: archivedMessageResult.matches.map((match) => match.threadId),
    expanded: request.expanded,
  });
  const archivedThreads = yield* readArchivedShellRows(
    input.sql,
    archived.threadIds,
    input.readArchivedThreads,
  );
  const loadedIds = new Set(archivedThreads.map((thread) => thread.id));
  const archivedMatches = archivedMessageResult.matches.filter((match) =>
    loadedIds.has(match.threadId),
  );
  const combined: OrchestrationV2SearchThreadsResult = {
    ...base,
    ...(archivedMatches.length > 0 ? { archivedMatches } : {}),
    ...(archivedThreads.length > 0 ? { archivedThreads } : {}),
    ...(archived.hasMore || archivedMessageResult.hasMore === true
      ? { hasMoreArchived: true }
      : {}),
  };
  return combined;
});
