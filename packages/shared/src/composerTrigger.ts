import { parseMarkdownFileLink, SCRIPT_PUNCTUATION } from "./markdownLinks.ts";
import { trimMessageText } from "./model.ts";

export type ComposerTriggerKind = "path" | "pull-request" | "slash-command" | "skill";
export type ComposerSlashCommand = "model" | "plan" | "default";

export interface ComposerTrigger {
  kind: ComposerTriggerKind;
  query: string;
  /** What to search for while no result shows that `query`, typed on across a space, is still a name. */
  searchQuery?: string;
  rangeStart: number;
  rangeEnd: number;
}

function composerFileLinkBasename(path: string): string {
  const separatorIndex = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return separatorIndex >= 0 ? path.slice(separatorIndex + 1) : path;
}

// Numeric bracket entities avoid TeX `\[…\]` math delimiters; inline formatting, HTML and autolink starts stay escaped.
function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/[\\[\]*_~&`<]/g, (char) =>
    char === "[" ? "&#91;" : char === "]" ? "&#93;" : `\\${char}`,
  );
}

function encodeMarkdownLinkDestination(path: string): string {
  return encodeURI(path)
    .replaceAll("(", "%28")
    .replaceAll(")", "%29")
    .replaceAll("&", "%26")
    .replaceAll("#", "%23")
    .replaceAll("?", "%3F")
    .replaceAll("\\", "%5C");
}

const DRIVE_OR_ROOTED_PATH_PATTERN = /^(?:[a-z]:[\\/]|[\\/])/i;
const URI_SCHEME_PREFIX_PATTERN = /^[a-z][a-z\d+.-]*:/i;

// Relative paths need `./` when the parser rejects them or reads their prefix as a URI scheme.
function needsDotSlashPrefix(path: string): boolean {
  return (
    path.length > 0 &&
    !DRIVE_OR_ROOTED_PATH_PATTERN.test(path) &&
    (URI_SCHEME_PREFIX_PATTERN.test(path) ||
      !parseMarkdownFileLink(encodeMarkdownLinkDestination(path)))
  );
}

export function serializeComposerFileLink(path: string): string {
  const label = escapeMarkdownLinkLabel(composerFileLinkBasename(path));
  const destination = encodeMarkdownLinkDestination(path);
  return `[${label}](${needsDotSlashPrefix(path) ? `./${destination}` : destination})`;
}

/** The file a composer link names. Drops only the `./` serializeComposerFileLink adds, not one the author wrote. */
export function composerFileLinkPath(encodedDestination: string, decodedPath: string): string {
  if (!encodedDestination.startsWith("./")) return decodedPath;
  const bare = decodedPath.slice(2);
  return needsDotSlashPrefix(bare) &&
    encodeMarkdownLinkDestination(bare) === encodedDestination.slice(2)
    ? bare
    : decodedPath;
}

function clampCursor(text: string, cursor: number): number {
  if (!Number.isFinite(cursor)) return text.length;
  return Math.max(0, Math.min(text.length, Math.floor(cursor)));
}

function isWhitespace(char: string): boolean {
  return /\s/.test(char);
}

/** A second slash or backslash makes the whole word a path, even when the caret precedes it. */
function isPathWord(
  text: string,
  wordStart: number,
  cursor: number,
  isWhitespaceChar: (char: string) => boolean,
): boolean {
  let wordEnd = cursor;
  while (wordEnd < text.length && !isWhitespaceChar(text[wordEnd] ?? "")) {
    wordEnd += 1;
  }
  return /[/\\]/.test(text.slice(wordStart + 1, wordEnd));
}

// News style writes millions, billions and trillions as `$40mn`, `£1.2bn` and `$3tn`.
// The lookahead stops a long run of separators from being retried at every length.
const AMOUNT = String.raw`\p{Nd}[\p{Nd},._٫٬]*(?![\p{Nd},._٫٬])(?:[kK]|[mMbBtT]n?|[eE]\p{Nd}+)?`;
const CURRENCY_AMOUNT_QUERY = new RegExp(
  String.raw`^[.٫]?${AMOUNT}(?:[-–]\p{Sc}?(?:${AMOUNT})?)?(?:\+[A-Za-z]*|%)?(?:\/(?:\p{Nd}+(?:[.٫]\p{Nd}+)?)?[A-Za-z]*)*[.,;:!?\p{Pe}*~"'«“‘‹’”»›…]*$`,
  "u",
);

/**
 * `$5`, `€9.99` and `$10k` are money, not skills, as are prices as prose writes them
 * (`$5-10`, `$1,000+`, `$5+tax`, `$20/month`, `$3/1M`, `$8/user/month`) and the punctuation after
 * one (`$10k.`, `($5)`). Partial forms (`$5-`, `$20/`) match so the menu doesn't flash.
 */
function isCurrencyAmountQuery(query: string): boolean {
  return CURRENCY_AMOUNT_QUERY.test(query);
}

/** `@table.tsx:266-271` and `@terminal-1:12` already name lines, so there is no file left to search for. */
export function isLineReferenceQuery(query: string): boolean {
  return /[^:]:\d+(?:-\d+)?[^\w/\\]*$/u.test(query);
}

// Pull request chips also start right after full-width punctuation, as in `请看，#123`.
const PULL_REQUEST_TRIGGER_PATTERN = new RegExp(
  String.raw`(?:^|\p{Ps}|${SCRIPT_PUNCTUATION.source})#([\p{L}\p{N}][\p{L}\p{M}\p{N}_-]*)?$`,
  "u",
);

function detectComposerPullRequestTrigger(token: string, cursor: number) {
  if (/^[@\p{Sc}]/u.test(token)) return null;
  const match = PULL_REQUEST_TRIGGER_PATTERN.exec(token);
  if (!match) return null;
  const query = match[1] ?? "";
  return {
    kind: "pull-request" as const,
    query,
    rangeStart: cursor - query.length - 1,
    rangeEnd: cursor,
  };
}

const MAX_AT_TRIGGER_QUERY_CHARS = 80;
const MAX_AT_TRIGGER_QUERY_SPACES = 5;
const COMPLETED_FILE_MENTION_FIRST_TOKEN = /^(?:["']|.*[\\/]|.+\.[A-Za-z0-9]{1,8}$)/;

function detectMultiWordAtTrigger(
  text: string,
  cursor: number,
  wsCheck: (char: string) => boolean,
): ComposerTrigger | null {
  let lineStart = cursor;
  while (lineStart > 0 && text[lineStart - 1] !== "\n" && text[lineStart - 1] !== "\r") {
    lineStart -= 1;
  }
  const lineSlice = text.slice(lineStart, cursor);
  const atOffset = lineSlice.lastIndexOf("@");
  if (atOffset < 0) return null;
  const atIndex = lineStart + atOffset;
  if (atIndex > 0 && !wsCheck(text[atIndex - 1] ?? "")) return null;
  const query = text.slice(atIndex + 1, cursor);
  if (query.length === 0 || query.length > MAX_AT_TRIGGER_QUERY_CHARS) return null;
  if (wsCheck(query[0] ?? "")) return null;
  if (/\s{2,}/.test(query)) return null;
  if (/[.!?;,]\s/.test(query)) return null;
  if (/\]\(/.test(query)) return null;
  const firstSpaceIdx = query.search(/\s/);
  if (firstSpaceIdx >= 0) {
    const firstToken = query.slice(0, firstSpaceIdx);
    if (COMPLETED_FILE_MENTION_FIRST_TOKEN.test(firstToken) || isLineReferenceQuery(firstToken)) {
      return null;
    }
  }
  const spaceGroups = query.match(/\s+/g);
  if (spaceGroups && spaceGroups.length > MAX_AT_TRIGGER_QUERY_SPACES) return null;
  return {
    kind: "path",
    query,
    rangeStart: atIndex,
    rangeEnd: cursor,
  };
}

// Skill chips also start right after full-width punctuation, as in `请用，$review`.
const SKILL_TRIGGER_PATTERN = new RegExp(
  String.raw`(?:^|(?<=${SCRIPT_PUNCTUATION.source}))\p{Sc}((?:(?!${SCRIPT_PUNCTUATION.source})\S)*)$`,
  "u",
);

// `:skill-name` expands a local skill into prompt text; `:` alone or before a letter, digit, `_` or `-`.
const COLON_SKILL_TRIGGER_PATTERN = new RegExp(
  String.raw`(?:^|(?<=${SCRIPT_PUNCTUATION.source})):(?=[\p{L}\p{N}_-]|$)((?:(?!${SCRIPT_PUNCTUATION.source})\S)*)$`,
  "u",
);

/** The skill trigger in a word, `null` for a money amount, or `undefined` when the word has none. */
function detectComposerSkillTrigger(token: string, tokenStart: number, cursor: number) {
  const colonMatch = COLON_SKILL_TRIGGER_PATTERN.exec(token);
  const match = colonMatch ?? SKILL_TRIGGER_PATTERN.exec(token);
  if (!match) return undefined;
  const query = match[1] ?? "";
  if (!colonMatch && isCurrencyAmountQuery(query)) return null;
  return {
    kind: "skill" as const,
    query,
    rangeStart: tokenStart + match.index,
    rangeEnd: cursor,
  };
}

// File chips also start after a word-leading `(` or full-width punctuation, as in `请看，@src`,
// so a later `，@` begins the next mention while full-width marks inside a file name stay in the query.
const PATH_TRIGGER_PATTERN = new RegExp(
  String.raw`(?:^|(?<=^\()|(?<=${SCRIPT_PUNCTUATION.source}))@((?:(?!${SCRIPT_PUNCTUATION.source}@)\S)*)$`,
  "u",
);

function detectComposerPathTrigger(token: string, tokenStart: number, cursor: number) {
  const match = PATH_TRIGGER_PATTERN.exec(token);
  if (!match) return null;
  const query = match[1] ?? "";
  if (isLineReferenceQuery(query)) return null;
  // The `)` that closes `(@src/a.ts)` ends the mention; `(@app/(home)/a.ts` keeps its own pair.
  if (token[match.index - 1] === "(" && query.split(")").length > query.split("(").length) {
    return null;
  }
  return {
    kind: "path" as const,
    query,
    rangeStart: tokenStart + match.index,
    rangeEnd: cursor,
  };
}

const WHITESPACE_SCAN_CHUNK = 1024;

export function detectComposerTrigger(
  text: string,
  cursorInput: number,
  isWhitespaceChar?: (char: string) => boolean,
): ComposerTrigger | null {
  const cursor = clampCursor(text, cursorInput);
  const wsCheck = isWhitespaceChar ?? isWhitespace;
  let tokenIdx = cursor - 1;
  // Pasted blobs can be one huge word; skip whole whitespace-free chunks before the per-character scan.
  if (!isWhitespaceChar) {
    while (
      tokenIdx >= WHITESPACE_SCAN_CHUNK - 1 &&
      !/\s/.test(text.slice(tokenIdx - WHITESPACE_SCAN_CHUNK + 1, tokenIdx + 1))
    ) {
      tokenIdx -= WHITESPACE_SCAN_CHUNK;
    }
  }
  while (tokenIdx >= 0 && !wsCheck(text[tokenIdx] ?? "")) {
    tokenIdx -= 1;
  }
  const tokenStart = tokenIdx + 1;

  const token = text.slice(tokenStart, cursor);
  if (token.startsWith("/")) {
    if (isPathWord(text, tokenStart, cursor, wsCheck)) return null;
    return {
      kind: "slash-command",
      query: token.slice(1),
      rangeStart: tokenStart,
      rangeEnd: cursor,
    };
  }
  const pullRequestTrigger = detectComposerPullRequestTrigger(token, cursor);
  if (pullRequestTrigger) return pullRequestTrigger;
  const skillTrigger = detectComposerSkillTrigger(token, tokenStart, cursor);
  if (skillTrigger !== undefined) return skillTrigger;
  // A word that is an @ mention, even a line reference, never widens into a multi-word search.
  if (PATH_TRIGGER_PATTERN.test(token)) return detectComposerPathTrigger(token, tokenStart, cursor);
  return detectMultiWordAtTrigger(text, cursor, wsCheck);
}

/** Sending trims the message, so a trigger after only whitespace still starts it. */
export function isTriggerAtPromptStart(
  text: string,
  trigger: Pick<ComposerTrigger, "rangeStart">,
): boolean {
  return text.slice(0, trigger.rangeStart).trim() === "";
}

export function replaceTextRange(
  text: string,
  rangeStart: number,
  rangeEnd: number,
  replacement: string,
): { text: string; cursor: number } {
  const safeStart = Math.max(0, Math.min(text.length, rangeStart));
  const safeEnd = Math.max(safeStart, Math.min(text.length, rangeEnd));
  const nextText = `${text.slice(0, safeStart)}${replacement}${text.slice(safeEnd)}`;
  return { text: nextText, cursor: safeStart + replacement.length };
}

/** A message that only invokes a slash command, such as `/context all`, not a path like `/src/a.ts`. */
export function isSlashCommand(message: {
  readonly text: string;
  readonly attachments: ReadonlyArray<unknown>;
}): boolean {
  return message.attachments.length === 0 && /^\/[\w:-]+(?:\s|$)/u.test(message.text.trim());
}

/** `/clear` as the whole message arms a fresh session instead of sending. */
export function isClearComposerCommand(text: string): boolean {
  return /^\/clear\s*$/i.test(text.trim());
}

/** `/seppuku` as the whole message deletes the thread instead of sending. */
export function isSeppukuComposerCommand(text: string): boolean {
  return /^\/seppuku\s*$/i.test(text.trim());
}

export function isForkComposerCommand(text: string): boolean {
  return text.trim().toLowerCase() === "/fork";
}

/**
 * `/side [prompt]`, or its alias `/btw [prompt]`, as the whole message. A `/btw` repeated on the
 * same line counts once: Claude Code refuses a prompt that opens with `/btw` without calling the
 * model. After `/side` it stays in the prompt, where it may name a path such as a `/btw` route.
 */
export function parseSideChatCommand(text: string): { prompt: string } | null {
  const match = /^\/(?:side|btw(?:[^\S\n]+\/btw)*)(?=\s|$)[^\S\n]*([\s\S]*)$/i.exec(text.trim());
  return match ? { prompt: trimMessageText(match[1] ?? "") } : null;
}
