// oxlint-disable effecttsgo/node-builtin-import -- readdir with file types avoids an lstat per child
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";

import type {
  DirItem,
  FileItem,
  FileFinder as FileFinderType,
  GrepCursor,
  GrepMatch,
  MixedItem,
  Result,
  WatchEvent,
  WatchUnsubscribe,
} from "@ff-labs/fff-node";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as LayerMap from "effect/LayerMap";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type {
  ProjectEntry,
  ProjectEntryKind,
  ProjectListEntriesResult,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchEntriesResult,
} from "@t3tools/contracts/project";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { PROJECT_FAVICON_EXTENSIONS, isProjectFaviconPath } from "@t3tools/shared/projectFavicon";
import { scoreSubsequenceMatch } from "@t3tools/shared/searchRanking";

import { parseGitfileTarget } from "../project/worktreeContainer.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  type IgnoreDecision,
  type IgnoreFile,
  globBytes,
  parseIgnoreFile,
} from "./IgnorePatterns.ts";

// fff-node's native library stays external; single-executables require disk packages instead of importing them.
const requireForFff = NodeModule.createRequire(import.meta.url);
const { FileFinder } = requireForFff("@ff-labs/fff-node") as typeof import("@ff-labs/fff-node");

export const FileFinderCreate = Context.Reference<(typeof FileFinder)["create"]>(
  "t3/workspace/WorkspaceSearchIndex/FileFinderCreate",
  {
    defaultValue: () => (options) => FileFinder.create(options),
  },
);

// A glob intersects existing extension constraints; fff ORs bare `*.ext` constraints together.
const IMAGE_SEARCH_CONSTRAINT = `**/*.{${PROJECT_FAVICON_EXTENSIONS.map((extension) =>
  extension.slice(1).replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`),
).join(",")}}`;

// fff-core (score.rs) disables filename fallback above this match count per base/overflow segment.
const FFF_FILENAME_FALLBACK_MAX_MATCHES = 15_000;

const WORKSPACE_INDEX_MAX_ENTRIES = 25_000;
const WORKSPACE_INDEX_PAGE_SIZE = WORKSPACE_INDEX_MAX_ENTRIES + 2;
const WORKSPACE_INDEX_SCAN_TIMEOUT = "15 seconds";
const WORKSPACE_INDEX_SCAN_TIMEOUT_MS = 15_000;
const PASSIVE_REFRESH_INTERVAL_MS = 60_000;
export const WORKSPACE_INDEX_IDLE_TTL = "15 minutes";
const CONTENT_SEARCH_TIME_BUDGET_MS = 250;
const CONTENT_SEARCH_MAX_MATCHES_PER_FILE = 100;
const GIT_GREP_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
// Git grep reads a whole file into memory before `-I` can tell that it is binary. fff's content
// index leaves out files over this size, so git leaves them out too.
const GIT_GREP_MAX_FILE_BYTES = 10 * 1024 * 1024;
// Every oversized file is a pathspec on git's command line, which Windows caps at 32,767 characters.
const GIT_GREP_MAX_EXCLUDE_CHARS = 16_000;
const GIT_GREP_STAT_SLICE_MS = 4;
// fff's lineContent cap; matches past it are reported without ranges.
const CONTENT_LINE_MAX_LENGTH = 512;
const SYMLINK_SCAN_CONCURRENCY = 16;
const SYMLINK_STAMP_SLICE_MS = 4;
// Coarse file times can hide a change made in the same tick as a read, so a folder changed
// this recently is read again by the next scan.
const SYMLINK_STAMP_SETTLE_MS = 2_000;
const IGNORE_FILE_PATH = /(^|[\\/])\.(git)?ignore$/;
// A scan no watcher can invalidate is reused this long, so typing does not rescan every folder.
const UNWATCHED_SYMLINK_SCAN_TTL_MS = 2_000;
// A rescan that outlasts this leaves the read on the previous scan.
const SYMLINK_RESCAN_WAIT = "5 millis";
// Each page is a synchronous native call; small pages let searches run between them.
const SYMLINK_DIRECTORY_PAGE_SIZE = 1_000;

export class WorkspaceSearchIndexCreateFailed extends Schema.TaggedError<WorkspaceSearchIndexCreateFailed>()(
  "WorkspaceSearchIndexCreateFailed",
  {
    cwd: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to create the workspace search index for '${this.cwd}'.`;
  }
}

export class WorkspaceSearchIndexScanTimedOut extends Schema.TaggedError<WorkspaceSearchIndexScanTimedOut>()(
  "WorkspaceSearchIndexScanTimedOut",
  {
    cwd: Schema.String,
    timeout: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace search index for '${this.cwd}' did not finish scanning within ${this.timeout}`;
  }
}

export class WorkspaceSearchIndexSearchFailed extends Schema.TaggedError<WorkspaceSearchIndexSearchFailed>()(
  "WorkspaceSearchIndexSearchFailed",
  {
    cwd: Schema.String,
    queryLength: Schema.Number,
    pageSize: Schema.Number,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Workspace search failed for '${this.cwd}'.`;
  }
}

export class WorkspaceSearchIndexRefreshFailed extends Schema.TaggedError<WorkspaceSearchIndexRefreshFailed>()(
  "WorkspaceSearchIndexRefreshFailed",
  {
    cwd: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to refresh the workspace search index for '${this.cwd}'.`;
  }
}

export class WorkspaceSearchIndexDestroyFailed extends Schema.TaggedError<WorkspaceSearchIndexDestroyFailed>()(
  "WorkspaceSearchIndexDestroyFailed",
  {
    cwd: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to destroy the workspace search index for '${this.cwd}'.`;
  }
}

export class WorkspaceSearchIndex extends Context.Service<
  WorkspaceSearchIndex,
  {
    readonly list: () => Effect.Effect<ProjectListEntriesResult, WorkspaceSearchIndexSearchFailed>;
    readonly search: (
      query: string,
      limit: number,
      kind?: ProjectEntryKind,
      imageOnly?: boolean,
    ) => Effect.Effect<ProjectSearchEntriesResult, WorkspaceSearchIndexSearchFailed>;
    readonly searchContents: (
      input: Omit<ProjectSearchContentsInput, "cwd">,
    ) => Effect.Effect<
      ProjectSearchContentsResult,
      WorkspaceSearchIndexScanTimedOut | WorkspaceSearchIndexSearchFailed
    >;
    readonly refresh: (mode?: "passive") => Effect.Effect<void, WorkspaceSearchIndexRefreshFailed>;
  }
>()("t3/workspace/WorkspaceSearchIndex") {}

// Only the host separator becomes `/`: on POSIX `\` is a file name character.
function toPosixPath(input: string, hostIsWindows: boolean): string {
  return hostIsWindows ? input.replaceAll("\\", "/") : input;
}

function trimDirectorySeparator(input: string): string {
  return input.endsWith("/") ? input.slice(0, -1) : input;
}

function parentPathOf(input: string): string | undefined {
  const separatorIndex = input.lastIndexOf("/");
  return separatorIndex === -1 ? undefined : input.slice(0, separatorIndex);
}

function toProjectEntry(item: MixedItem, hostIsWindows: boolean): ProjectEntry | null {
  const normalizedPath = trimDirectorySeparator(toPosixPath(item.item.relativePath, hostIsWindows));
  if (!normalizedPath) {
    return null;
  }

  return {
    path: normalizedPath,
    kind: item.type,
  };
}

function toFileEntry(item: FileItem, hostIsWindows: boolean): ProjectEntry | null {
  const normalizedPath = trimDirectorySeparator(toPosixPath(item.relativePath, hostIsWindows));
  return normalizedPath ? { path: normalizedPath, kind: "file" } : null;
}

function toDirectoryEntry(item: DirItem, hostIsWindows: boolean): ProjectEntry | null {
  const normalizedPath = trimDirectorySeparator(toPosixPath(item.relativePath, hostIsWindows));
  return normalizedPath ? { path: normalizedPath, kind: "directory" } : null;
}

function isLoneFuzzyPath(query: string): boolean {
  const trimmed = query.trim();
  return (
    !/\s/u.test(trimmed) &&
    (trimmed.startsWith("/") || (trimmed.endsWith("/") && !/^[*!\\]/u.test(trimmed)))
  );
}

type SearchPage<I> = { readonly items: ReadonlyArray<I>; readonly totalMatched: number };

function mapFileSearchResult(
  result: SearchPage<FileItem>,
  limit: number,
  hostIsWindows: boolean,
  imageOnly = false,
): ProjectSearchEntriesResult {
  const entries: ProjectEntry[] = [];
  // One entry past the limit is enough to report `truncated`.
  for (const item of result.items) {
    const entry = toFileEntry(item, hostIsWindows);
    if (!entry || (imageOnly && !isProjectFaviconPath(entry.path))) continue;
    entries.push(entry);
    if (entries.length > limit) break;
  }
  return {
    entries: entries.slice(0, limit),
    truncated: entries.length > limit || result.totalMatched > result.items.length,
  };
}

function mapDirectorySearchResult(
  result: SearchPage<DirItem>,
  limit: number,
  hostIsWindows: boolean,
): ProjectSearchEntriesResult {
  const entries = result.items.flatMap((item) => {
    const entry = toDirectoryEntry(item, hostIsWindows);
    return entry ? [entry] : [];
  });
  const rootDirectoryCount = result.items.some((item) => item.relativePath.length === 0) ? 1 : 0;
  return {
    entries: entries.slice(0, limit),
    truncated: result.totalMatched - rootDirectoryCount > limit,
  };
}

function mapMixedSearchResult(
  result: SearchPage<MixedItem>,
  limit: number,
  hostIsWindows: boolean,
): { readonly entries: ProjectEntry[]; readonly truncated: boolean } {
  const entries: ProjectEntry[] = [];
  for (const item of result.items) {
    const entry = toProjectEntry(item, hostIsWindows);
    if (entry) {
      entries.push(entry);
    }
    if (entries.length >= limit) {
      break;
    }
  }

  const rootDirectoryCount = result.items.some(
    (item) => item.type === "directory" && item.item.relativePath.length === 0,
  )
    ? 1
    : 0;
  return {
    entries,
    truncated: result.totalMatched - rootDirectoryCount > limit,
  };
}

const WORD_CHARACTER = /[\p{Letter}\p{Mark}\p{Number}_]/u;

function codePointAt(line: string, index: number): string | undefined {
  const codePoint = line.codePointAt(index);
  return codePoint === undefined ? undefined : String.fromCodePoint(codePoint);
}

function codePointBefore(line: string, index: number): string | undefined {
  if (index <= 0) return undefined;
  const previousCodeUnit = line.charCodeAt(index - 1);
  const previousIndex =
    previousCodeUnit >= 0xdc00 && previousCodeUnit <= 0xdfff ? index - 2 : index - 1;
  return codePointAt(line, previousIndex);
}

// fff's grep filter grammar. A glob needs a wildcard plus a `/` or a lettered `{a,b}`, so
// `api/users` is text but `(?i)api/users` is a glob. A word that starts with `\` is always text.
function isGrepGlob(word: string): boolean {
  const braces = /\{(.*)\}/s.exec(word)?.[1] ?? "";
  return (
    /[*?[{]/.test(word) && (word.includes("/") || (braces.includes(",") && /[A-Za-z]/.test(braces)))
  );
}

function isGrepFilterWord(word: string): boolean {
  if (word.startsWith("\\")) return false;
  if (word.startsWith("*")) return /^\*\.[^*?[{]+$/.test(word) || isGrepGlob(word);
  if (word.startsWith("!")) {
    const inner = word.slice(1);
    return (
      isGrepFilterWord(inner) || (Buffer.byteLength(inner) >= 3 && /[\p{L}\p{N}]/u.test(inner))
    );
  }
  if (word.startsWith("/")) return /[^/]/.test(word);
  return word.endsWith("/") || word.startsWith("type:") || isGrepGlob(word);
}

function insertRegexFlags(query: string, flags: string): string {
  const words = [...query.matchAll(/\S+/g)];
  // Keep leading file filters intact so fff still parses them as filters.
  const searchWord = words.find(
    ([word]) => isLonePathSearchWord(word, words.length) || !isGrepFilterWord(word),
  );
  if (!searchWord) return query;
  const flag = isGrepFilterWord(`${flags}${searchWord[0]}`) ? String.raw`\x00{0}${flags}` : flags;
  return `${query.slice(0, searchWord.index)}${flag}${query.slice(searchWord.index)}`;
}

// fff's Rust regex sees the `\r` of a CRLF line too; its `R` flag makes `^`, `$` and `.` treat
// CRLF as one line ending. Git's PCRE2 similarly needs `(*ANYCRLF)` before the pattern.
const GIT_GREP_CRLF_REGEX_PREFIX = "(*ANYCRLF)(?m)";

function withGitGrepCrlfRegex(query: string): string {
  // PCRE2 only accepts start-of-pattern options at the start. A query that sets its own keeps it.
  return query.startsWith("(*") ? query : `${GIT_GREP_CRLF_REGEX_PREFIX}${query}`;
}

// Keep internal CRLF flags out of the regex error shown to the user.
function stripInternalRegexFlags(error: string): string {
  return error.replaceAll("(?Ri)", "(?i)").replaceAll("(?R)", "");
}

const SIGNIFICANT_REGEX_WHITESPACE = /^ | $|  |\t/;

// fff trims and joins search words with one space before compiling a regex. Encode significant
// spaces and tabs in each search run while keeping file filter words separate, except in extended
// mode, escapes or braced syntax like a{1, 2}.
function preserveRegexWhitespace(query: string): string {
  if (!SIGNIFICANT_REGEX_WHITESPACE.test(query) || !query.trim()) return query;
  if (/\(\?[A-Za-z]*x|\\[ \t]/.test(query)) return query;
  // A literal \{ starts no quantifier. Pair off escaped backslashes before checking the brace.
  if (/(?<!\\)\{[^{}]*[ \t]/.test(query.replaceAll("\\\\", "_"))) return query;

  let result = "";
  let index = 0;
  let runStart = -1;
  let hasFilterEscape = false;

  const flushRun = (end: number) => {
    const raw = query.slice(runStart, end);
    if (hasFilterEscape || !SIGNIFICANT_REGEX_WHITESPACE.test(raw)) {
      result += raw;
    } else {
      const encoded = raw.replaceAll(" ", "\\x20").replaceAll("\t", "\\x09");
      result += isGrepFilterWord(encoded) ? `\\x00{0}${encoded}` : encoded;
    }
    runStart = -1;
    hasFilterEscape = false;
  };

  for (const match of query.matchAll(/\S+/g)) {
    const word = match[0];
    const wordStart = match.index;
    const wordEnd = wordStart + word.length;
    if (isGrepFilterWord(word)) {
      if (runStart >= 0) {
        // Keep one whitespace char adjacent to a filter as fff's token separator.
        const separatorStart = wordStart - 1;
        flushRun(separatorStart);
        result += query.slice(separatorStart, wordEnd);
      } else {
        result += query.slice(index, wordEnd);
      }
      index = wordEnd;
      continue;
    }
    if (runStart < 0) {
      const separatorEnd = index > 0 ? index + 1 : 0;
      result += query.slice(index, separatorEnd);
      runStart = separatorEnd;
    }
    if (/^\\[*!/]/.test(word)) hasFilterEscape = true;
    index = wordEnd;
  }

  if (runStart >= 0) {
    flushRun(query.length);
  } else {
    result += query.slice(index);
  }
  return result;
}

// fff greps a lone `src/` or `/src` folder word as text.
function isLonePathSearchWord(word: string, wordCount: number): boolean {
  return wordCount === 1 && /^\/.*[^/]|^[^*!].*\/$/s.test(word);
}

// Filter words as fff's plain mode reads them. Its regex mode also reads a brace glob without a `/`
// (`{a,b}`, `x{a,b}y`) as a filter, but plain mode searches it as text.
function isPlainGrepFilterWord(word: string, wordCount: number): boolean {
  if (wordCount === 1 || !isGrepFilterWord(word)) return false;
  return !isGrepGlob(word) || word.includes("/") || /^(?:!|\*\.)/.test(word);
}

function foldCaseForFffLiteralQuery(query: string): string {
  const matches = [...query.matchAll(/\P{White_Space}+/gu)];
  const wordCount = matches.length;
  let result = "";
  let index = 0;
  let runStart = -1;

  const flushRun = (end: number) => {
    const raw = query.slice(runStart, end);
    const encoded = foldCaseForLiteralSearch(raw).replace(/\p{White_Space}/gu, (character) => {
      const codePoint = character.codePointAt(0)!;
      return codePoint <= 0x7f
        ? `\\x${codePoint.toString(16).padStart(2, "0")}`
        : `\\u{${codePoint.toString(16)}}`;
    });
    result +=
      isGrepFilterWord(encoded) || /^(?:\\[*!/]|[!*])/.test(encoded)
        ? `\\x00{0}${encoded}`
        : encoded;
    runStart = -1;
  };

  for (const match of matches) {
    const word = match[0];
    const wordStart = match.index;
    const wordEnd = wordStart + word.length;
    if (isPlainGrepFilterWord(word, wordCount)) {
      // Lowercased as in plain mode: fff matches path globs and non-ASCII exclusions by case.
      if (runStart >= 0) {
        const separatorStart = wordStart - 1;
        flushRun(separatorStart);
        result += query.slice(separatorStart, wordEnd).toLowerCase();
      } else {
        result += query.slice(index, wordEnd).toLowerCase();
      }
      index = wordEnd;
      continue;
    }
    if (runStart < 0) {
      const separatorEnd = index > 0 ? index + 1 : 0;
      result += query.slice(index, separatorEnd);
      runStart = separatorEnd;
    }
    index = wordEnd;
  }

  if (runStart >= 0) {
    flushRun(query.length);
  } else {
    result += query.slice(index);
  }
  return result;
}

function buildContentSearchQuery(input: Omit<ProjectSearchContentsInput, "cwd">): {
  readonly searchQuery: string;
  readonly regexMode: boolean;
} {
  if (input.useRegex) {
    const query = preserveRegexWhitespace(input.query);
    return {
      searchQuery: insertRegexFlags(query, input.caseSensitive ? "(?R)" : "(?Ri)"),
      regexMode: true,
    };
  }
  if (!input.caseSensitive && foldsCase(input.query)) {
    return { searchQuery: foldCaseForFffLiteralQuery(input.query), regexMode: true };
  }
  const lone = input.query.trim();
  // fff would filter files by a lone `!user` or `src/*` as well. Behind an escape it is only text.
  if (!/\s/.test(lone) && isGrepFilterWord(lone)) {
    // In regex mode fff turns every `\n` into a line break, even behind an escaped backslash.
    const text = input.caseSensitive
      ? escapeRegExp(lone).replaceAll("\\n", "\\[n]")
      : foldCaseForLiteralSearch(lone);
    return { searchQuery: `\\x00{0}${text}`, regexMode: true };
  }
  return {
    searchQuery: input.caseSensitive ? input.query : input.query.toLowerCase(),
    regexMode: false,
  };
}

// fff's plain search only folds ASCII, so accented letters need an explicit regex pattern.
// Only search words are checked; filter words (`src/`, `*.rs`, `type:rust`) are left to fff.
function foldsCase(query: string): boolean {
  const words = [...query.matchAll(/\P{White_Space}+/gu)].map(([word]) => word);
  for (const word of words) {
    if (isPlainGrepFilterWord(word, words.length)) continue;
    for (const letter of word) {
      if (letter > "\x7f" && caseForms(letter).length > 1) return true;
    }
  }
  return false;
}

function caseForms(letter: string): ReadonlyArray<string> {
  const lower = letter.toLowerCase();
  const upper = letter.toUpperCase();
  if (upper === "Σ") return ["Σ", "σ", "ς"];
  if (lower === "ß") return ["ß", "ẞ"];
  const forms = [letter];
  if (lower !== letter) forms.push(lower);
  // Don't turn a literal letter into a different word (for example, ß into SS).
  if (upper !== letter && upper !== lower && upper.toLowerCase() === lower) forms.push(upper);
  return forms;
}

function foldCaseForLiteralSearch(query: string): string {
  return Array.from(query, (letter) => {
    if (/[a-z]/i.test(letter)) return `[${letter.toLowerCase()}${letter.toUpperCase()}]`;
    const forms = caseForms(letter);
    return forms.length === 1 ? escapeRegExp(letter) : `(?:${forms.map(escapeRegExp).join("|")})`;
  }).join("");
}

const BARE_WORD = /^[\p{Letter}\p{Mark}\p{Number}_]+$/u;
const REGEX_ASSERTIONS_ONLY = /^(?:[$^]|\\[AbBz])*$/;
const REGEX_WORD_BRANCH = /^(?:[\p{Letter}\p{Mark}\p{Number}_]\+?)+$/u;

function simplifyWholeWordRegex(query: string): string | undefined {
  const branches = query.split("|").filter((branch) => !REGEX_ASSERTIONS_ONLY.test(branch));
  if (branches.length > 1 && branches.every((branch) => BARE_WORD.test(branch))) {
    // git grep and fff pick the first alternative before the whole-word check rejects a prefix.
    return branches.sort((left, right) => right.length - left.length).join("|");
  }
  return branches.every((branch) => REGEX_WORD_BRANCH.test(branch))
    ? branches.join("|")
    : undefined;
}

// fff's regexes search bytes and have no lookaround, so the edges of a non-ASCII word are spelled
// out: the line's edge, a character that is not a word character, or bytes that are not UTF-8.
// Those decode to U+FFFD, which the JS word check takes for a boundary. No class may match the
// newline: fff's searcher takes it that a match stays within its line.
const CONTINUATION = String.raw`[\x80-\xBF]`;
const NON_WORD = String.raw`(?u:[^\p{L}\p{M}\p{N}_\x0a])`;
const BAD_SECOND_OF_3 = String.raw`(?:\xE0[\x80-\x9F]|\xED[\xA0-\xBF])`;
const BAD_SECOND_OF_4 = String.raw`(?:\xF0[\x80-\x8F]|\xF4[\x90-\xBF])`;
// Bytes before the word that do not end a character: a lead byte, or continuation bytes that are
// too few or too many for the byte in front of them.
const ILL_FORMED_BEFORE = [
  String.raw`[\xC0-\xFF]`,
  String.raw`(?:^|[^\x80-\xBF\xC2-\xF4\x0a])${CONTINUATION}{1,3}`,
  String.raw`[\xC2-\xDF]${CONTINUATION}{2,3}`,
  String.raw`[\xE0-\xEF](?:${CONTINUATION}|${CONTINUATION}{3})`,
  String.raw`[\xF0-\xF4]${CONTINUATION}{1,2}`,
  String.raw`${CONTINUATION}{4}`,
  String.raw`${BAD_SECOND_OF_3}${CONTINUATION}`,
  String.raw`${BAD_SECOND_OF_4}${CONTINUATION}{2}`,
].join("|");
// Bytes after the word that do not start a character: a byte that leads nothing, or a lead byte
// without its continuation bytes.
const NO_CONTINUATION = String.raw`(?:$|[^\x80-\xBF\x0a])`;
const ILL_FORMED_AFTER = [
  String.raw`[\x80-\xC1\xF5-\xFF]`,
  String.raw`[\xC2-\xF4]${NO_CONTINUATION}`,
  String.raw`[\xE0-\xF4]${CONTINUATION}${NO_CONTINUATION}`,
  String.raw`[\xF0-\xF4]${CONTINUATION}{2}${NO_CONTINUATION}`,
  BAD_SECOND_OF_3,
  BAD_SECOND_OF_4,
].join("|");
const WORD_START = `(?:^|${NON_WORD}|${ILL_FORMED_BEFORE})`;
const WORD_END = `(?:$|${NON_WORD}|${ILL_FORMED_AFTER})`;

interface WholeWordPrefilter {
  // The regex fff searches with, which leaves out lines that hold the word only inside longer ones.
  readonly pattern: string;
  // Finds the word in a returned line; fff's own ranges for `pattern` take in the edges.
  readonly word: RegExp;
  // The JS check's boundaries, for truncated lines and files.
  readonly exact: string;
  // Queries with a space keep overlapping hits, as plain search does: `a a` is in `a a a` twice.
  readonly overlapping: boolean;
}

// The ends of "user.id" and "WHERE thread" need word boundaries just like a bare word. File filters
// around the text (`src/ WHERE thread *.sql`) stay apart for fff. Leave filters inside the text,
// escapes (such as \n) and unusual spacing to its query parser.
function splitWholeWordQuery({
  wholeWord,
  useRegex,
  caseSensitive,
  query,
}: Omit<ProjectSearchContentsInput, "cwd">) {
  const words = query.split(" ");
  if (!wholeWord || useRegex || words.some((word) => word === "" || /[\s\u0085\\]/u.test(word))) {
    return undefined;
  }
  const isFilter = (word: string) => isPlainGrepFilterWord(word, words.length);
  // Plain search lowercases the query first, which makes TYPE:sql a filter.
  if (words.some((word) => isFilter(word) !== isFilter(word.toLowerCase()))) return undefined;
  const start = words.findIndex((word) => !isFilter(word));
  const end = words.findLastIndex((word) => !isFilter(word)) + 1;
  const textWords = words.slice(Math.max(0, start), end);
  const text = textWords.join(" ");
  if (
    textWords.some(isGrepFilterWord) ||
    !WORD_CHARACTER.test(codePointAt(text, 0) ?? "") ||
    !WORD_CHARACTER.test(codePointBefore(text, text.length) ?? "")
  ) {
    return undefined;
  }
  const filters = [...words.slice(0, start), ...words.slice(end)];
  return { text, filters: filters.map((word) => (caseSensitive ? word : word.toLowerCase())) };
}

function buildWholeWordPrefilter(
  input: Omit<ProjectSearchContentsInput, "cwd">,
  { text, filters }: NonNullable<ReturnType<typeof splitWholeWordQuery>>,
): WholeWordPrefilter {
  // fff splits a regex at spaces and could read the pieces, or a pattern holding a/b, as filters.
  // Filters go first: fff takes far longer over a regex with a filter after it.
  const asQuery = (pattern: string) =>
    [...filters, `\\x00{0}${pattern.replaceAll(" ", "\\x20")}`].join(" ");
  const hasSpace = input.query.includes(" ");
  if (/^\p{ASCII}+$/u.test(text)) {
    const escaped = escapeRegExp(text);
    const flags = `${input.caseSensitive ? "" : "i"}-u`;
    const exact = asQuery(`${WORD_START}(?${flags}:${escaped})${WORD_END}`);
    return {
      // `-u` keeps `\b` and `i` to ASCII: plain search does not fold `ſ` or `K`, and any non-ASCII
      // neighbour stays a candidate. A query with a space searches for the exact edges right
      // away, which takes slightly longer but never needs a second scan.
      pattern: hasSpace ? exact : asQuery(`(?${flags})\\b${escaped}\\b`),
      // No `u` flag: with it, `i` would fold `ſ` and `K` onto ASCII letters.
      word: new RegExp(escaped, input.caseSensitive ? "g" : "gi"),
      exact,
      overlapping: hasSpace,
    };
  }
  const { searchQuery, regexMode } = buildContentSearchQuery({ ...input, query: text });
  const literal = regexMode ? searchQuery : escapeRegExp(searchQuery);
  // As plain search does: fff folds ASCII letters only, and not at all while an uppercase
  // character is left in the lowercased query.
  const word =
    input.caseSensitive || regexMode || /\p{Uppercase}/u.test(searchQuery)
      ? literal
      : literal.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);
  const pattern = asQuery(`${WORD_START}${word}${WORD_END}`);
  return {
    pattern,
    word: new RegExp(word, "gu"),
    exact: pattern,
    overlapping: hasSpace && !regexMode,
  };
}

// Patterns that only match word characters need the exact outer boundaries. Other patterns can
// match punctuation at either edge, so include the native boundary assertion for those matches.
function buildWholeWordRegex(searchQuery: string, wordOnly: boolean): string {
  if (wordOnly) return `${WORD_START}(?:${searchQuery})${WORD_END}`;
  return `(?:(?u:\\b)|${WORD_START})(?:${searchQuery})(?:(?u:\\b)|${WORD_END})`;
}

// Edges for the search itself, so lines that hold the regex only inside longer words do not use up
// a file's 100 matches. They are zero-width, so the ranges fff reports stay the regex's own, and
// they fail only between two ASCII word characters: every edge the JS word check takes passes, and
// that check still decides on a neighbour that is not ASCII.
const REGEX_WORD_START = String.raw`(?-u:\b{start-half}|\b)`;
const REGEX_WORD_END = String.raw`(?-u:\b{end-half}|\b)`;

// fff takes filter words (`*.ts`, `!dist`, `src/`, `{a,b}.ts`, `type:rust`) out of a query word by
// word before it compiles the rest. Wrapping changes the first and last word, so a query is wrapped
// only when both are search text either way. A word that starts with a backslash is never a filter
// to fff, hence the leading `\x00{0}`, which matches nothing.
function buildWholeWordRegexPrefilter(searchQuery: string): string | undefined {
  // Rust and JS disagree on whether U+0085 and U+FEFF are whitespace. With the `x` flag, a `#`
  // comment would take in the closing edge.
  if (/[\u0085\uFEFF]|\(\?[A-Za-z-]*x/.test(searchQuery)) return undefined;
  const words = searchQuery.trim().split(/\s+/);
  const isFilterWord = (word: string) => {
    const braces = /\{(.*)\}/s.exec(word)?.[1] ?? "";
    return /^[*!]|\/|^type:/.test(word) || (braces.includes(",") && /[A-Za-z]/.test(braces));
  };
  const last = words.at(-1)!;
  if (isFilterWord(words[0]!) || isFilterWord(last)) return undefined;
  // The wrapped last word ends in the edge's braces, which would make a glob of `{2,`.
  if (words.length > 1 && /\{.*,/s.test(last)) return undefined;
  return String.raw`\x00{0}${REGEX_WORD_START}(?:${words.join(" ")})${REGEX_WORD_END}`;
}

// fff cuts `lineContent` at this many bytes, at a character boundary, and reports no ranges past it.
const FFF_LINE_PREVIEW_BYTES = 512;

function mayHaveMoreLineContent(line: string): boolean {
  return Buffer.byteLength(line) > FFF_LINE_PREVIEW_BYTES - 4;
}

// The Git fallback passes the full line so a preview cut cannot create a word boundary.
// With `wholeWord`, a rejected hit is retried one character on, so `a-a` still finds the
// overlapping whole word in `xa-a-a`.
function findWordRanges(
  line: string,
  word: RegExp,
  wholeWord: boolean,
  previewLength = line.length,
  overlapping = false,
): Array<{ readonly start: number; readonly end: number }> {
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  word.lastIndex = 0;
  for (let match = word.exec(line); match !== null; match = word.exec(line)) {
    const range = { start: match.index, end: match.index + match[0].length };
    const accepted = !wholeWord || isWholeWordRange(line, range);
    if (accepted) ranges.push(range);
    if (!accepted || overlapping) {
      word.lastIndex = range.start + (codePointAt(line, range.start)?.length ?? 1);
    }
    // Past the preview we only need the first valid hit to keep the line.
    if (word.lastIndex >= previewLength && ranges.length > 0) break;
  }
  return ranges;
}

function mapContentMatchRanges(
  line: string,
  byteRanges: ReadonlyArray<readonly [number, number]>,
  rawLine?: Buffer,
): Array<{ readonly start: number; readonly end: number }> {
  if (!rawLine && !/[^\x00-\x7f]/.test(line)) {
    const clamp = (offset: number) => Math.max(0, Math.min(line.length, offset));
    return byteRanges.map(([start, end]) => ({ start: clamp(start), end: clamp(end) }));
  }
  const lineBytes = rawLine ?? Buffer.from(line);
  let decodedBytes = 0;
  let decodedLength = 0;
  const toStringIndex = (byteOffset: number) => {
    const end = Math.max(0, Math.min(lineBytes.length, byteOffset));
    // Reuse the previous prefix only at a UTF-8 boundary. A partial character decodes as U+FFFD.
    if (end < decodedBytes || (end < lineBytes.length && (lineBytes[end]! & 0xc0) === 0x80)) {
      return Math.min(line.length, lineBytes.toString("utf8", 0, end).length);
    }
    decodedLength += lineBytes.toString("utf8", decodedBytes, end).length;
    decodedBytes = end;
    return Math.min(line.length, decodedLength);
  };
  return byteRanges.map(([startByte, endByte]) => ({
    start: toStringIndex(startByte),
    end: toStringIndex(endByte),
  }));
}

// fff reports raw file byte offsets in matchRanges, while invalid UTF-8 expands to 3-byte U+FFFD in lineContent.
const readRawLinesForMatches = Effect.fn("WorkspaceSearchIndex.readRawLinesForMatches")(function* (
  cwd: string,
  path: Path.Path,
  items: ReadonlyArray<GrepMatch>,
  byteLimit = FFF_LINE_PREVIEW_BYTES,
) {
  return yield* Effect.promise(async (signal) => {
    const rawLines = new Map<GrepMatch, Buffer>();
    const buffer = Buffer.allocUnsafe(byteLimit);
    for (const [relativePath, fileMatches] of Map.groupBy(items, (match) => match.relativePath)) {
      if (signal.aborted) break;
      try {
        const handle = await NodeFSP.open(path.join(cwd, relativePath), "r");
        try {
          let windowStart = 0;
          let windowSize = 0;
          for (const match of fileMatches) {
            const offset = match.byteOffset - windowStart;
            const cached =
              offset >= 0 && offset < windowSize ? buffer.subarray(offset, windowSize) : undefined;
            // A partial trailing line still needs its own full preview.
            const reused = cached?.includes(0x0a) ? cached : undefined;
            let read = reused ? buffer.length : 0;
            while (read < buffer.length && !signal.aborted) {
              const { bytesRead } = await handle.read(
                buffer,
                read,
                buffer.length - read,
                match.byteOffset + read,
              );
              if (bytesRead === 0) break;
              read += bytesRead;
            }
            if (signal.aborted) break;
            if (!reused) {
              windowStart = match.byteOffset;
              windowSize = read;
            }
            const slice = reused ?? buffer.subarray(0, read);
            const lf = slice.indexOf(0x0a);
            const atLineEnd = lf !== -1 || read < buffer.length;
            let raw = lf === -1 ? slice : slice.subarray(0, lf);
            if (atLineEnd) while (raw.at(-1) === 0x0d) raw = raw.subarray(0, -1);
            const decoded = raw.toString("utf8");
            const mayBeTruncated = !atLineEnd || byteLimit > FFF_LINE_PREVIEW_BYTES;
            if (
              (mayBeTruncated
                ? decoded.startsWith(match.lineContent)
                : decoded === match.lineContent) &&
              match.matchRanges.every(([, end]) => end <= raw.length)
            ) {
              rawLines.set(match, Buffer.from(raw));
            }
          }
        } finally {
          await handle.close();
        }
      } catch {
        // Missing or unreadable files fall back to Buffer.from(match.lineContent).
      }
    }
    return rawLines;
  });
});

function escapeRegExp(input: string): string {
  return input.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}

// Git before 2.55 reports wrong `--column` values for every match after a line's first, so
// later matches are found by their text, searching on from the end of the previous one.
function locateRegexMatches(
  line: string,
  matches: { readonly column: number; readonly texts: ReadonlyArray<string> } | undefined,
): Array<{ readonly start: number; readonly end: number }> {
  if (!matches) return [];
  const lineBytes = Buffer.from(line);
  const toStringIndex = (byteOffset: number) => lineBytes.subarray(0, byteOffset).toString().length;
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  // The column counts the file's bytes; invalid UTF-8 decodes to U+FFFD, never fewer bytes, so the
  // column can only land early and the first match is found by its text from there too.
  const firstStart = toStringIndex(matches.column - 1);
  for (const text of matches.texts) {
    const start = line.indexOf(text, ranges.length > 0 ? ranges.at(-1)!.end : firstStart);
    if (start >= 0) {
      ranges.push({ start, end: start + text.length });
    } else if (ranges.length === 0) {
      // Git outside a UTF-8 locale can match part of a character, whose bytes decode to U+FFFD.
      const endByte = matches.column - 1 + Buffer.byteLength(text);
      ranges.push({ start: firstStart, end: toStringIndex(endByte) });
    } else {
      break;
    }
  }
  return ranges;
}

// `git grep -z` records: NUL-terminated metadata fields (filenames may contain LF), then LF-terminated text.
function* parseGitGrepRecords(
  stdout: string,
  fieldCount: number,
  truncated: boolean,
): Generator<Array<string>> {
  let offset = 0;
  while (offset < stdout.length) {
    const fields: Array<string> = [];
    let complete = true;
    for (let index = 0; index < fieldCount - 1; index += 1) {
      const delimiter = stdout.indexOf("\0", offset);
      if (delimiter === -1) {
        complete = false;
        break;
      }
      fields.push(stdout.slice(offset, delimiter));
      offset = delimiter + 1;
    }
    if (!complete) break;
    const lineEnd = stdout.indexOf("\n", offset);
    if (lineEnd === -1) {
      if (truncated) break;
      fields.push(stdout.slice(offset));
      yield fields;
      break;
    }
    fields.push(stdout.slice(offset, lineEnd));
    yield fields;
    offset = lineEnd + 1;
  }
}

// Post-filter whole words: consuming boundary regexes swallow adjacent separators and widen ranges; \b misses punctuation edges.
function isWholeWordRange(
  line: string,
  range: { readonly start: number; readonly end: number },
): boolean {
  if (range.end <= range.start) return false;
  const isWord = (character: string | undefined) =>
    character !== undefined && WORD_CHARACTER.test(character);
  const leftIsBoundary =
    range.start === 0 ||
    !isWord(codePointBefore(line, range.start)) ||
    !isWord(codePointAt(line, range.start));
  const rightIsBoundary =
    range.end >= line.length ||
    !isWord(codePointAt(line, range.end)) ||
    !isWord(codePointBefore(line, range.end));
  return leftIsBoundary && rightIsBoundary;
}

function withDirectoryAncestors(entries: ReadonlyArray<ProjectEntry>): ProjectEntry[] {
  const entryByPath = new Map(entries.map((entry) => [entry.path, entry]));
  // An indexed parent may still need its own ancestors. Stop only at an expanded chain.
  const expanded = new Set<string>();
  for (const entry of entries) {
    let parentPath = parentPathOf(entry.path);
    while (parentPath && !expanded.has(parentPath)) {
      expanded.add(parentPath);
      if (!entryByPath.has(parentPath)) {
        entryByPath.set(parentPath, { path: parentPath, kind: "directory" });
      }
      parentPath = parentPathOf(parentPath);
    }
  }
  return [...entryByPath.values()];
}

interface ScannedDirectory {
  readonly directory: string;
  readonly links: ReadonlyArray<ProjectEntry>;
  /** Every symlink in the folder, including ones dropped for leaving the workspace. */
  readonly linkPaths: ReadonlyArray<string>;
  /** A nested repository (or the workspace's own), whose ignore rules own what is below it. */
  readonly isRepository: boolean;
  readonly ignoreFile: string | undefined;
  /**
   * The folder's identity and change times, taken before it was read. A later scan reuses this
   * read while the stamp still matches. Undefined when no scan could rely on it.
   */
  readonly stamp: string | undefined;
}

/**
 * fff reports no event for a folder moved in holding nothing but links, so a rescan cannot go
 * by which paths watch events name. Adding, removing or replacing an entry changes its folder's
 * times, and a folder moved in over another has a different inode.
 */
function readDirectoryStamp(absolutePath: string, settledBefore: number): string | undefined {
  try {
    const info = NodeFS.statSync(absolutePath, { throwIfNoEntry: false });
    if (info === undefined || Math.max(info.mtimeMs, info.ctimeMs) >= settledBefore) {
      return undefined;
    }
    return `${info.dev}:${info.ino}:${info.mtimeMs}:${info.ctimeMs}`;
  } catch {
    return undefined;
  }
}

const joinEntryPath = (directory: string, name: string) =>
  directory ? `${directory}/${name}` : name;

/**
 * fff skips symlinks, and `followSymlinks` drops file links, dedupes folder links, and walks out
 * of the workspace. So links are read from the folders fff already indexed (ignore rules applied),
 * without descending into them, and kept only when they resolve inside the workspace.
 *
 * Untraced: it runs once per indexed folder, under `WorkspaceSearchIndex.scanSymlinkEntries`' span.
 */
const scanDirectory = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
  root: string,
  directory: string,
  stamp: string | undefined,
) {
  // Effect's readDirectory returns bare names; one lstat per child would cost far more.
  const children = yield* Effect.promise(() =>
    NodeFSP.readdir(path.join(cwd, directory), { withFileTypes: true }).catch(() => undefined),
  );
  let readable = children !== undefined;
  const links: ProjectEntry[] = [];
  const linkPaths: string[] = [];
  let isRepository = false;
  let ignoreFile: string | undefined;
  for (const child of children ?? []) {
    if (child.name === ".git") isRepository = true;
    if (child.name === ".ignore" && child.isFile()) {
      ignoreFile = yield* fileSystem
        .readFileString(path.join(cwd, directory, child.name))
        .pipe(Effect.orElseSucceed(() => undefined));
      if (ignoreFile === undefined) readable = false;
    }
    if (!child.isSymbolicLink()) continue;
    const entryPath = joinEntryPath(directory, child.name);
    linkPaths.push(entryPath);
    const absolutePath = path.join(cwd, entryPath);
    const target = yield* Effect.all([
      fileSystem.realPath(absolutePath),
      fileSystem.stat(absolutePath),
    ]).pipe(Effect.orElseSucceed(() => undefined));
    if (!target) continue;
    const relative = path.relative(root, target[0]);
    if (
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative) ||
      relative.split(path.sep).includes(".git") ||
      (target[1].type !== "Directory" && target[1].type !== "File")
    ) {
      continue;
    }
    links.push({ path: entryPath, kind: target[1].type === "Directory" ? "directory" : "file" });
  }
  return {
    directory,
    links,
    linkPaths,
    isRepository,
    ignoreFile,
    stamp: readable ? stamp : undefined,
  } satisfies ScannedDirectory;
});

/** Whether `entryPath` is `directory` itself or below it. */
const isWithin = (entryPath: string, directory: string) =>
  directory === "" || entryPath.startsWith(`${directory}/`);

/**
 * fff reads `.ignore` files alongside git's rules, and like ripgrep the nearest one that matches
 * decides, ahead of any `.gitignore`. `ignoreFiles` is ordered deepest folder first.
 */
function decideByIgnoreFiles(
  entry: ProjectEntry,
  ignoreFiles: ReadonlyArray<{ readonly directory: string; readonly file: IgnoreFile }>,
): IgnoreDecision | undefined {
  for (const { directory, file } of ignoreFiles) {
    if (!isWithin(entry.path, directory) || entry.path === directory) continue;
    const relative = directory ? entry.path.slice(directory.length + 1) : entry.path;
    // Like git and ripgrep, a link is never a folder to a folder-only rule, whatever it targets.
    const decision = file.decide(relative, false);
    if (decision) return decision;
  }
  return undefined;
}

const GLOB_WORD = /[*?]|\{[^}]*,/;
const EXTENSION_GLOB = /^\*\.([^*?{}/]+)$/;

// fff matches plain words smart-case but globs case-sensitively, so only plain words fold.
function lowercasePlainWords(query: string): string {
  return query.replace(/\S+/g, (word) => (GLOB_WORD.test(word) ? word : word.toLowerCase()));
}

/**
 * Reads filter words out of a query the way fff does: bare `*.ext` words are case-insensitive
 * extensions ORed together, other globs must each match the whole path, and a leading `!`
 * excludes paths matching the rest of the word.
 */
function parseGlobQuery(query: string) {
  const extensions: string[] = [];
  const filters: Array<(path: string) => boolean> = [];
  const fuzzy: string[] = [];
  for (const word of query.split(/\s+/).filter(Boolean)) {
    // fff reads `!` plus fewer than three characters as ordinary text, not an exclusion.
    if (word.startsWith("!") && word.length > 3) {
      const excluded = exclusionMatcher(word.slice(1));
      filters.push((path) => !excluded(path));
      continue;
    }
    const extension = EXTENSION_GLOB.exec(word)?.[1];
    if (extension) extensions.push(`.${extension.toLowerCase()}`);
    else if (GLOB_WORD.test(word)) filters.push(globMatcher(word));
    else fuzzy.push(word);
  }
  return {
    fuzzy,
    matches: (path: string) => {
      if (extensions.length > 0) {
        const lower = path.toLowerCase();
        let matchedExtension = false;
        for (let i = 0; i < extensions.length; i += 1) {
          if (lower.endsWith(extensions[i]!)) {
            matchedExtension = true;
            break;
          }
        }
        if (!matchedExtension) return false;
      }
      for (let i = 0; i < filters.length; i += 1) {
        if (!filters[i]!(path)) return false;
      }
      return true;
    },
  };
}

function exclusionMatcher(word: string): (path: string) => boolean {
  const extension = EXTENSION_GLOB.exec(word)?.[1]?.toLowerCase();
  if (extension) return (path) => path.toLowerCase().endsWith(`.${extension}`);
  if (GLOB_WORD.test(word)) return globMatcher(word);
  const needle = word.toLowerCase();
  // fff reads a word with a leading or trailing slash as whole folder names.
  if (needle.startsWith("/") || needle.endsWith("/")) {
    const folders = `/${needle.replace(/^\/+|\/+$/g, "")}/`;
    return (path) => `/${path.toLowerCase()}`.includes(folders);
  }
  return (path) => path.toLowerCase().includes(needle);
}

type GlobToken =
  | { readonly kind: "literal"; readonly value: string }
  | { readonly kind: "any"; readonly count: number }
  | { readonly kind: "star" }
  | { readonly kind: "folders" }
  | { readonly kind: "alternatives"; readonly options: ReadonlyArray<ReadonlyArray<GlobToken>> };

function maxAlternativeDepth(tokens: ReadonlyArray<GlobToken>): number {
  let max = 0;
  for (const token of tokens) {
    if (token.kind !== "alternatives") continue;
    for (const option of token.options) {
      if (option.length === 0) continue;
      const depth = 1 + maxAlternativeDepth(option);
      if (depth > max) max = depth;
    }
  }
  return max;
}

function minTokenLength(tokens: ReadonlyArray<GlobToken>): number {
  let total = 0;
  for (const token of tokens) {
    if (token.kind === "literal") total += token.value.length;
    else if (token.kind === "any") total += token.count;
    else if (token.kind === "alternatives" && token.options.length > 0) {
      let shortest = Number.POSITIVE_INFINITY;
      for (const option of token.options) {
        const len = minTokenLength(option);
        if (len < shortest) shortest = len;
      }
      total += shortest;
    }
  }
  return total;
}

// fff's `*` and `?` cross folders, and `?` consumes one UTF-8 byte. Matching tracks every
// reachable path offset at once, so a typed glob costs its length times the path length,
// however many wildcards or braces it has.
function globMatcher(glob: string): (path: string) => boolean {
  if (glob.includes("?")) {
    const match = compileGlobMatcher(globBytes(glob));
    return (path) => match(globBytes(path));
  }
  return compileGlobMatcher(glob);
}

function compileGlobMatcher(glob: string): (path: string) => boolean {
  const tokens = parseGlob(glob, 0, glob.length, 0);
  if (tokens.length === 0) return (path) => path.length === 0;
  const firstToken = tokens[0]!;
  if (tokens.length === 1) {
    if (firstToken.kind === "literal") {
      const literal = firstToken.value;
      return (path) => path === literal;
    }
    if (firstToken.kind === "star") return () => true;
  }
  if (tokens.length === 2 && firstToken.kind === "folders" && tokens[1]!.kind === "literal") {
    const literal = tokens[1]!.value;
    const slashLiteral = `/${literal}`;
    return (path) => path === literal || path.endsWith(slashLiteral);
  }
  const lastToken = tokens[tokens.length - 1]!;
  const lastIsLiteralAlternatives =
    lastToken.kind === "alternatives" &&
    lastToken.options.length > 0 &&
    lastToken.options.every(
      (option) => option.length === 0 || (option.length === 1 && option[0]!.kind === "literal"),
    );
  const foldedSuffixLiteral =
    lastIsLiteralAlternatives && tokens.length >= 2 && tokens[tokens.length - 2]!.kind === "literal"
      ? (tokens[tokens.length - 2]! as { readonly value: string }).value
      : null;
  const rawSuffixOptions = lastIsLiteralAlternatives
    ? lastToken.options
        .map(
          (option) =>
            (foldedSuffixLiteral ?? "") +
            (option.length === 1 ? (option[0]! as { readonly value: string }).value : ""),
        )
        .toSorted((left, right) => left.length - right.length)
    : null;
  if (
    rawSuffixOptions !== null &&
    (tokens.length === 1 || (tokens.length === 2 && foldedSuffixLiteral !== null))
  ) {
    return (path) => rawSuffixOptions.includes(path);
  }

  const minLength = minTokenLength(tokens);
  const suffixTokenCount =
    rawSuffixOptions !== null
      ? foldedSuffixLiteral !== null
        ? 2
        : 1
      : lastToken.kind === "literal"
        ? 1
        : 0;
  const requiredPrefix = firstToken.kind === "literal" ? firstToken.value : null;
  const requiredSuffix = lastToken.kind === "literal" ? lastToken.value : null;
  const requiredSuffixOptions =
    rawSuffixOptions !== null && rawSuffixOptions.every((option) => option.length > 0)
      ? rawSuffixOptions
      : null;
  const bodyEnd = tokens.length - suffixTokenCount;
  const requiredSubstrings: string[] = [];
  let onlyStarAndLiteral = true;
  for (let i = requiredPrefix !== null ? 1 : 0; i < bodyEnd; i += 1) {
    const token = tokens[i]!;
    if (token.kind === "literal") {
      if (token.value.length > 0) requiredSubstrings.push(token.value);
    } else if (token.kind !== "star") {
      onlyStarAndLiteral = false;
    }
  }
  const canMatchDirectly =
    onlyStarAndLiteral &&
    (rawSuffixOptions === null || (bodyEnd > 0 && tokens[bodyEnd - 1]!.kind === "star"));
  if (canMatchDirectly) {
    const suffixChoices = rawSuffixOptions;
    if (
      requiredPrefix === null &&
      requiredSubstrings.length === 0 &&
      requiredSuffix !== null &&
      tokens.length === 2 &&
      firstToken.kind === "star"
    ) {
      return (path) => path.endsWith(requiredSuffix);
    }
    if (
      requiredSuffix === null &&
      suffixChoices === null &&
      requiredSubstrings.length === 0 &&
      requiredPrefix !== null &&
      tokens.length === 2 &&
      lastToken.kind === "star"
    ) {
      return (path) => path.startsWith(requiredPrefix);
    }
    return (path) => {
      if (path.length < minLength) return false;
      let pos = 0;
      if (requiredPrefix !== null) {
        if (!path.startsWith(requiredPrefix)) return false;
        pos = requiredPrefix.length;
      }
      let maxEnd = path.length;
      if (requiredSuffix !== null) {
        if (!path.endsWith(requiredSuffix)) return false;
        maxEnd = path.length - requiredSuffix.length;
      } else if (suffixChoices !== null) {
        let matchedLength = -1;
        for (let i = 0; i < suffixChoices.length; i += 1) {
          const suffix = suffixChoices[i]!;
          if (path.endsWith(suffix)) {
            matchedLength = suffix.length;
            break;
          }
        }
        if (matchedLength === -1) return false;
        maxEnd = path.length - matchedLength;
      }
      if (pos > maxEnd) return false;
      for (let i = 0; i < requiredSubstrings.length; i += 1) {
        const sub = requiredSubstrings[i]!;
        const found = path.indexOf(sub, pos);
        if (found === -1 || found + sub.length > maxEnd) return false;
        pos = found + sub.length;
      }
      return true;
    };
  }

  const slotCount = (maxAlternativeDepth(tokens) + 1) * 2;
  let slab = new Uint8Array(0);
  let stride = 0;
  let resultMin = 0;
  let resultMax = 0;

  // `slab[reachBase + offset]` is 1 when the tokens so far can end at that path offset.
  const matchTokens = (
    stepTokens: ReadonlyArray<GlobToken>,
    path: string,
    initialReachBase: number,
    len: number,
    depth: number,
    min: number,
    max: number,
  ): number => {
    const pathLen = len - 1;
    const slotA = depth * 2 * stride;
    const slotB = slotA + stride;
    let reachBase = initialReachBase;
    let otherBase = reachBase === slotA ? slotB : slotA;
    let rMin = min;
    let rMax = max;

    for (const token of stepTokens) {
      if (token.kind === "star") {
        if (rMin > 0) slab.fill(0, otherBase, otherBase + rMin);
        slab.fill(1, otherBase + rMin, otherBase + len);
        const prev = reachBase;
        reachBase = otherBase;
        otherBase = prev;
        rMax = pathLen;
        continue;
      }
      slab.fill(0, otherBase, otherBase + len);
      let nMin = -1;
      let nMax = -1;
      if (token.kind === "literal") {
        const value = token.value;
        const vLen = value.length;
        const limit = pathLen - vLen;
        if (rMin <= limit) {
          if (rMin === rMax) {
            if (path.startsWith(value, rMin)) {
              const endOffset = rMin + vLen;
              slab[otherBase + endOffset] = 1;
              nMin = endOffset;
              nMax = endOffset;
            }
          } else {
            const maxStart = rMax < limit ? rMax : limit;
            for (
              let offset = path.indexOf(value, rMin);
              offset !== -1 && offset <= maxStart;
              offset = path.indexOf(value, offset + 1)
            ) {
              if (slab[reachBase + offset] === 1) {
                const endOffset = offset + vLen;
                slab[otherBase + endOffset] = 1;
                if (nMin === -1) nMin = endOffset;
                nMax = endOffset;
              }
            }
          }
        }
      } else if (token.kind === "folders") {
        // `**/` matches either zero folders (keep current offsets) or any prefix ending in `/`.
        for (let offset = rMin; offset <= rMax; offset += 1) {
          if (slab[reachBase + offset] === 1) {
            slab[otherBase + offset] = 1;
            if (nMin === -1) nMin = offset;
            nMax = offset;
          }
        }
        for (
          let slash = path.indexOf("/", rMin);
          slash !== -1;
          slash = path.indexOf("/", slash + 1)
        ) {
          const after = slash + 1;
          slab[otherBase + after] = 1;
          if (nMin === -1 || after < nMin) nMin = after;
          if (after > nMax) nMax = after;
        }
      } else if (token.kind === "any") {
        const count = token.count;
        const limit = pathLen - count;
        if (rMin <= limit) {
          const maxStart = rMax < limit ? rMax : limit;
          for (let offset = rMin; offset <= maxStart; offset += 1) {
            if (slab[reachBase + offset] === 1) {
              const endOffset = offset + count;
              slab[otherBase + endOffset] = 1;
              if (nMin === -1) nMin = endOffset;
              nMax = endOffset;
            }
          }
        }
      } else {
        const childSlotA = (depth + 1) * 2 * stride;
        for (const option of token.options) {
          if (option.length === 0) {
            for (let offset = rMin; offset <= rMax; offset += 1) {
              if (slab[reachBase + offset] === 1) {
                slab[otherBase + offset] = 1;
                if (nMin === -1 || offset < nMin) nMin = offset;
                if (offset > nMax) nMax = offset;
              }
            }
            continue;
          }
          slab.fill(0, childSlotA, childSlotA + len);
          slab.copyWithin(childSlotA + rMin, reachBase + rMin, reachBase + rMax + 1);
          const optionBase = matchTokens(option, path, childSlotA, len, depth + 1, rMin, rMax);
          if (optionBase !== -1) {
            const oMin = resultMin;
            const oMax = resultMax;
            for (let offset = oMin; offset <= oMax; offset += 1) {
              if (slab[optionBase + offset] === 1) {
                slab[otherBase + offset] = 1;
                if (nMin === -1 || offset < nMin) nMin = offset;
                if (offset > nMax) nMax = offset;
              }
            }
          }
        }
      }
      if (nMin === -1) return -1;
      const prev = reachBase;
      reachBase = otherBase;
      otherBase = prev;
      rMin = nMin;
      rMax = nMax;
    }

    resultMin = rMin;
    resultMax = rMax;
    return reachBase;
  };

  return (path) => {
    if (path.length < minLength) return false;
    let pos = 0;
    if (requiredPrefix !== null) {
      if (!path.startsWith(requiredPrefix)) return false;
      pos = requiredPrefix.length;
    }
    let maxEnd = path.length;
    if (requiredSuffix !== null) {
      if (!path.endsWith(requiredSuffix)) return false;
      maxEnd = path.length - requiredSuffix.length;
    } else if (requiredSuffixOptions !== null) {
      let matchedLength = -1;
      for (let i = 0; i < requiredSuffixOptions.length; i += 1) {
        const suffix = requiredSuffixOptions[i]!;
        if (path.endsWith(suffix)) {
          matchedLength = suffix.length;
          break;
        }
      }
      if (matchedLength === -1) return false;
      maxEnd = path.length - matchedLength;
    }
    if (pos > maxEnd) return false;
    for (let i = 0; i < requiredSubstrings.length; i += 1) {
      const sub = requiredSubstrings[i]!;
      const found = path.indexOf(sub, pos);
      if (found === -1 || found + sub.length > maxEnd) return false;
      pos = found + sub.length;
    }
    const len = path.length + 1;
    if (len > stride) {
      stride = Math.max(len, 64);
      slab = new Uint8Array(stride * slotCount);
    }
    slab.fill(0, 0, len);
    slab[0] = 1;
    const finalBase = matchTokens(tokens, path, 0, len, 0, 0, 0);
    return finalBase !== -1 && slab[finalBase + path.length] === 1;
  };
}

// Deeper braces read as literal text, which bounds parse and match recursion on hostile queries.
const GLOB_BRACE_DEPTH_MAX = 8;

function parseGlob(glob: string, start: number, end: number, braceDepth: number): GlobToken[] {
  const tokens: GlobToken[] = [];
  let literal = "";
  const flushLiteral = () => {
    if (literal.length > 0) {
      tokens.push({ kind: "literal", value: literal });
      literal = "";
    }
  };
  const pushStar = () => {
    flushLiteral();
    if (tokens.at(-1)?.kind === "folders") tokens.pop();
    if (tokens.at(-1)?.kind !== "star") {
      tokens.push({ kind: "star" });
    }
  };
  const pushFolders = () => {
    flushLiteral();
    const lastKind = tokens.at(-1)?.kind;
    if (lastKind !== "star" && lastKind !== "folders") {
      tokens.push({ kind: "folders" });
    }
  };
  const pushAny = (count = 1) => {
    flushLiteral();
    const last = tokens.at(-1);
    if (last?.kind === "any") {
      tokens[tokens.length - 1] = { kind: "any", count: last.count + count };
    } else {
      tokens.push({ kind: "any", count });
    }
  };
  let index = start;
  while (index < end) {
    const char = glob[index]!;
    // `**/` is zero or more folders.
    if (glob.startsWith("**/", index) && (index === start || glob[index - 1] === "/")) {
      pushFolders();
      index += 3;
    } else if (char === "*") {
      pushStar();
      index += 1;
    } else if (char === "?") {
      pushAny();
      index += 1;
    } else if (char === "{") {
      const close = braceDepth < GLOB_BRACE_DEPTH_MAX ? closingBrace(glob, index, end) : undefined;
      if (close === undefined) {
        literal += char;
        index += 1;
        continue;
      }
      const options: GlobToken[][] = [];
      let optionStart = index + 1;
      let depth = 0;
      for (let cursor = index + 1; cursor < close; cursor += 1) {
        if (glob[cursor] === "{") depth += 1;
        else if (glob[cursor] === "}") depth -= 1;
        else if (glob[cursor] === "," && depth === 0) {
          options.push(parseGlob(glob, optionStart, cursor, braceDepth + 1));
          optionStart = cursor + 1;
        }
      }
      options.push(parseGlob(glob, optionStart, close, braceDepth + 1));
      if (options.length === 1) {
        for (const token of options[0]!) {
          if (token.kind === "literal") literal += token.value;
          else if (token.kind === "star") pushStar();
          else if (token.kind === "folders") pushFolders();
          else if (token.kind === "any") pushAny(token.count);
          else {
            flushLiteral();
            tokens.push(token);
          }
        }
      } else {
        flushLiteral();
        tokens.push({ kind: "alternatives", options });
      }
      index = close + 1;
    } else {
      literal += char;
      index += 1;
    }
  }
  flushLiteral();
  return tokens;
}

function closingBrace(glob: string, open: number, end: number): number | undefined {
  let depth = 0;
  for (let index = open + 1; index < end; index += 1) {
    if (glob[index] === "{") depth += 1;
    else if (glob[index] === "}") {
      if (depth === 0) return index;
      depth -= 1;
    }
  }
  return undefined;
}

/** Places each symlink before the first index result that matches the query less closely. */
function mergeSymlinkMatches(
  indexed: ProjectSearchEntriesResult,
  linkPaths: ReadonlySet<string>,
  symlinks: ReadonlyArray<ProjectEntry>,
  query: string,
  limit: number,
): ProjectSearchEntriesResult {
  if (linkPaths.size === 0) return indexed;
  // fff's watcher indexes links created after its scan, under a kind of its own choosing, so a
  // path it already returned takes the link's kind (or drops out of a kind-filtered search).
  const symlinkByPath = new Map(symlinks.map((entry) => [entry.path, entry]));
  const createScore = (scoredQuery: string) => {
    const { fuzzy, matches } = parseGlobQuery(scoredQuery);
    return (entry: ProjectEntry) => {
      if (!matches(entry.path)) return Number.POSITIVE_INFINITY;
      const lowerPath = entry.path.toLowerCase();
      let total = 0;
      for (const word of fuzzy) {
        const wordScore = scoreSubsequenceMatch(lowerPath, word);
        if (wordScore === null) return Number.POSITIVE_INFINITY;
        total += wordScore;
      }
      return total;
    };
  };
  const rankMatches = (candidates: ReadonlyArray<ProjectEntry>) =>
    candidates
      .flatMap((entry) => {
        const entryScore = score(entry);
        return Number.isFinite(entryScore) ? [{ entry, score: entryScore }] : [];
      })
      .toSorted((left, right) => left.score - right.score);
  let score = createScore(query);
  let matched = rankMatches(symlinks);
  // Outside globs, fff ignores a `:line:column` ending the query. A filename can also hold a
  // colon, so file links drop the position only when no entry matches the query as typed.
  const { path: unpositionedQuery } = splitFilePathPosition(query);
  if (
    matched.length === 0 &&
    unpositionedQuery &&
    unpositionedQuery !== query &&
    !GLOB_WORD.test(query) &&
    !indexed.entries.some((entry) => Number.isFinite(score(entry)))
  ) {
    score = createScore(unpositionedQuery);
    matched = rankMatches(symlinks.filter((entry) => entry.kind === "file"));
  }
  const indexedPaths = new Set(indexed.entries.map((entry) => entry.path));
  const pending = matched.filter(({ entry }) => !indexedPaths.has(entry.path));
  const entries: ProjectEntry[] = [];
  let nextPending = 0;
  for (const indexedEntry of indexed.entries) {
    const entry = linkPaths.has(indexedEntry.path)
      ? symlinkByPath.get(indexedEntry.path)
      : indexedEntry;
    if (!entry) continue;
    if (nextPending < pending.length) {
      const entryScore = score(entry);
      while (nextPending < pending.length && pending[nextPending]!.score < entryScore) {
        entries.push(pending[nextPending++]!.entry);
      }
    }
    entries.push(entry);
    if (entries.length > limit) break;
  }
  for (; nextPending < pending.length && entries.length <= limit; nextPending += 1) {
    entries.push(pending[nextPending]!.entry);
  }
  return {
    entries: entries.slice(0, limit),
    truncated: indexed.truncated || entries.length > limit,
  };
}

// fff applies .gitignore files only; Git also ignores paths from .git/info/exclude and the global excludes file.
const listGitIgnoredPaths = Effect.fn("WorkspaceSearchIndex.listGitIgnoredPaths")(function* (
  vcsProcess: VcsProcess.VcsProcess["Service"],
  cwd: string,
  hostIsWindows: boolean,
) {
  const result = yield* vcsProcess
    .run({
      operation: "WorkspaceSearchIndex.listGitIgnoredPaths",
      command: "git",
      args: [
        "-c",
        "core.fsmonitor=false",
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
        "-z",
      ],
      cwd,
      allowNonZeroExit: true,
      timeoutMs: 10_000,
      maxOutputBytes: 16 * 1024 * 1024,
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  if (!result || result.exitCode !== 0 || result.stdoutTruncated) return [];
  // Folders keep their trailing `/`.
  return result.stdout
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map((entry) => toPosixPath(entry, hostIsWindows));
});

function isOversizedForGitGrep(absolutePath: string): boolean {
  try {
    const info = NodeFS.lstatSync(absolutePath, { throwIfNoEntry: false });
    // Like git grep, which reads regular files only and does not follow links.
    return info !== undefined && info.isFile() && info.size > GIT_GREP_MAX_FILE_BYTES;
  } catch {
    // Git cannot read a file it cannot stat either.
    return false;
  }
}

interface GitGrepPass {
  readonly extraArgs: ReadonlyArray<string>;
  readonly pathspecs: ReadonlyArray<string>;
}

interface GitGrepPasses {
  readonly main: GitGrepPass;
  readonly reincluded?: GitGrepPass;
}

function mixedItemPath(item: MixedItem): string {
  return item.item.relativePath;
}

function isIgnoredPath(
  ignoredPaths: ReadonlySet<string>,
  relativePath: string,
  hostIsWindows: boolean,
): boolean {
  const posixPath = trimDirectorySeparator(toPosixPath(relativePath, hostIsWindows));
  // A linked worktree or submodule can have a .git file instead of a directory.
  if (/(?:^|\/)\.git(?:\/|$)/.test(posixPath)) return true;
  if (ignoredPaths.size === 0) return false;
  let candidate: string | undefined = posixPath;
  while (candidate) {
    if (ignoredPaths.has(candidate)) return true;
    candidate = parentPathOf(candidate);
  }
  return false;
}

/**
 * Whether fff takes a checkout for a plain folder, where it hides dotfiles. It opens the Git
 * directory a `.git` file names without knowing the checkout, so it believes the files sit next to
 * that directory unless `core.worktree` or a linked worktree's metadata says otherwise.
 */
const hasGitDirUnknownToFff = Effect.fn("WorkspaceSearchIndex.hasGitDirUnknownToFff")(
  function* (cwd: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let root = path.resolve(cwd);
    let gitFile: string | undefined;
    while (gitFile === undefined) {
      // Reading fails on the `.git` folder of an ordinary checkout; only a missing one moves up.
      const contents = yield* fileSystem.readFileString(path.join(root, ".git")).pipe(
        Effect.catchTags({
          PlatformError: (error) =>
            Effect.succeed(error.reason._tag === "NotFound" ? undefined : null),
        }),
      );
      const parent = path.dirname(root);
      if (contents === null || (contents === undefined && parent === root)) return false;
      if (contents === undefined) root = parent;
      else gitFile = contents;
    }
    const target = parseGitfileTarget(gitFile);
    if (target === undefined) return false;
    const gitDir = path.resolve(root, target);
    const assumedRoot = path.relative(path.dirname(gitDir), root);
    if (!path.isAbsolute(assumedRoot) && assumedRoot.split(path.sep)[0] !== "..") return false;
    if (yield* fileSystem.exists(path.join(gitDir, "commondir"))) return false;
    const config = yield* fileSystem.readFileString(path.join(gitDir, "config"));
    return !/^\s*worktree\s*=/im.test(config);
  },
  Effect.orElseSucceed(() => false),
);

const createFinder = Effect.fn("WorkspaceSearchIndex.createFinder")(function* (
  cwd: string,
  variant: WorkspaceSearchIndexVariant,
  ignoredFoldersWithoutGit: ReadonlyArray<string> | undefined,
) {
  const create = yield* FileFinderCreate;
  const result = yield* Effect.try({
    try: () =>
      create({
        basePath: cwd,
        disableMmapCache: true,
        // Content indexing costs CPU/memory; path-only consumers use the lightweight index.
        disableContentIndexing: variant !== "content",
        aiMode: false,
        ...(ignoredFoldersWithoutGit && {
          disableGit: true,
          // fff joins the rules with line breaks.
          extraIgnore: ignoredFoldersWithoutGit
            .filter((folder) => !/[\r\n]/.test(folder))
            .map((folder) => `/${folder.replace(/[\\*?[\]]/g, "\\$&")}/`),
        }),
      }),
    catch: (cause) =>
      new WorkspaceSearchIndexCreateFailed({
        cwd,
        reason: "FileFinder.create threw unexpectedly.",
        cause,
      }),
  });
  if (result.ok) return result.value;
  return yield* new WorkspaceSearchIndexCreateFailed({
    cwd,
    reason: result.error,
  });
});

const waitForIndexReady = Effect.fn("WorkspaceSearchIndex.waitForIndexReady")(function* <E>(
  cwd: string,
  finder: FileFinderType,
  onFailure: (input: { readonly reason: string; readonly cause?: unknown }) => E,
): Effect.fn.Return<void, E | WorkspaceSearchIndexScanTimedOut> {
  const result = yield* Effect.tryPromise({
    try: () => finder.waitForIndexReady(WORKSPACE_INDEX_SCAN_TIMEOUT_MS),
    catch: (cause) =>
      onFailure({
        reason: "FileFinder.waitForIndexReady rejected unexpectedly.",
        cause,
      }),
  });
  if (!result.ok) {
    return yield* Effect.fail(onFailure({ reason: result.error }));
  }
  if (!result.value) {
    return yield* new WorkspaceSearchIndexScanTimedOut({
      cwd,
      timeout: WORKSPACE_INDEX_SCAN_TIMEOUT,
    });
  }
});

export const make = Effect.fn("WorkspaceSearchIndex.make")(function* (
  cwd: string,
  variant: WorkspaceSearchIndexVariant = "paths",
) {
  const hostIsWindows = yield* HostProcess.isWindows;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let initialScanTimedOut = false;
  // The content index reads every file, which takes minutes where antivirus scans each open,
  // so content searches do not wait for it; git grep answers until it is ready.
  let contentIndexPending = variant === "content";
  const vcsProcess = yield* VcsProcess.VcsProcess;

  /** The nearest `.ignore` with a pattern matching `relativePath` itself decides. */
  const makeIgnoreFileDecider = () => {
    const ignoreFiles = new Map<string, IgnoreFile | undefined>();
    const readIgnoreFile = Effect.fn("WorkspaceSearchIndex.readIgnoreFile")(function* (
      directory: string,
    ) {
      const contents = yield* fileSystem
        .readFileString(path.join(cwd, directory, ".ignore"))
        .pipe(Effect.option);
      const file = Option.isSome(contents) ? parseIgnoreFile(contents.value) : undefined;
      ignoreFiles.set(directory, file);
      return file;
    });
    return Effect.fn("WorkspaceSearchIndex.decideByIgnoreFile")(function* (
      relativePath: string,
      isFolder: boolean,
    ) {
      const segments = relativePath.split("/");
      for (let ancestor = segments.length - 1; ancestor >= 0; ancestor -= 1) {
        const directory = segments.slice(0, ancestor).join("/");
        const file = ignoreFiles.has(directory)
          ? ignoreFiles.get(directory)
          : yield* readIgnoreFile(directory);
        if (!file) continue;
        const relative = directory ? relativePath.slice(directory.length + 1) : relativePath;
        const decision = file.decide(relative, isFolder);
        if (decision) return decision;
      }
      return undefined;
    });
  };

  let reincludedPaths: ReadonlyArray<string> = [];
  let ignoredFolders: ReadonlyArray<string> = [];
  const loadIgnoredPaths = Effect.fn("WorkspaceSearchIndex.loadIgnoredPaths")(function* () {
    const decide = makeIgnoreFileDecider();
    const ignored = new Set<string>();
    const reincluded: string[] = [];
    const folders: string[] = [];
    for (const entry of yield* listGitIgnoredPaths(vcsProcess, cwd, hostIsWindows)) {
      const relativePath = trimDirectorySeparator(entry);
      if ((yield* decide(relativePath, entry.endsWith("/"))) !== "included") {
        ignored.add(relativePath);
        if (entry.endsWith("/")) folders.push(relativePath);
      } else {
        reincluded.push(relativePath);
      }
    }
    reincludedPaths = reincluded;
    ignoredFolders = folders;
    return ignored;
  });
  let ignoredPaths: ReadonlySet<string> = new Set();
  const gitDirUnknownToFff = yield* hasGitDirUnknownToFff(cwd);
  if (gitDirUnknownToFff) ignoredPaths = yield* loadIgnoredPaths();
  let excludedFolders = gitDirUnknownToFff ? ignoredFolders : undefined;
  let finder: FileFinderType = yield* Effect.acquireRelease(
    createFinder(cwd, variant, excludedFolders),
    // The finder can have been replaced since.
    () =>
      Effect.try({
        try: () => finder.destroy(),
        catch: (cause) => new WorkspaceSearchIndexDestroyFailed({ cwd, cause }),
      }).pipe(Effect.orDie),
  );
  // Git lists the ignored paths while fff scans, except where the scan needs them first.
  if (!gitDirUnknownToFff) ignoredPaths = yield* loadIgnoredPaths();
  // Bumped by the watcher; a load counts as current only for the generation it started under,
  // so a change reported while a load is in flight still triggers the next one.
  let ignoreFilesGeneration = 0;
  let ignoredPathsGeneration = 0;
  const ignoredPathsPermit = yield* Semaphore.make(1);
  // fff keeps the folders it was told to leave out for as long as a finder lives, so one that Git
  // no longer ignores needs a new finder.
  const replaceOutdatedFinder = Effect.fn("WorkspaceSearchIndex.replaceOutdatedFinder")(
    function* () {
      const isOutdated = excludedFolders?.some(
        (folder) =>
          !isIgnoredPath(ignoredPaths, folder, hostIsWindows) &&
          NodeFS.existsSync(path.join(cwd, folder)),
      );
      if (!isOutdated) return;
      const replacement = yield* createFinder(cwd, variant, ignoredFolders);
      finder.destroy();
      finder = replacement;
      excludedFolders = ignoredFolders;
      contentIndexPending = variant === "content";
      unwatch = undefined;
      pendingWatch = undefined;
      invalidateSymlinkScan();
    },
  );
  const reloadIgnoredPaths = Effect.fn("WorkspaceSearchIndex.reloadIgnoredPaths")(function* (
    onlyIfStale: boolean,
  ) {
    if (onlyIfStale && ignoredPathsGeneration === ignoreFilesGeneration) return;
    yield* ignoredPathsPermit.withPermit(
      Effect.gen(function* () {
        if (onlyIfStale && ignoredPathsGeneration === ignoreFilesGeneration) return;
        const generation = ignoreFilesGeneration;
        ignoredPaths = yield* loadIgnoredPaths();
        ignoredPathsGeneration = generation;
        const previous = finder;
        yield* replaceOutdatedFinder().pipe(Effect.uninterruptible);
        if (finder !== previous && variant === "paths") {
          yield* waitForIndexReady(
            cwd,
            finder,
            ({ reason, cause }) => new WorkspaceSearchIndexCreateFailed({ cwd, reason, cause }),
          );
        }
      }).pipe(
        // The previous finder, or an unfinished new one, still answers.
        Effect.catch((error) =>
          Effect.logWarning("Could not rebuild the workspace search index.", { error }),
        ),
      ),
    );
  });
  if (variant === "paths") {
    yield* waitForIndexReady(
      cwd,
      finder,
      ({ reason, cause }) =>
        new WorkspaceSearchIndexCreateFailed({
          cwd,
          reason,
          cause,
        }),
    ).pipe(
      Effect.catchTags({
        WorkspaceSearchIndexScanTimedOut: () =>
          Effect.sync(() => {
            initialScanTimedOut = true;
          }),
      }),
    );
  }

  // fff's isScanning takes the picker lock too, so progress is read off the JS thread.
  const isScanning = Effect.promise(async () => {
    try {
      const progress = await finder.getScanProgressAsync();
      return !progress.ok || progress.value.isScanning;
    } catch {
      return true;
    }
  });
  const hasIncompleteInitialScan = () => (initialScanTimedOut ? isScanning : Effect.succeed(false));

  const isContentIndexReady = Effect.fn("WorkspaceSearchIndex.isContentIndexReady")(function* () {
    if (!contentIndexPending) return true;
    const progress = yield* Effect.promise(() =>
      finder.getScanProgressAsync().catch(() => undefined),
    );
    if (progress?.ok && !progress.value.isScanning && progress.value.isWarmupComplete) {
      contentIndexPending = false;
    }
    return !contentIndexPending;
  });

  // The pathspecs that keep one git grep pass away from every file over the size cap. With
  // `--untracked`, git grep reads each file from disk, tracked or not, so the files `ls-files`
  // names with `listArgs` are measured on disk. None when they cannot be listed or the pathspecs
  // would not fit on a command line: git would read an unmeasured file whole.
  const listOversizedGitGrepExcludes = Effect.fn(
    "WorkspaceSearchIndex.listOversizedGitGrepExcludes",
  )(function* (listArgs: ReadonlyArray<string>) {
    const relativePaths = new Set<string>();
    // Paths are read as they stream, so no output cap bounds the number of files.
    let pending: Uint8Array = new Uint8Array();
    const listing = yield* vcsProcess
      .run({
        operation: "WorkspaceSearchIndex.gitGrepSizeScan",
        command: "git",
        args: ["-c", "core.fsmonitor=false", "ls-files", "--cached", "--others", "-z", ...listArgs],
        cwd,
        allowNonZeroExit: true,
        timeoutMs: 30_000,
        maxOutputBytes: 0,
        outputMode: "truncate",
        appendTruncationMarker: false,
        onStdoutChunk: (chunk) => {
          const buffer = Buffer.concat([pending, chunk]);
          let start = 0;
          for (let end = buffer.indexOf(0); end !== -1; end = buffer.indexOf(0, start)) {
            relativePaths.add(buffer.toString("utf8", start, end));
            start = end + 1;
          }
          pending = buffer.subarray(start);
        },
      })
      .pipe(Effect.option);
    if (Option.isNone(listing) || listing.value.exitCode !== 0) {
      return Option.none<ReadonlyArray<string>>();
    }

    // Synchronous lstat is several times faster than queueing each call on the thread pool, and
    // every warmup search pays for this scan; it runs in short slices so other work still gets in.
    const excludes: Array<string> = [];
    let length = 0;
    let sliceEnd = performance.now() + GIT_GREP_STAT_SLICE_MS;
    for (const relativePath of relativePaths) {
      if (performance.now() > sliceEnd) {
        yield* Effect.yieldNow;
        sliceEnd = performance.now() + GIT_GREP_STAT_SLICE_MS;
      }
      if (!isOversizedForGitGrep(path.join(cwd, relativePath))) continue;
      const exclude = `:(exclude,literal)${relativePath}`;
      length += exclude.length + (excludes.length === 0 ? 0 : 1);
      if (length > GIT_GREP_MAX_EXCLUDE_CHARS) return Option.none<ReadonlyArray<string>>();
      excludes.push(exclude);
    }
    return Option.some<ReadonlyArray<string>>(excludes);
  });

  // Like ripgrep and fff, a `.ignore` re-include overrules Git's ignore rules, which git grep's
  // standard excludes cannot express, so those paths are grepped in a second pass.
  const planGitGrepPasses = Effect.fn("WorkspaceSearchIndex.planGitGrepPasses")(function* () {
    const mainExcludes = yield* listOversizedGitGrepExcludes(["--exclude-standard"]);
    if (Option.isNone(mainExcludes)) return Option.none<GitGrepPasses>();
    const main: GitGrepPass = {
      extraArgs: [],
      pathspecs: mainExcludes.value.length > 0 ? [".", ...mainExcludes.value] : [],
    };
    const reincluded = reincludedPaths.map((relativePath) => `:(literal)${relativePath}`);
    if (reincluded.length === 0) return Option.some<GitGrepPasses>({ main });
    const reincludedExcludes = yield* listOversizedGitGrepExcludes(["--", ...reincluded]);
    if (Option.isNone(reincludedExcludes)) return Option.none<GitGrepPasses>();
    return Option.some<GitGrepPasses>({
      main,
      reincluded: {
        extraArgs: ["--no-exclude-standard"],
        pathspecs: [...reincluded, ...reincludedExcludes.value],
      },
    });
  });

  // Searches that arrive together share one scan; nothing is kept once it ends.
  const sharedGitGrepPasses = yield* Effect.cachedWithTTL(planGitGrepPasses(), 0);

  const runGitGrep = Effect.fn("WorkspaceSearchIndex.runGitGrep")(function* (
    pattern: string,
    options: {
      readonly regexMode: boolean;
      readonly ignoreCase: boolean;
      readonly maxMatchesPerFile: number;
      readonly onlyMatching: boolean;
      readonly wholeWord: boolean;
    },
    passes: GitGrepPasses,
  ) {
    const grep = ({ extraArgs, pathspecs }: GitGrepPass) =>
      vcsProcess.run({
        operation: "WorkspaceSearchIndex.gitGrep",
        command: "git",
        args: [
          "-c",
          "core.quotePath=false",
          "-c",
          "core.fsmonitor=false",
          "-c",
          "grep.column=false",
          "-c",
          "grep.fullName=false",
          // Each worker thread holds one whole file in memory. Two threads search no faster than one.
          "-c",
          "grep.threads=4",
          "-c",
          "submodule.recurse=false",
          "grep",
          "--untracked",
          ...extraArgs,
          "--no-color",
          "-I",
          "-n",
          "-z",
          "-m",
          String(options.maxMatchesPerFile),
          ...(options.onlyMatching ? ["-o", "--column"] : []),
          ...(options.ignoreCase ? ["-i"] : []),
          ...(options.wholeWord ? ["-w"] : []),
          options.regexMode ? "-P" : "-F",
          "-e",
          pattern,
          ...(pathspecs.length > 0 ? ["--", ...pathspecs] : []),
        ],
        cwd,
        allowNonZeroExit: true,
        // Defender scanning fff's warmup reads slows git too; a late answer beats a failure.
        timeoutMs: 30_000,
        maxOutputBytes: GIT_GREP_MAX_OUTPUT_BYTES,
        outputMode: "truncate",
        appendTruncationMarker: false,
        // Each git grep holds up to four files in memory, so the server runs four at a time.
        concurrency: { key: "WorkspaceSearchIndex.gitGrep", limit: 4 },
      });
    return yield* Effect.gen(function* () {
      const main = yield* grep(passes.main);
      // A truncated first pass ends mid-record, so nothing can follow it.
      if (!passes.reincluded || main.exitCode > 1 || main.stdoutTruncated) return main;
      const reincluded = yield* grep(passes.reincluded);
      if (reincluded.exitCode > 1) return reincluded;
      return {
        ...main,
        exitCode: Math.min(main.exitCode, reincluded.exitCode),
        stdout: main.stdout + reincluded.stdout,
        stdoutTruncated: reincluded.stdoutTruncated,
      };
    }).pipe(Effect.option);
  });

  // fff leaves out what `.ignore` files exclude, which git cannot evaluate; the nearest
  // `.ignore` that matches a path or one of its folders decides, as in decideByIgnoreFiles.
  const makeIgnoreFileFilter = () => {
    const decide = makeIgnoreFileDecider();
    const ignoredDirectories = new Map<string, boolean>();
    return Effect.fn("WorkspaceSearchIndex.isExcludedByIgnoreFiles")(function* (
      relativePath: string,
    ) {
      const segments = relativePath.split("/");
      for (let depth = 1; depth <= segments.length; depth += 1) {
        const candidate = segments.slice(0, depth).join("/");
        const directory = depth < segments.length;
        let ignored = directory ? ignoredDirectories.get(candidate) : undefined;
        if (ignored === undefined) {
          ignored = (yield* decide(candidate, directory)) === "ignored";
          if (directory) ignoredDirectories.set(candidate, ignored);
        }
        if (ignored) return true;
      }
      return false;
    });
  };

  // fff's grep before its content index is ready opens every file itself, as slowly as the build.
  // None when git cannot search this folder (not a repository, git missing, no PCRE for a regex).
  const searchContentsWithGit = Effect.fn("WorkspaceSearchIndex.searchContentsWithGit")(function* (
    input: Omit<ProjectSearchContentsInput, "cwd">,
    prefilterWholeWord: boolean,
  ): Effect.fn.Return<Option.Option<ProjectSearchContentsResult>> {
    // Git would search a filter word (`src/ foo`, `foo *.ts`) as text, so filtered queries wait for
    // fff. A lone word only filters in regex mode.
    const words = input.query.trim().split(/\s+/);
    if (words.length > 1 && words.some(isGrepFilterWord)) return Option.none();
    // Sized once per search: the regex runs below read the same files.
    const passes = yield* sharedGitGrepPasses;
    if (Option.isNone(passes)) return Option.none();
    // Git's -i follows the host locale. Use the ready index's explicit folds for accented literals.
    const foldedLiteral =
      !input.useRegex && !input.caseSensitive && foldsCase(input.query)
        ? foldCaseForLiteralSearch(input.query)
        : undefined;
    const options = {
      ignoreCase: !input.caseSensitive && foldedLiteral === undefined,
      maxMatchesPerFile: CONTENT_SEARCH_MAX_MATCHES_PER_FILE + 1,
      onlyMatching: false,
      wholeWord: prefilterWholeWord,
    };
    // Git hands a CRLF line to PCRE2 with its trailing `\r`, so `$` needs CRLF line endings.
    const gitRegexPattern = input.useRegex ? withGitGrepCrlfRegex(input.query) : input.query;
    let regexMode = input.useRegex;
    let regexFallbackError: string | undefined;
    let result = yield* runGitGrep(
      foldedLiteral ?? gitRegexPattern,
      { ...options, regexMode: regexMode || foldedLiteral !== undefined },
      passes.value,
    );
    if (regexMode && Option.isSome(result) && result.value.exitCode === 128) {
      if (/USE_LIBPCRE|Perl-compatible/i.test(result.value.stderr)) return Option.none();
      // fff searches an invalid pattern as a literal and reports why.
      const firstErrorLine = result.value.stderr.trim().split("\n")[0] || "Invalid regex";
      regexFallbackError = firstErrorLine.replace(GIT_GREP_CRLF_REGEX_PREFIX, "");
      regexMode = false;
      result = yield* runGitGrep(input.query, { ...options, regexMode }, passes.value);
    }
    if (Option.isNone(result) || result.value.exitCode > 1) return Option.none();

    // Per line: the first match's byte column and every match's text, in order.
    const regexMatches = new Map<string, { readonly column: number; readonly texts: string[] }>();
    let rangesTruncated = false;
    if (regexMode && result.value.exitCode === 0) {
      let rangePasses = passes.value;
      // Only a complete, lossless single pass identifies every file that needs ranges.
      if (
        !rangePasses.reincluded &&
        !result.value.stdoutTruncated &&
        !result.value.stdoutInvalidUtf8
      ) {
        const paths = new Set<string>();
        for (const [file] of parseGitGrepRecords(result.value.stdout, 3, false)) {
          if (file) paths.add(file);
        }
        const pathspecs = [
          ...Array.from(paths, (file) => `:(literal)${file}`),
          ...rangePasses.main.pathspecs.filter((spec) => spec !== "."),
        ];
        if (paths.size && pathspecs.join(" ").length <= GIT_GREP_MAX_EXCLUDE_CHARS) {
          rangePasses = { main: { ...rangePasses.main, pathspecs } };
        }
      }
      // Ranges come from git too: running the user's pattern in JS could backtrack without bound.
      const ranges = yield* runGitGrep(
        regexMode ? gitRegexPattern : input.query,
        { ...options, regexMode, onlyMatching: true },
        rangePasses,
      );
      // Without ranges, whole-word filtering would drop every hit and report no matches.
      if (Option.isNone(ranges) || ranges.value.exitCode > 1) return Option.none();
      rangesTruncated = ranges.value.stdoutTruncated;
      if (ranges.value.exitCode === 0) {
        for (const record of parseGitGrepRecords(
          ranges.value.stdout,
          4,
          ranges.value.stdoutTruncated,
        )) {
          const [relativePath, lineNumber, column, text] = record as [
            string,
            string,
            string,
            string,
          ];
          const key = `${relativePath}\0${lineNumber}`;
          const lineMatches = regexMatches.get(key);
          if (lineMatches) lineMatches.texts.push(text);
          else regexMatches.set(key, { column: Number(column), texts: [text] });
        }
      }
    }
    const literal = regexMode
      ? undefined
      : new RegExp(
          foldedLiteral ?? escapeRegExp(input.query),
          input.caseSensitive || foldedLiteral !== undefined ? "gu" : "giu",
        );

    const isExcludedByIgnoreFiles = makeIgnoreFileFilter();
    const matches: Array<ProjectSearchContentsResult["matches"][number]> = [];
    const matchesPerFile = new Map<string, number>();
    let fileCapped = false;
    let rangesCutOff = false;
    // Git lists a file's lines together, so each file's ignore decision is made once.
    let previousPath: string | undefined;
    let fileCandidates = 0;
    let excluded = false;
    for (const record of parseGitGrepRecords(
      result.value.stdout,
      3,
      result.value.stdoutTruncated,
    )) {
      const [relativePath, lineNumber, rawLine] = record as [string, string, string];
      if (relativePath !== previousPath) {
        previousPath = relativePath;
        fileCandidates = 0;
        excluded = yield* isExcludedByIgnoreFiles(relativePath);
      }
      if (excluded) continue;
      const key = `${relativePath}\0${lineNumber}`;
      // Lines past the cut-off of a truncated ranges run have no ranges; stop there instead.
      if (rangesTruncated && !regexMatches.has(key)) {
        rangesCutOff = true;
        break;
      }
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      const lineContent = line.slice(
        0,
        splitsSurrogatePair(line, CONTENT_LINE_MAX_LENGTH)
          ? CONTENT_LINE_MAX_LENGTH - 1
          : CONTENT_LINE_MAX_LENGTH,
      );
      const ranges = literal
        ? findWordRanges(
            input.wholeWord ? line : lineContent,
            literal,
            input.wholeWord,
            lineContent.length,
          )
        : // A match can take in the `\r` of a CRLF line, which `line` leaves out.
          locateRegexMatches(rawLine, regexMatches.get(key))
            .flatMap(({ start, end }) =>
              start < line.length ? [{ start, end: Math.min(end, line.length) }] : [],
            )
            .filter((range) => !input.wholeWord || isWholeWordRange(line, range));
      const fileMatches = matchesPerFile.get(relativePath) ?? 0;
      // Git's -w treats non-ASCII letters as separators. If rejected rows used up -m,
      // the index must check for whole words later in the file. A phrase does not wait for
      // it and reports the file as cut off.
      fileCandidates += 1;
      if (
        prefilterWholeWord &&
        fileCandidates === options.maxMatchesPerFile &&
        (ranges.length === 0 || fileMatches < CONTENT_SEARCH_MAX_MATCHES_PER_FILE)
      ) {
        if (!input.query.includes(" ")) return Option.none();
        fileCapped = true;
      }
      if (input.wholeWord && ranges.length === 0) continue;
      if (fileMatches >= CONTENT_SEARCH_MAX_MATCHES_PER_FILE) {
        fileCapped = true;
        continue;
      }
      matchesPerFile.set(relativePath, fileMatches + 1);
      matches.push({
        path: relativePath,
        lineNumber: Number(lineNumber),
        lineContent,
        // Like fff, a match that does not fit in the shown line keeps the line without its range.
        matchRanges: ranges.filter((range) => range.end <= lineContent.length),
      });
      if (matches.length > input.limit) break;
    }
    return Option.some({
      matches: matches.slice(0, input.limit),
      truncated:
        matches.length > input.limit || fileCapped || result.value.stdoutTruncated || rangesCutOff,
      ...(regexFallbackError !== undefined ? { regexFallbackError } : {}),
    });
  });

  const runSearch = Effect.fn("WorkspaceSearchIndex.runSearch")(function* <A>(
    query: string,
    pageSize: number,
    operation: "directorySearch" | "fileSearch" | "grep" | "mixedSearch",
    execute: () => Promise<Result<A>>,
  ): Effect.fn.Return<A, WorkspaceSearchIndexSearchFailed> {
    // fff's searches wait on its picker lock, which its watcher can hold for minutes.
    const result = yield* Effect.tryPromise({
      try: execute,
      catch: (cause) =>
        new WorkspaceSearchIndexSearchFailed({
          cwd,
          queryLength: query.length,
          pageSize,
          reason: `FileFinder.${operation} rejected unexpectedly.`,
          cause,
        }),
    });
    if (!result.ok) {
      return yield* new WorkspaceSearchIndexSearchFailed({
        cwd,
        queryLength: query.length,
        pageSize,
        reason: result.error,
      });
    }
    return result.value;
  });

  const root = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));

  const listIndexedDirectories = Effect.fn("WorkspaceSearchIndex.listIndexedDirectories")(
    function* () {
      const directories: string[] = [];
      // fff's pageIndex is an offset into the results, not a page number.
      for (let pageIndex = 0; ; pageIndex += SYMLINK_DIRECTORY_PAGE_SIZE) {
        const result = yield* Effect.promise(async () => {
          try {
            return await finder.directorySearchAsync("", {
              pageIndex,
              pageSize: SYMLINK_DIRECTORY_PAGE_SIZE,
            });
          } catch {
            return undefined;
          }
        });
        if (!result?.ok) return directories;
        for (const item of result.value.items) {
          const directory = trimDirectorySeparator(toPosixPath(item.relativePath, hostIsWindows));
          if (directory) directories.push(directory);
        }
        if (result.value.items.length < SYMLINK_DIRECTORY_PAGE_SIZE) return directories;
      }
    },
  );

  /** Ignore rules belong to the repository that owns a path, so each one answers for its own. */
  const listGitIgnored = Effect.fn("WorkspaceSearchIndex.listGitIgnored")(function* (
    repository: string,
    entries: ReadonlyArray<ProjectEntry>,
  ) {
    const relativePaths = entries.map(
      (entry) => `./${repository ? entry.path.slice(repository.length + 1) : entry.path}`,
    );
    const repositoryCwd = path.join(cwd, repository);
    const result = yield* vcsProcess
      .run({
        operation: "WorkspaceSearchIndex.listGitIgnored",
        command: "git",
        // fff applies ignore rules to tracked paths too, so the index is not consulted.
        // ./ avoids leading : pathspec magic; check-ignore rejects --literal-pathspecs.
        args: ["-c", "core.fsmonitor=false", "check-ignore", "--no-index", "-z", "--stdin"],
        cwd: repositoryCwd,
        stdin: `${relativePaths.join("\0")}\0`,
        allowNonZeroExit: true,
        timeoutMs: 10_000,
        maxOutputBytes: 16 * 1024 * 1024,
      })
      .pipe(Effect.orElseSucceed(() => undefined));
    // Exit 1 means nothing matched.
    if (result?.exitCode === 1) return [];
    if (result?.exitCode !== 0 || result.stdoutTruncated) {
      // Outside git no rules apply (git exits before reading stdin, so the cause is lost).
      // Any other failure hides the repository's links rather than leaking ones it ignores.
      const insideRepository = yield* vcsProcess
        .run({
          operation: "WorkspaceSearchIndex.listGitIgnored",
          command: "git",
          args: ["rev-parse", "--git-dir"],
          cwd: repositoryCwd,
          timeoutMs: 10_000,
        })
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      return insideRepository ? entries.map((entry) => entry.path) : [];
    }
    return result.stdout
      .split("\0")
      .filter(Boolean)
      .map((ignoredPath) => {
        const relativePath = ignoredPath.replace(/^\.\//, "");
        return repository ? `${repository}/${relativePath}` : relativePath;
      });
  });

  /**
   * Without `previous` every folder is read and stamped just before its read, so the first scan
   * adds no upfront pass. With it, each folder is stamped and its last read is reused when the
   * stamp is unchanged. A folder holding a link or an `.ignore` file is always read again: a
   * link's target and the file's rules change without touching the folder.
   */
  const scanSymlinkEntries = Effect.fn("WorkspaceSearchIndex.scanSymlinkEntries")(function* (
    previous: ReadonlyMap<string, ScannedDirectory> | undefined,
  ) {
    const indexComplete = !(yield* isScanning);
    const directories = ["", ...(yield* listIndexedDirectories())];
    const settledBefore = (yield* Clock.currentTimeMillis) - SYMLINK_STAMP_SETTLE_MS;
    const reused = new Map<string, ScannedDirectory>();
    const stale: Array<{ readonly directory: string; readonly stamp: string | undefined }> = [];
    if (previous === undefined) {
      for (const directory of directories) stale.push({ directory, stamp: undefined });
    } else {
      // A synchronous stat costs a fraction of one that goes through the thread pool.
      let sliceEnd = performance.now() + SYMLINK_STAMP_SLICE_MS;
      for (const directory of directories) {
        if (performance.now() > sliceEnd) {
          yield* Effect.yieldNow;
          sliceEnd = performance.now() + SYMLINK_STAMP_SLICE_MS;
        }
        const stamp = readDirectoryStamp(path.join(cwd, directory), settledBefore);
        const cached = previous.get(directory);
        if (
          cached !== undefined &&
          stamp !== undefined &&
          cached.stamp === stamp &&
          cached.linkPaths.length === 0 &&
          cached.ignoreFile === undefined
        ) {
          reused.set(directory, cached);
        } else {
          stale.push({ directory, stamp });
        }
      }
    }
    // A few workers pull folders in turn, which spares a fiber per folder.
    const reread: ScannedDirectory[] = [];
    let nextStale = 0;
    const readStale = Effect.gen(function* () {
      while (nextStale < stale.length) {
        const { directory, stamp } = stale[nextStale++]!;
        reread.push(
          yield* scanDirectory(
            fileSystem,
            path,
            cwd,
            root,
            directory,
            previous === undefined
              ? readDirectoryStamp(path.join(cwd, directory), settledBefore)
              : stamp,
          ),
        );
      }
    });
    yield* Effect.all(
      Array.from({ length: Math.min(SYMLINK_SCAN_CONCURRENCY, stale.length) }, () => readStale),
      { concurrency: "unbounded", discard: true },
    );
    const scannedByDirectory = new Map(reused);
    for (const entry of reread) scannedByDirectory.set(entry.directory, entry);
    const scanned = directories.flatMap((directory) => {
      const entry = scannedByDirectory.get(directory);
      return entry === undefined ? [] : [entry];
    });
    const candidates = scanned.flatMap((directory) => directory.links);
    const linkPaths = new Set(scanned.flatMap((directory) => directory.linkPaths));
    if (candidates.length === 0) {
      return { entries: candidates, linkPaths, indexComplete, scannedByDirectory };
    }

    const ignoreFiles = scanned
      .flatMap(({ directory, ignoreFile }) =>
        ignoreFile === undefined ? [] : [{ directory, file: parseIgnoreFile(ignoreFile) }],
      )
      .toSorted((left, right) => right.directory.length - left.directory.length);
    const decisions = new Map(
      candidates.map((entry) => [entry.path, decideByIgnoreFiles(entry, ignoreFiles)]),
    );
    const repositories = [
      "",
      ...scanned.flatMap(({ directory, isRepository }) =>
        isRepository && directory ? [directory] : [],
      ),
    ].toSorted((left, right) => right.length - left.length);
    const entriesByRepository = Map.groupBy(
      candidates.filter((entry) => decisions.get(entry.path) === undefined),
      (entry) =>
        repositories.find(
          (repository) => isWithin(entry.path, repository) && entry.path !== repository,
        ) ?? "",
    );
    const ignored = new Set(
      (yield* Effect.forEach(
        entriesByRepository,
        ([repository, entries]) => listGitIgnored(repository, entries),
        { concurrency: 4 },
      )).flat(),
    );
    return {
      entries: candidates.filter((entry) =>
        decisions.get(entry.path) === undefined
          ? !ignored.has(entry.path)
          : decisions.get(entry.path) === "included",
      ),
      linkPaths,
      indexComplete,
      scannedByDirectory,
    };
  });

  // One scan runs at a time and outlives the reads that started it. Only the first read waits for
  // it in full: after that a change or expiry marks the result stale, and reads wait briefly for
  // the rescan before answering from the last finished one, so file churn cannot stall search.
  // A rescan reads only the folders that changed, except after a refresh.
  type SymlinkScan = Effect.Success<ReturnType<typeof scanSymlinkEntries>>;
  let lastSymlinkScan: SymlinkScan | undefined;
  let lastSymlinkScanExpiresAt: number | undefined;
  let pendingSymlinkScan: Deferred.Deferred<SymlinkScan> | undefined;
  let symlinkScanStale = false;
  let rereadEveryDirectory = false;
  let knownLinkPaths: ReadonlySet<string> = new Set();
  const invalidateSymlinkScan = () => {
    symlinkScanStale = true;
  };
  const isKnownLink = (absolutePath: string) =>
    [cwd, root].some((base) =>
      knownLinkPaths.has(toPosixPath(path.relative(base, absolutePath), hostIsWindows)),
    );
  const onWatchBatch = (events: ReadonlyArray<WatchEvent>) => {
    // fff answers an ignore-file edit by rescanning the folder, reported as one `rescan` event.
    // Without its Git integration, fff also reports new files that Git ignores.
    if (
      events.some(
        (event) =>
          event.kind === "rescan" ||
          IGNORE_FILE_PATH.test(event.path) ||
          (gitDirUnknownToFff && event.kind !== "modified"),
      )
    ) {
      ignoreFilesGeneration += 1;
    }
    // fff reports a link replaced in place as `modified`, so edits to known links count too.
    const editsOnly = events.every(
      (event) =>
        event.kind === "modified" && !IGNORE_FILE_PATH.test(event.path) && !isKnownLink(event.path),
    );
    if (!editsOnly) invalidateSymlinkScan();
  };
  // fff refuses subscriptions until its watcher is up, which can trail the initial scan, so
  // each read retries until one is in place. Subscribing waits on fff's picker lock, which its
  // watcher holds while it indexes a new folder, so it runs off the JS thread.
  let unwatch: WatchUnsubscribe | undefined;
  let watchClosed = false;
  let pendingWatch: Promise<boolean> | undefined;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      watchClosed = true;
      unwatch?.();
    }),
  );
  // Callers share one attempt that settles outside their fibers, so an interrupted read cannot
  // drop a subscription and concurrent reads cannot open a second one.
  const ensureWatching = Effect.fn("WorkspaceSearchIndex.ensureWatching")(function* () {
    if (unwatch) return true;
    if (watchClosed) return false;
    const attempt = (pendingWatch ??= finder
      .watchAsync(onWatchBatch)
      .then((result) => {
        if (!result.ok) return false;
        if (watchClosed) {
          result.value();
          return false;
        }
        unwatch = result.value;
        return true;
      })
      .catch(() => false)
      .finally(() => {
        pendingWatch = undefined;
      }));
    return yield* Effect.promise(() => attempt);
  });
  const indexScope = yield* Effect.scope;
  const startSymlinkScan = Effect.fn("WorkspaceSearchIndex.startSymlinkScan")(function* () {
    symlinkScanStale = false;
    const previous =
      rereadEveryDirectory && lastSymlinkScan !== undefined
        ? new Map<string, ScannedDirectory>()
        : lastSymlinkScan?.scannedByDirectory;
    rereadEveryDirectory = false;
    const done = yield* Deferred.make<SymlinkScan>();
    pendingSymlinkScan = done;
    yield* Effect.gen(function* () {
      // Subscribing before the scan starts means no change during it goes unseen.
      const watched = yield* ensureWatching();
      const result = yield* scanSymlinkEntries(previous);
      lastSymlinkScan = result;
      knownLinkPaths = result.linkPaths;
      // Without a watcher, or before fff has seen every folder, the result is kept only briefly.
      lastSymlinkScanExpiresAt =
        watched && result.indexComplete
          ? undefined
          : (yield* Clock.currentTimeMillis) + UNWATCHED_SYMLINK_SCAN_TTL_MS;
      return result;
    }).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          pendingSymlinkScan = undefined;
        }).pipe(Effect.andThen(Deferred.done(done, exit))),
      ),
      Effect.forkIn(indexScope),
    );
    return done;
  });
  const listSymlinkEntries = Effect.fn("WorkspaceSearchIndex.listSymlinkEntries")(function* () {
    yield* reloadIgnoredPaths(true);
    if (
      lastSymlinkScanExpiresAt !== undefined &&
      (yield* Clock.currentTimeMillis) >= lastSymlinkScanExpiresAt
    ) {
      symlinkScanStale = true;
    }
    const pending =
      pendingSymlinkScan ??
      (lastSymlinkScan === undefined || symlinkScanStale ? yield* startSymlinkScan() : undefined);
    let result = lastSymlinkScan;
    if (pending && result === undefined) {
      result = yield* Deferred.await(pending);
    } else if (pending) {
      const fresh = yield* Deferred.await(pending).pipe(Effect.timeoutOption(SYMLINK_RESCAN_WAIT));
      if (Option.isSome(fresh)) result = fresh.value;
    }
    if (result === undefined)
      return yield* Effect.die("The symlink scan finished without a result.");
    return {
      // Git's ignore rules hide a link the same way searchVisible hides the files it indexes.
      entries: result.entries.filter(
        (entry) => !isIgnoredPath(ignoredPaths, entry.path, hostIsWindows),
      ),
      linkPaths: result.linkPaths,
    };
  });

  // Grows the first page until hidden entries can no longer crowd visible ones out of it.
  const searchVisible = Effect.fn("WorkspaceSearchIndex.searchVisible")(function* <I, Metadata>(
    query: string,
    pageSize: number,
    operation: "directorySearch" | "fileSearch" | "mixedSearch",
    execute: (pageSize: number) => Promise<Result<SearchPage<I> & Metadata>>,
    pathOf: (item: I) => string,
  ): Effect.fn.Return<SearchPage<I> & Metadata, WorkspaceSearchIndexSearchFailed> {
    yield* reloadIgnoredPaths(true);
    let size = pageSize;
    while (true) {
      const fetchSize = size;
      const result = yield* runSearch(query, fetchSize, operation, () => execute(fetchSize));
      const items = result.items.filter(
        (item) => !isIgnoredPath(ignoredPaths, pathOf(item), hostIsWindows),
      );
      if (ignoredPaths.size === 0 && items.length === result.items.length) return result;
      if (
        items.length >= pageSize ||
        result.items.length >= result.totalMatched ||
        fetchSize >= WORKSPACE_INDEX_PAGE_SIZE
      ) {
        return {
          ...result,
          items,
          totalMatched: result.totalMatched - (result.items.length - items.length),
        };
      }
      size = Math.min(WORKSPACE_INDEX_PAGE_SIZE, fetchSize * 4);
    }
  });

  const refreshPermit = yield* Semaphore.make(1);
  let lastRefreshStartedAt: number | undefined;
  const refresh: WorkspaceSearchIndex["Service"]["refresh"] = Effect.fn(
    "WorkspaceSearchIndex.refresh",
  )(
    function* (mode) {
      const now = yield* Clock.currentTimeMillis;
      if (mode === "passive") {
        if (
          lastRefreshStartedAt !== undefined &&
          now - lastRefreshStartedAt < PASSIVE_REFRESH_INTERVAL_MS
        ) {
          return;
        }
        // The native scan can still be running after the caller's wait expires.
        if (yield* isScanning) return;
      }
      // scanFiles waits on fff's picker lock, which its watcher can hold for seconds.
      const result = yield* Effect.tryPromise({
        try: () => finder.scanFilesAsync(),
        catch: (cause) =>
          new WorkspaceSearchIndexRefreshFailed({
            cwd,
            reason: "FileFinder.scanFilesAsync rejected unexpectedly.",
            cause,
          }),
      });
      if (!result.ok) {
        return yield* new WorkspaceSearchIndexRefreshFailed({
          cwd,
          reason: result.error,
        });
      }
      lastRefreshStartedAt = now;
      // A rescan that outlasts the wait keeps running, and the finder answers
      // from its previous index until it finishes, so the index stays usable.
      yield* waitForIndexReady(
        cwd,
        finder,
        ({ reason, cause }) =>
          new WorkspaceSearchIndexRefreshFailed({
            cwd,
            reason,
            cause,
          }),
      ).pipe(Effect.catchTags({ WorkspaceSearchIndexScanTimedOut: () => Effect.void }));
      yield* reloadIgnoredPaths(false);
      // Bounds how long a filesystem that does not keep folder times can hide a change.
      rereadEveryDirectory = true;
      invalidateSymlinkScan();
    },
    (effect, mode) =>
      mode === "passive"
        ? refreshPermit.withPermitsIfAvailable(1)(effect).pipe(Effect.asVoid)
        : refreshPermit.withPermit(effect),
  );

  const list: WorkspaceSearchIndex["Service"]["list"] = Effect.fn("WorkspaceSearchIndex.list")(
    function* () {
      const incompleteBeforeQuery = yield* hasIncompleteInitialScan();
      const result = yield* searchVisible(
        "",
        WORKSPACE_INDEX_PAGE_SIZE,
        "mixedSearch",
        (pageSize) => finder.mixedSearchAsync("", { pageSize }),
        mixedItemPath,
      );
      const mapped = mapMixedSearchResult(result, WORKSPACE_INDEX_MAX_ENTRIES, hostIsWindows);
      const symlinks = yield* listSymlinkEntries();
      // fff's watcher can index a link the scan rejected; only accepted links are listed.
      const indexed = mapped.entries.filter((entry) => !symlinks.linkPaths.has(entry.path));
      const sortedEntries = withDirectoryAncestors([...indexed, ...symlinks.entries]).toSorted(
        (left, right) => left.path.localeCompare(right.path),
      );
      const entries = sortedEntries.slice(0, WORKSPACE_INDEX_MAX_ENTRIES);
      return {
        entries,
        truncated:
          incompleteBeforeQuery || mapped.truncated || entries.length < sortedEntries.length,
      };
    },
  );

  const searchNames = Effect.fn("WorkspaceSearchIndex.searchNames")(function* (
    query: string,
    limit: number,
    kind: ProjectEntryKind | undefined,
    imageOnly: boolean | undefined,
  ) {
    const { entries: allSymlinks, linkPaths } = yield* listSymlinkEntries();
    const symlinks = allSymlinks.filter((entry) =>
      imageOnly
        ? entry.kind === "file" && isProjectFaviconPath(entry.path)
        : kind === undefined || entry.kind === kind,
    );
    // Index results that are filtered-out links get dropped in the merge, so fetch past them.
    const indexLimit = limit + linkPaths.size - symlinks.length;
    const pageSize = Math.max(1, indexLimit + 1);
    const merge = (indexed: ProjectSearchEntriesResult) =>
      mergeSymlinkMatches(indexed, linkPaths, symlinks, query, limit);
    if (kind === "file" || imageOnly) {
      const searchFiles = (fileQuery: string, size: number) =>
        searchVisible(
          query,
          size,
          "fileSearch",
          (fetchSize) => finder.fileSearchAsync(fileQuery, { pageSize: fetchSize }),
          (item: FileItem) => item.relativePath,
        );
      // Adding a constraint changes fff's lone-path parse; offset pages can skip tied matches.
      if (imageOnly && isLoneFuzzyPath(query)) {
        const result = yield* searchFiles(query, WORKSPACE_INDEX_PAGE_SIZE);
        return merge(mapFileSearchResult(result, indexLimit, hostIsWindows, true));
      }
      let result = yield* searchFiles(
        imageOnly ? `${query} ${IMAGE_SEARCH_CONSTRAINT}` : query,
        pageSize,
      );
      if (
        imageOnly &&
        query.trim() &&
        result.totalFiles > FFF_FILENAME_FALLBACK_MAX_MATCHES &&
        result.totalMatched > 0
      ) {
        const unfiltered = yield* runSearch(query, 1, "fileSearch", () =>
          finder.fileSearchAsync(query, { pageSize: 1 }),
        );
        if (unfiltered.totalMatched > FFF_FILENAME_FALLBACK_MAX_MATCHES) {
          result = yield* searchFiles(query, WORKSPACE_INDEX_PAGE_SIZE);
        }
      }
      return merge(mapFileSearchResult(result, indexLimit, hostIsWindows, imageOnly));
    }
    if (kind === "directory") {
      const result = yield* searchVisible(
        query,
        pageSize,
        "directorySearch",
        (size) => finder.directorySearchAsync(query, { pageSize: size }),
        (item) => item.relativePath,
      );
      return merge(mapDirectorySearchResult(result, indexLimit, hostIsWindows));
    }
    const result = yield* searchVisible(
      query,
      pageSize,
      "mixedSearch",
      (size) => finder.mixedSearchAsync(query, { pageSize: size }),
      mixedItemPath,
    );
    return merge(mapMixedSearchResult(result, indexLimit, hostIsWindows));
  });

  const search: WorkspaceSearchIndex["Service"]["search"] = Effect.fn(
    "WorkspaceSearchIndex.search",
  )(function* (rawQuery, limit, kind, imageOnly) {
    // fff parses any word containing "[" or "{" as a glob and has no escape for them; fuzzy
    // matching is subsequence-based, so dropping them still matches "[id]" and "a{b}" paths.
    // "{" is dropped only when the query finds nothing as a glob, so "*.{ts,tsx}" keeps working.
    const query = lowercasePlainWords(rawQuery.replaceAll("[", ""));
    const incompleteBeforeQuery = yield* hasIncompleteInitialScan();
    let mapped = yield* searchNames(query, limit, kind, imageOnly);
    if (mapped.entries.length === 0 && query.includes("{")) {
      const fuzzyQuery = lowercasePlainWords(query.replaceAll("{", ""));
      mapped = yield* searchNames(fuzzyQuery, limit, kind, imageOnly);
    } else if (mapped.entries.length === 0 && query.includes("?")) {
      // fff reads a word with "?" as a glob for the whole path. A "?" also ends a question
      // ("@src/main.ts?"), so only paths that hold one count.
      const fuzzyQuery = lowercasePlainWords(query.replaceAll("?", ""));
      const { entries, truncated } = yield* searchNames(fuzzyQuery, limit, kind, imageOnly);
      const named = entries.filter((entry) => entry.path.includes("?"));
      mapped = { entries: named, truncated: truncated && named.length > 0 };
    }
    return { ...mapped, truncated: incompleteBeforeQuery || mapped.truncated };
  });

  const searchContents: WorkspaceSearchIndex["Service"]["searchContents"] = Effect.fn(
    "WorkspaceSearchIndex.searchContents",
  )(function* (input) {
    const wordRegex =
      input.wholeWord && input.useRegex ? simplifyWholeWordRegex(input.query) : undefined;
    if (wordRegex === "") return { matches: [], truncated: false };
    const searchInput = wordRegex === undefined ? input : { ...input, query: wordRegex };
    const wholeWordQuery = splitWholeWordQuery(input);
    // Path reads subscribe through the symlink scan; content reads never reach it.
    yield* ensureWatching();
    yield* reloadIgnoredPaths(true);
    const indexReady = yield* isContentIndexReady();
    if (!indexReady) {
      const gitResult = yield* searchContentsWithGit(searchInput, wholeWordQuery !== undefined);
      if (Option.isSome(gitResult)) return gitResult.value;
      yield* waitForIndexReady(
        cwd,
        finder,
        ({ reason, cause }) =>
          new WorkspaceSearchIndexSearchFailed({
            cwd,
            queryLength: input.query.length,
            pageSize: input.limit,
            reason,
            cause,
          }),
      );
      contentIndexPending = false;
    }
    const wholeWordPrefilter = wholeWordQuery
      ? buildWholeWordPrefilter(input, wholeWordQuery)
      : undefined;
    // After git's ASCII word check fell short, go straight to the exact boundaries.
    let { searchQuery, regexMode } = wholeWordPrefilter
      ? {
          searchQuery: indexReady ? wholeWordPrefilter.pattern : wholeWordPrefilter.exact,
          regexMode: true,
        }
      : buildContentSearchQuery(searchInput);
    const deadline = performance.now() + CONTENT_SEARCH_TIME_BUDGET_MS;
    // Wrapping makes some invalid regexes valid (`a)|(b`), so fff compiles the regex as typed first.
    // It reports an invalid one whenever it returns lines for it.
    let wordQuery =
      regexMode && input.wholeWord && !wholeWordPrefilter
        ? buildWholeWordRegexPrefilter(searchQuery)
        : undefined;
    if (wordQuery !== undefined) {
      const typed = yield* runSearch(input.query, input.limit, "grep", () =>
        finder.grepAsync(searchQuery, {
          mode: "regex",
          smartCase: false,
          maxMatchesPerFile: 1,
          pageSize: 1,
          timeBudgetMs: CONTENT_SEARCH_TIME_BUDGET_MS,
        }),
      );
      if (typed.regexFallbackError !== undefined) wordQuery = undefined;
      else if (typed.items.length === 0 && typed.nextCursor === null) {
        return { matches: [], truncated: false };
      }
    }
    // Grep cursors advance per file; whole-word filtering needs enough raw candidates before advancing.
    const rawPageSize = input.wholeWord
      ? Math.max(input.limit, CONTENT_SEARCH_MAX_MATCHES_PER_FILE)
      : input.limit;
    const matches: Array<ProjectSearchContentsResult["matches"][number]> = [];
    const matchesPerFile = new Map<string, number>();
    let fileCapped = false;
    let nextCursor: GrepCursor | null = null;
    let regexFallbackError: string | undefined;
    let retryPage = false;

    do {
      const remainingTimeBudgetMs = Math.max(1, Math.ceil(deadline - performance.now()));
      const pageCursor = nextCursor;
      const result = yield* runSearch(input.query, input.limit, "grep", () =>
        finder.grepAsync(wordQuery ?? searchQuery, {
          mode: regexMode ? "regex" : "plain",
          smartCase: !input.caseSensitive && !regexMode,
          maxMatchesPerFile: Math.min(CONTENT_SEARCH_MAX_MATCHES_PER_FILE, rawPageSize) + 1,
          pageSize: rawPageSize,
          cursor: nextCursor,
          timeBudgetMs: remainingTimeBudgetMs,
        }),
      );
      // fff searches an invalid pattern as a literal, which would keep our flags or escapes.
      const fallbackError = result.regexFallbackError;
      retryPage =
        regexMode &&
        (!input.caseSensitive || searchQuery !== searchInput.query) &&
        fallbackError !== undefined;
      if (retryPage && fallbackError !== undefined) {
        regexFallbackError = stripInternalRegexFlags(fallbackError);
        ({ searchQuery, regexMode } = buildContentSearchQuery({ ...input, useRegex: false }));
        wordQuery = undefined;
        continue;
      }

      const visibleItems = result.items.filter(
        (match) => !isIgnoredPath(ignoredPaths, match.relativePath, hostIsWindows),
      );
      const rawLineMatches = wholeWordPrefilter
        ? []
        : visibleItems.filter(
            (match) => match.matchRanges.length > 0 && match.lineContent.includes("\uFFFD"),
          );
      const rawLines =
        rawLineMatches.length > 0
          ? yield* readRawLinesForMatches(cwd, path, rawLineMatches)
          : undefined;

      const itemRanges = visibleItems.map((match) =>
        wholeWordPrefilter
          ? findWordRanges(
              match.lineContent,
              wholeWordPrefilter.word,
              true,
              match.lineContent.length,
              wholeWordPrefilter.overlapping,
            )
          : mapContentMatchRanges(
              match.lineContent,
              match.matchRanges,
              rawLines?.get(match),
            ).filter((range) => !input.wholeWord || isWholeWordRange(match.lineContent, range)),
      );
      if (input.wholeWord) {
        const edgeMatches = new Map<GrepMatch, number>();
        for (const [index, match] of visibleItems.entries()) {
          if (
            itemRanges[index]!.some((range) => range.end === match.lineContent.length) &&
            mayHaveMoreLineContent(match.lineContent)
          ) {
            edgeMatches.set(match, index);
          }
        }
        if (edgeMatches.size > 0) {
          // A UTF-8 character can straddle the cut. Read enough bytes to check it in full.
          const extendedLines = yield* readRawLinesForMatches(
            cwd,
            path,
            [...edgeMatches.keys()],
            FFF_LINE_PREVIEW_BYTES + 4,
          );
          for (const [match, index] of edgeMatches) {
            const line = extendedLines.get(match)?.toString("utf8");
            itemRanges[index] = itemRanges[index]!.filter(
              (range) =>
                range.end < match.lineContent.length ||
                (line !== undefined && isWholeWordRange(line, range)),
            );
          }
        }
      }
      // ASCII boundaries admit non-ASCII neighbours. If those used up a file's cap,
      // use exact boundaries before the cursor moves past the file.
      if (
        wholeWordPrefilter &&
        searchQuery !== wholeWordPrefilter.exact &&
        visibleItems.length > CONTENT_SEARCH_MAX_MATCHES_PER_FILE
      ) {
        const byFile = Map.groupBy(itemRanges, (_, index) => visibleItems[index]!.relativePath);
        if (
          byFile
            .values()
            .some(
              (lines) =>
                lines.length > CONTENT_SEARCH_MAX_MATCHES_PER_FILE &&
                lines.some((ranges) => ranges.length === 0),
            )
        ) {
          searchQuery = wholeWordPrefilter.exact;
          retryPage = true;
          continue;
        }
      }
      // A hit past the preview has no range to check, so fff checks the whole line instead, over
      // the same page. A line it does not return again is dropped, as before.
      const confirmedLines = new Set<string>();
      if (
        input.wholeWord &&
        result.regexFallbackError === undefined &&
        visibleItems.some(
          (match, index) =>
            itemRanges[index]!.length === 0 && mayHaveMoreLineContent(match.lineContent),
        )
      ) {
        // A plain query is checked as the same text, escaped, with the case rule plain search takes.
        const confirmationQuery =
          wholeWordPrefilter?.exact ??
          buildWholeWordRegex(
            regexMode
              ? searchQuery
              : `(?${input.caseSensitive ? "" : "i"}:${escapeRegExp(input.query)})`,
            wordRegex !== undefined,
          );
        const confirmation =
          confirmationQuery === searchQuery
            ? result
            : yield* runSearch(input.query, input.limit, "grep", () =>
                finder.grepAsync(confirmationQuery, {
                  mode: "regex",
                  smartCase: false,
                  maxMatchesPerFile: Math.min(CONTENT_SEARCH_MAX_MATCHES_PER_FILE, rawPageSize) + 1,
                  pageSize: rawPageSize,
                  cursor: pageCursor,
                  timeBudgetMs: Math.max(1, Math.ceil(deadline - performance.now())),
                }),
              );
        if (confirmation.regexFallbackError === undefined) {
          for (const match of confirmation.items) {
            confirmedLines.add(`${match.relativePath}\0${match.lineNumber}`);
          }
        }
      }

      for (const [index, match] of visibleItems.entries()) {
        const matchRanges = itemRanges[index]!;
        if (
          input.wholeWord &&
          matchRanges.length === 0 &&
          (!confirmedLines.has(`${match.relativePath}\0${match.lineNumber}`) ||
            (wordRegex === undefined && !mayHaveMoreLineContent(match.lineContent)))
        ) {
          continue;
        }
        const matchPath = toPosixPath(match.relativePath, hostIsWindows);
        const fileMatches = matchesPerFile.get(matchPath) ?? 0;
        if (fileMatches >= CONTENT_SEARCH_MAX_MATCHES_PER_FILE) {
          fileCapped = true;
          continue;
        }
        matchesPerFile.set(matchPath, fileMatches + 1);
        matches.push({
          path: matchPath,
          lineNumber: match.lineNumber,
          lineContent: match.lineContent,
          matchRanges,
        });
      }
      nextCursor = result.nextCursor;
      if (result.regexFallbackError !== undefined) {
        regexFallbackError ??= stripInternalRegexFlags(result.regexFallbackError);
      }
    } while (
      retryPage ||
      (matches.length < input.limit && nextCursor !== null && performance.now() < deadline)
    );

    return {
      matches: matches.slice(0, input.limit),
      truncated: matches.length > input.limit || fileCapped || nextCursor !== null,
      ...(regexFallbackError !== undefined ? { regexFallbackError } : {}),
    };
  });

  return WorkspaceSearchIndex.of({ list, refresh, search, searchContents });
});

export const WORKSPACE_SEARCH_INDEX_VARIANTS = ["paths", "content"] as const;
export type WorkspaceSearchIndexVariant = (typeof WORKSPACE_SEARCH_INDEX_VARIANTS)[number];

export const workspaceSearchIndexKey = (cwd: string, variant: WorkspaceSearchIndexVariant) =>
  `${variant}\n${cwd}`;

function parseWorkspaceSearchIndexKey(key: string): {
  readonly cwd: string;
  readonly variant: WorkspaceSearchIndexVariant;
} {
  const separatorIndex = key.indexOf("\n");
  return {
    variant: key.slice(0, separatorIndex) as WorkspaceSearchIndexVariant,
    cwd: key.slice(separatorIndex + 1),
  };
}

/** @public */
export const layer = (key: string) => {
  const { cwd, variant } = parseWorkspaceSearchIndexKey(key);
  return Layer.effect(WorkspaceSearchIndex, make(cwd, variant));
};

export class WorkspaceSearchIndexMap extends LayerMap.Service<WorkspaceSearchIndexMap>()(
  "t3/workspace/WorkspaceSearchIndexMap",
  {
    lookup: layer,
    idleTimeToLive: WORKSPACE_INDEX_IDLE_TTL,
  },
) {}
