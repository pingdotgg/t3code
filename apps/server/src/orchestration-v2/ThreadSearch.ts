import * as ProgressBuffer from "./ProgressBuffer.ts";
import { graphemeBounds } from "@t3tools/shared/graphemes";

import { IsoDateTime, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ThreadIssueLink } from "@t3tools/contracts/issue";
import {
  OrchestrationV2AppThreadJson,
  OrchestrationV2ThreadOpens,
  type OrchestrationV2SearchThreadsInput,
  type OrchestrationV2SearchThreadsResult,
  type OrchestrationV2ThreadShellSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import {
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
} from "@t3tools/contracts/threadPullRequest";
import {
  OrchestrationThreadSearchSource,
  type OrchestrationSearchThreadsInput,
  type OrchestrationSearchThreadsResult,
} from "@t3tools/contracts/threadSearch";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import { CHAT_MARKDOWN_SANITIZE_SCHEMA } from "@t3tools/shared/markdownHast";
import { visitMarkdownLines } from "@t3tools/shared/markdownLinks";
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
import { scriptNumber } from "@t3tools/shared/scriptNumber";
import {
  MESSAGE_USER_TOOL_NAME,
  SEND_TO_USER_TOOL_NAME,
  sentMessageFromToolItem,
} from "@t3tools/shared/toolOutput";
import { threadSearchPullRequests } from "@t3tools/shared/threadPullRequests";
import {
  unaccentedMessageSearchText,
  indexedMessageCondition,
  isCjkWord,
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
const SearchRequest = Schema.Struct({
  /** The trigram index's FTS5 query, or null when it cannot serve the query. */
  match: Schema.NullOr(Schema.String),
  /** The CJK pair index's FTS5 query, or null. With both null, search scans messages instead. */
  cjkMatch: Schema.NullOr(Schema.String),
  /** Tokens every hit must contain, as typed or as their GLOB folding case and Latin accents. */
  substrings: Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        token: Schema.String,
        asciiToken: Schema.optional(Schema.String),
        accentInsensitive: Schema.String,
        needsGlob: Schema.Boolean,
      }),
    ),
  ),
  /** For each short word no other filter here checks, the spellings a hit must contain one of. */
  shortSpellings: Schema.fromJsonString(Schema.Array(Schema.Array(Schema.String))),
  /** A GLOB every hit must match for each short modern Greek word, folding case and accents. */
  shortGreekGlobs: Schema.optional(TokenList),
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
  hasSearchText: Schema.Number,
  messageCreatedAt: Schema.NullOr(IsoDateTime),
});

const CaptainMessagesRequest = Schema.Struct({
  projectIds: Schema.NullOr(TokenList),
  excludedThreadIds: TokenList,
});
const CaptainMessageRow = Schema.Struct({
  itemId: Schema.String,
  threadId: ThreadId,
  projectId: ProjectId,
  call: Schema.fromJsonString(Schema.Tuple([Schema.NullOr(Schema.String), Schema.Unknown])),
  sentAt: IsoDateTime,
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

// Each modern Greek vowel with every form of it. Polytonic forms would triple the GLOB's time.
const greekVowelForms = new Map(
  ["αΑάΆ", "εΕέΈ", "ηΗήΉ", "ιΙίΊϊΪΐ", "οΟόΌ", "υΥύΎϋΫΰ", "ωΩώΏ"].flatMap((forms) =>
    Array.from(forms, (char) => [char, forms] as const),
  ),
);
// Any other accent, as in "οἱ" or a separate mark, needs the plain spellings `shortTokenSpellings` lists.
const isModernGreekToken = (token: string) =>
  !/\p{M}/u.test(token) &&
  Array.from(token).some((char) => greekVowelForms.has(char)) &&
  Array.from(token).every(
    (char) => greekVowelForms.has(char) || char === "ς" || foldSearchQuery(char) === char,
  );
const modernGreekGlob = (token: string) =>
  `*${Array.from(token, (char) => {
    const forms = greekVowelForms.get(char);
    return forms === undefined ? accentInsensitiveGlob(char).slice(1, -1) : `[${forms}]`;
  }).join("")}*`;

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
  const shortGreek = short.filter(isModernGreekToken);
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
    ).map((token) => ({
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
    })),
    shortSpellings: short
      .filter((token) => !isLatinSubstringToken(token) && !isModernGreekToken(token))
      .map(shortTokenSpellings),
    // Two Greek vowels have up to 49 spellings, too many to look for one by one.
    shortGreekGlobs: shortGreek.length === 0 ? undefined : shortGreek.map(modernGreekGlob),
  };
}

// Result rows show one line, so the match must sit near the start to be seen.
const SNIPPET_LEAD = 24;
// Script numbers, comments and tags never hold a backtick, so code spans pair as if they were
// text. Tags are lowercase and on one line, and only HTML's boolean attributes go without a
// value, which leaves Array<Table> and a <b and c> alone.
const SNIPPET_MARKS =
  /`+|\*\*|\n[^\S\n]*\n|(?<!\\)(?:<(su[bp])>([\d+− -]+)<\/\1>|<!--(?:(?!-->|<!--)[^`\n])*-->|<\/?([a-z][a-z0-9]*)(?:[^\S\n]+(?:autofocus|checked|compact|disabled|hidden|inert|ismap|itemscope|multiple|noshade|nowrap|open|readonly|required|reversed|[a-z][\w:-]*=(?:"[^"`\n]*"|'[^'`\n]*'|[^\s"'=<>`]+)))*[^\S\n]*\/?>)/g;
const SNIPPET_TAGS = new Set(CHAT_MARKDOWN_SANITIZE_SCHEMA.tagNames);
// Any other tag separates words, as <br> and <td> do.
const SNIPPET_INLINE_TAG =
  /^(?:a|b|code|del|em|i|ins|kbd|q|s|samp|span|strike|strong|su[bp]|tt|var)$/;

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
 * `text` from `start` to `end` without the bold marks, code marks and inline HTML a thread hides.
 * Stars that are not a bold pair stay: in code, with a space on the wrong side, or unpaired.
 * Marks pair over the whole paragraphs around the range, because the excerpt can hold only
 * one end of a span.
 */
function sliceWithoutMarks(text: string, start: number, end: number): string {
  // Only delimiters overlapping this slice can remove characters from it.
  const excerpt = text.slice(start, end);
  if (!/[*`<>]/.test(excerpt)) return excerpt;
  // A missed blank line only widens the context; the scan below finds every paragraph break.
  const from = Math.max(0, text.lastIndexOf("\n\n", start), text.lastIndexOf("\n\r\n", start));
  const breaks = [text.indexOf("\n\n", end - 1), text.indexOf("\n\r\n", end - 1)];
  const to = Math.max(end, Math.min(text.length, ...breaks.filter((index) => index !== -1)));
  const context = text.slice(from, to);
  const marks = Array.from(context.matchAll(SNIPPET_MARKS), (found) => ({
    at: found.index,
    mark: found[0],
    script: found[1] && scriptNumber(found[1], found[2]!),
    tag: found[3],
  }));
  const codeLines: Array<{ start: number; end: number }> = [];
  if (/ {4}|\t|```|~~~/.test(text)) {
    visitMarkdownLines(text.slice(0, to), (line, lineStart, code) => {
      if (code && lineStart + line.length > from)
        codeLines.push({ start: lineStart - from, end: lineStart - from + line.length });
    });
  }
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
  const hidden = new Map<number, string>();
  const openTags = new Map<string, number[]>();
  let opener: number | undefined;
  let codeLine = 0;
  for (let index = 0; index < marks.length; index++) {
    const { at, mark, script, tag } = marks[index]!;
    while (codeLine < codeLines.length && codeLines[codeLine]!.end <= at) codeLine++;
    if (mark.startsWith("\n")) {
      opener = undefined;
    } else if (!mark.startsWith("```") && (codeLines[codeLine]?.start ?? Infinity) <= at) {
      continue;
    } else if (mark.startsWith("`")) {
      const closer = codeClosers.get(index);
      if (closer !== undefined) {
        hidden.set(index, "").set(closer, "");
        index = closer;
      } else if (
        mark.length >= 3 &&
        /(?:^|\n) {0,3}$/.test(context.slice(Math.max(0, at - 4), at))
      ) {
        // A fence may run to the end of a block; an unmatched inline mark is literal text.
        hidden.set(index, "");
      }
    } else if (tag !== undefined) {
      if (!SNIPPET_TAGS.has(tag)) continue;
      const space = SNIPPET_INLINE_TAG.test(tag) ? "" : " ";
      if (tag.length === 1) {
        // A lone <a> or Vec<b> is text, so a bare one-letter tag goes only with its closer.
        const open = openTags.get(tag) ?? [];
        openTags.set(tag, open);
        if (mark.startsWith("</")) {
          const paired = open.pop();
          if (paired !== undefined) hidden.set(paired, space);
        } else {
          open.push(index);
          if (mark.length === 3) continue;
        }
      }
      hidden.set(index, space);
    } else if (mark.startsWith("<")) {
      if (script !== null) hidden.set(index, script ?? "");
    } else if (context[at - 1] === "/" && context[at + 2] === "/") {
      // A globstar in a path like src/**/a.ts is literal.
      continue;
    } else if (opener !== undefined && /\S/.test(context[at - 1] ?? " ")) {
      hidden.set(opener, "").set(index, "");
      opener = undefined;
    } else if (/\S/.test(context[at + 2] ?? " ")) {
      opener = index;
    }
  }
  const last = end - from;
  let cursor = start - from;
  let shown = "";
  for (const [index, replacement] of Array.from(hidden).sort(([a], [b]) => a - b)) {
    const { at, mark } = marks[index]!;
    if (at >= last) break;
    if (at + mark.length <= cursor) continue;
    shown += context.slice(cursor, Math.max(cursor, at)) + replacement;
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
    const grapheme = graphemeBounds(text.slice(segmentStart, segmentEnd), start - segmentStart);
    const beforeGrapheme = segmentStart + grapheme.start;
    if (beforeGrapheme < start) {
      const afterGrapheme = segmentStart + grapheme.end;
      if (afterGrapheme <= matchStart) {
        start = afterGrapheme;
      } else if (matchStart - beforeGrapheme <= SNIPPET_LEAD) {
        start = beforeGrapheme;
      }
    }
  }
  // Collapsing whitespace shortens the text, so read more of it.
  let rawEnd = Math.min(text.length, start + SNIPPET_LENGTH * 2);
  if (rawEnd < text.length) {
    if (text[rawEnd - 1] === "\r" && text[rawEnd] === "\n") {
      rawEnd++;
    } else if (!hasSimpleGraphemesAround(text, rawEnd)) {
      rawEnd =
        start + graphemeBounds(text.slice(start, rawEnd + SNIPPET_LENGTH), rawEnd - start - 1).end;
    }
  }
  const shown = sliceWithoutMarks(text, start, rawEnd).replace(/\s+/g, " ").trim();
  // Stop between grapheme clusters: half a flag or a joined emoji draws as another character.
  let end = Math.min(shown.length, SNIPPET_LENGTH - 2);
  if (end < shown.length && !hasSimpleGraphemesAround(shown, end)) {
    end = graphemeBounds(shown, end).start;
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
    shortGreekGlobs,
    hitLimit,
    projectIds,
    excludedThreadIds,
  }: typeof SearchRequest.Encoded,
) => {
  const index = sql.literal(
    cjkMatch === null ? "orchestration_v2_message_search" : "orchestration_v2_message_cjk_search",
  );
  const indexMatch = cjkMatch ?? match;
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
  // Reading message.text extracts and normalizes the message each time; this only reads the row.
  const storedText = sql.literal(
    "CAST(COALESCE(messages.search_text, messages.payload_json) AS BLOB)",
  );
  // Keep threads first so a project scope cannot turn the few-hit thread ID lookups
  // into a walk of the project's threads, even when the ID list is empty.
  const visibleThreads = sql`
    SELECT threads.thread_id, threads.project_id
    FROM orchestration_v2_projection_threads AS threads
    CROSS JOIN projection_projects AS projects
      ON projects.project_id = threads.project_id
    WHERE ${searchableThreadCondition(sql, "threads")}
      AND projects.deleted_at IS NULL
      ${projectIds === null ? sql`` : sql`AND threads.project_id IN (SELECT value FROM json_each(${projectIds}))`}
      AND threads.thread_id NOT IN (SELECT value FROM json_each(${excludedThreadIds}))
  `;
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
    eligible AS MATERIALIZED (${
      indexMatch === null
        ? visibleThreads
        : sql`
          -- Check the hit count before opening the thread scan. In WHERE, SQLite can
          -- walk the entire active index just to reject each row on the same count.
          SELECT visible.*
          FROM (SELECT 1 WHERE (SELECT count(*) FROM few_hits) > ${HIT_THREAD_PROBE_LIMIT})
          CROSS JOIN (${visibleThreads}) AS visible
          UNION ALL
          ${visibleThreads}
            AND threads.thread_id IN (
              SELECT messages.thread_id
              FROM few_hits
              CROSS JOIN orchestration_v2_projection_messages AS messages
                ON messages.rowid = few_hits.rowid
              WHERE (SELECT count(*) FROM few_hits) <= ${HIT_THREAD_PROBE_LIMIT}
            )
        `
    }
    )${
      indexMatch === null
        ? sql`
          SELECT
            messages.message_id AS "messageId",
            messages.thread_id AS "threadId",
            eligible.project_id AS "projectId",
            messages.role AS source,
            COALESCE(messages.search_text, json_extract(messages.payload_json, '$.text')) AS text,
            messages.search_text IS NOT NULL AS "hasSearchText",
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
            SELECT ${index}.rowid AS rowid
            FROM ${index}
            WHERE ${index} MATCH ${indexMatch}
            ORDER BY ${index}.rowid DESC
            -- A CJK pair is common, and the words beside it are only checked below: a limit
            -- here would drop an older message holding all of them behind newer ones holding
            -- only the pair. Pair hits are read until enough pass, at most every message
            -- holding the pair.
            ${cjkMatch === null ? sql`LIMIT ${MESSAGE_CANDIDATE_LIMIT}` : sql``}
          )
          SELECT
            messages.message_id AS "messageId",
            messages.thread_id AS "threadId",
            eligible.project_id AS "projectId",
            messages.role AS source,
            COALESCE(messages.search_text, json_extract(messages.payload_json, '$.text')) AS text,
            messages.search_text IS NOT NULL AS "hasSearchText",
            messages.created_at AS "messageCreatedAt"
          FROM fts_hits
          CROSS JOIN orchestration_v2_projection_messages AS messages
            ON messages.rowid = fts_hits.rowid
          INNER JOIN eligible ON eligible.thread_id = messages.thread_id
          WHERE ${deferToEligible ? sql`CASE WHEN eligible.thread_id IS NOT NULL AND` : sql``}
            ${nonPlaceholderMessageCondition(sql)}
        `
    }
      -- Answers to an agent's question show inside its question card, where
      -- neither find nor a jump can reach them.
      AND messages.message_id NOT LIKE 'async-answer:%'
      -- What a captain writes is hidden from the user, so a hit there would show text they never
      -- saw. captainMessagesQuery reads what it sent them.
      AND NOT (
        messages.role = 'assistant'
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads AS captain
          WHERE captain.thread_id = messages.thread_id
            AND messages.created_at >= json_extract(captain.payload_json, '$.captain.promotedAt')
        )
      )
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
              WHERE ${substringMiss}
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
      ${
        shortGreekGlobs === undefined
          ? sql``
          : sql`
            -- Modern Greek letters start with these UTF-8 bytes.
            AND (instr(${storedText}, x'ce') > 0 OR instr(${storedText}, x'cf') > 0)
            AND NOT EXISTS (
              SELECT 1 FROM (SELECT ${unaccentedMessageSearchText(sql)} AS text) AS message,
                json_each(${shortGreekGlobs}) AS word
              WHERE message.text NOT GLOB word.value
                -- GLOB stops at a NUL, which JSON escapes, so the matcher reads those messages.
                AND instr(${storedText}, x'00') = 0
                AND instr(${storedText}, CAST('\\u0000' AS BLOB)) = 0
            )
          `
      }
    ${deferToEligible ? sql`THEN 1 ELSE 0 END` : sql``}
    -- The index's own rowid, so FTS5 returns hits newest first and stops at
    -- the limit; ordering by the messages table's rowid sorts every hit.
    ORDER BY ${indexMatch === null ? sql`messages.rowid` : sql`fts_hits.rowid`} DESC
    LIMIT ${hitLimit}
  `;
};

// How many of the newest messages captains sent a search reads. They sit in tool items, outside
// the message indexes, and only captains have them.
const CAPTAIN_MESSAGE_LIMIT = 1000;

/** What captains told the user. The item index passes over every other item without its payload. */
const captainMessagesQuery = (
  sql: SqlClient.SqlClient,
  { projectIds, excludedThreadIds }: typeof CaptainMessagesRequest.Encoded,
) => sql`
  SELECT
    item.turn_item_id AS "itemId",
    item.thread_id AS "threadId",
    threads.project_id AS "projectId",
    json_extract(item.payload_json, '$.toolName', '$.output') AS call,
    item.updated_at AS "sentAt"
  FROM orchestration_v2_projection_threads AS threads
  CROSS JOIN projection_projects AS projects
    ON projects.project_id = threads.project_id
  CROSS JOIN orchestration_v2_projection_turn_items AS item
    ON item.thread_id = threads.thread_id
  LEFT JOIN orchestration_v2_projection_runs AS runs
    ON runs.run_id = item.run_id
  WHERE ${searchableThreadCondition(sql, "threads")}
    AND (
      json_type(threads.payload_json, '$.captain') = 'object'
      OR json_type(threads.payload_json, '$.captainEndedAt') = 'text'
    )
    AND projects.deleted_at IS NULL
    ${projectIds === null ? sql`` : sql`AND threads.project_id IN (SELECT value FROM json_each(${projectIds}))`}
    AND threads.thread_id NOT IN (SELECT value FROM json_each(${excludedThreadIds}))
    -- Spelled as the partial index's predicate, so it serves this read.
    AND item.inline_work_output >= 0
    AND item.inline_work_output = 1
    AND item.type = 'dynamic_tool'
    AND item.status = 'completed'
    AND runs.status IS NOT 'rolled_back'
    -- Other tools' output must not use up the limit. OpenCode sends through "execute".
    AND (
      json_extract(item.payload_json, '$.toolName') LIKE ${`%${MESSAGE_USER_TOOL_NAME}%`}
      OR json_extract(item.payload_json, '$.toolName') LIKE ${`%${SEND_TO_USER_TOOL_NAME}%`}
      OR json_extract(item.payload_json, '$.toolName') = 'execute'
    )
  ORDER BY item.updated_at DESC
  LIMIT ${CAPTAIN_MESSAGE_LIMIT}
`;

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

  const captainMessages = SqlSchema.findAll({
    Request: CaptainMessagesRequest,
    Result: CaptainMessageRow,
    execute: (request) => captainMessagesQuery(sql, request),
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
    Request: Schema.Struct({ projectId: Schema.NullOr(ProjectId) }),
    Result: TitleCandidateRow,
    execute: ({ projectId }) => sql`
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
    ProgressBuffer.flush(sql).pipe(
      Effect.andThen(sql.withTransaction(effect).pipe(NodeSqliteClient.readOnly)),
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
    input: OrchestrationSearchThreadsInput & {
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
        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE name IN ('orchestration_v2_message_search', 'orchestration_v2_message_cjk_search')
        `;
        const has = (name: string) => indexes.some((index) => index.name === name);
        const messageSearch = buildMessageSearch(
          input.query,
          has("orchestration_v2_message_search"),
          has("orchestration_v2_message_cjk_search"),
        );
        if (messageSearch === null) return [];
        const scope = {
          projectIds: input.projectIds,
          excludedThreadIds: [...(input.excludedThreadIds ?? [])],
        };
        const sent = yield* captainMessages(scope);
        return [
          ...(yield* searchRows({ ...messageSearch, ...scope })),
          ...sent.flatMap((row): ReadonlyArray<typeof SearchRow.Type> => {
            const [toolName, output] = row.call;
            const text = sentMessageFromToolItem({ toolName, output });
            return text === undefined
              ? []
              : [
                  {
                    messageId: MessageId.make(row.itemId),
                    threadId: row.threadId,
                    projectId: row.projectId,
                    source: "assistant",
                    text,
                    hasSearchText: 0,
                    messageCreatedAt: row.sentAt,
                  },
                ];
          }),
        ];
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
      matches: ranked.slice(0, limit).map(({ row, text, quality, offset }) => ({
        hits: hitCount(row.threadId),
        threadId: row.threadId,
        messageId: row.messageId,
        projectId: row.projectId,
        source: row.source,
        snippet: buildSearchSnippet(text, offset),
        messageCreatedAt: row.messageCreatedAt,
        quality,
      })),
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

  const searchThreads: ThreadSearch["Service"]["searchThreads"] = Effect.fn(
    "ThreadSearch.searchThreads",
  )(function* (input) {
    const limit = input.limit ?? 50;
    const normalizedQuery = foldSearchQuery(input.query);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    // Agents call this rarely, and a project has hundreds of threads, not
    // millions, so ranking every active thread in memory stays cheap.
    const rows = yield* read(titleCandidates({ projectId: input.projectId ?? null }));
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
  )(function* ({ query, before, projectIds, environmentLabel, messageThreadIds }) {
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
    const titleIds = ranked.slice(0, OLDER_SETTLED_TITLE_ROWS).map(({ item }) => item.base.id);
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
