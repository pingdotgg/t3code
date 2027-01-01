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
const NUMBER = String.raw`\p{Nd}[\p{Nd},._٫٬]*(?![\p{Nd},._٫٬])`;
const AMOUNT = String.raw`${NUMBER}(?:[kK]|[mMbBtT]n?|[eE]\p{Nd}+)?`;
const CURRENCY_AMOUNT_QUERY = new RegExp(
  String.raw`^[.٫]?${AMOUNT}(?:[-–]\p{Sc}?(?:${AMOUNT})?)?(?:\+[\p{L}\p{M}]*|%)?(?:\/\p{Sc}?(?:${NUMBER})?[\p{L}\p{M}]*)*[.,;:!?\p{Pe}*~"'«“‘‹’”»›…]*$`,
  "u",
);

/**
 * `$5`, `€9.99` and `$10k` are money, not skills, as are prices as prose writes them
 * (`$5-10`, `$1,000+`, `$5+tax`, `$20/month`, `$3/1M`, `$3/$15`, `$8/user/month`) and the
 * punctuation after one (`$10k.`, `($5)`). Partial forms (`$5-`, `$20/`) match so the menu doesn't
 * flash.
 */
function isCurrencyAmountQuery(query: string): boolean {
  return CURRENCY_AMOUNT_QUERY.test(query);
}

const LINE_REFERENCE_QUERY_PATTERN = new RegExp(
  String.raw`[^:]:\d+(?:[-\u2013]\d+)?[^\w/\\]*(?:$|${SCRIPT_PUNCTUATION.source})`,
  "u",
);

/** `@table.tsx:266-271` and `@terminal-1:12` already name lines, so there is no file left to search for. */
export function isLineReferenceQuery(query: string): boolean {
  return LINE_REFERENCE_QUERY_PATTERN.test(query);
}

const OPENING_BRACKET_PATTERN = /^\p{Ps}$/u;
const CLOSING_BRACKET_PATTERN = /^\p{Pe}$/u;

const MATCHING_CLOSING_BRACKET: Readonly<Record<string, string>> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "（": "）",
  "［": "］",
  "｛": "｝",
  "「": "」",
  "『": "』",
  "【": "】",
  "〔": "〕",
  "《": "》",
  "〈": "〉",
  "〖": "〗",
  "〘": "〙",
  "〚": "〛",
  "｟": "｠",
  "｢": "｣",
};

/** Whether a closing bracket in `query` closes the `open` bracket preceding a path mention. */
export function hasClosedOuterBracket(query: string, open: string | undefined): boolean {
  if (open === undefined || !OPENING_BRACKET_PATTERN.test(open)) return false;
  const close = MATCHING_CLOSING_BRACKET[open];
  let depth = 0;
  if (close !== undefined) {
    for (let i = 0; i < query.length; i += 1) {
      const char = query[i];
      if (char === open) depth += 1;
      else if (char === close) {
        depth -= 1;
        if (depth < 0) return true;
      }
    }
    return false;
  }
  for (const char of query) {
    if (OPENING_BRACKET_PATTERN.test(char)) depth += 1;
    else if (CLOSING_BRACKET_PATTERN.test(char)) {
      depth -= 1;
      if (depth < 0) return true;
    }
  }
  return false;
}

type LineRefState = 0 | 1 | 2 | 3 | 4;

function isAsciiDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isLineRefBreakCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 47 ||
    code === 92
  );
}

// Tracks `[^:]:\d+(?:[-\u2013]\d+)?[^\w/\\]*` incrementally in a single pass:
// 0 = none, 1 = digits, 2 = range dash, 3 = end digits, 4 = trailing punctuation.
function nextLineRefState(
  state: LineRefState,
  word: string,
  index: number,
  queryStart: number,
): LineRefState {
  const code = word.charCodeAt(index);
  if (
    isAsciiDigitCode(code) &&
    index >= queryStart + 2 &&
    word.charCodeAt(index - 1) === 58 &&
    word.charCodeAt(index - 2) !== 58
  ) {
    return 1;
  }
  switch (state) {
    case 0:
      return 0;
    case 1:
      if (isAsciiDigitCode(code)) return 1;
      if (code === 45 || code === 0x2013) return 2;
      return isLineRefBreakCode(code) ? 0 : 4;
    case 2:
      if (isAsciiDigitCode(code)) return 3;
      return isLineRefBreakCode(code) ? 0 : 4;
    case 3:
      if (isAsciiDigitCode(code)) return 3;
      return isLineRefBreakCode(code) ? 0 : 4;
    case 4:
      return isLineRefBreakCode(code) ? 0 : 4;
  }
}

// A full-width currency sign like ￥ starts a skill even in `￥#123`.
const MENTION_BOUNDARY = new RegExp(
  String.raw`${SCRIPT_PUNCTUATION.source}(?<!\p{Sc})|(?<=\p{Ps})#`,
  "gu",
);
const SKILL_PREFIX = /^(?:\p{Sc}|:(?=[\p{L}\p{N}_-]|$))/u;
const PATH_PREFIX = /^\(?@/;

// Keep punctuation in file names like `@说明，草稿`, but never fall back to an earlier
// mention once another starts, even after the new one ends (`@src，#123。`).
export function composerTokenStart(word: string): number {
  const initialHead = word.slice(0, 3);
  let start = 0;
  let segmentStart = 0;
  let segmentStartsWithSlash = initialHead.startsWith("/");
  let segmentStartsWithSkill = SKILL_PREFIX.test(initialHead);
  let segmentOpeningBracketsOnly = true;
  let segmentScannedTo = 0;

  let pathQueryStart = -1;
  let outerOpen: string | undefined;
  let outerClose: string | undefined;
  let bracketDepth = 0;
  let lineRef: LineRefState = 0;
  let pathClosed = false;
  let pathScannedTo = 0;

  const resetToken = (nextStart: number) => {
    start = nextStart;
    if (word[nextStart] === "@") {
      pathQueryStart = nextStart + 1;
      const prev = nextStart > 0 ? word[nextStart - 1] : undefined;
      outerOpen = prev !== undefined && OPENING_BRACKET_PATTERN.test(prev) ? prev : undefined;
    } else if (word[nextStart] === "(" && word[nextStart + 1] === "@") {
      pathQueryStart = nextStart + 2;
      outerOpen = "(";
    } else {
      pathQueryStart = -1;
      outerOpen = undefined;
    }
    outerClose = outerOpen !== undefined ? MATCHING_CLOSING_BRACKET[outerOpen] : undefined;
    bracketDepth = 0;
    lineRef = 0;
    pathClosed = false;
    pathScannedTo = pathQueryStart;
  };

  const advancePathScan = (limit: number) => {
    if (pathQueryStart < 0 || pathClosed) return;
    for (; pathScannedTo < limit; pathScannedTo += 1) {
      const char = word[pathScannedTo]!;
      if (outerOpen !== undefined) {
        if (outerClose !== undefined ? char === outerOpen : OPENING_BRACKET_PATTERN.test(char)) {
          bracketDepth += 1;
        } else if (
          outerClose !== undefined ? char === outerClose : CLOSING_BRACKET_PATTERN.test(char)
        ) {
          bracketDepth -= 1;
          if (bracketDepth < 0) {
            pathClosed = true;
            return;
          }
        }
      }
      if (
        lineRef !== 0 &&
        word.charCodeAt(pathScannedTo) >= 0x060c &&
        SCRIPT_PUNCTUATION.test(char)
      ) {
        pathClosed = true;
        return;
      }
      lineRef = nextLineRefState(lineRef, word, pathScannedTo, pathQueryStart);
    }
  };

  const isSegmentOpeningBracketsOnly = (limit: number): boolean => {
    if (limit <= segmentStart || !segmentOpeningBracketsOnly) return false;
    for (; segmentScannedTo < limit; segmentScannedTo += 1) {
      if (!OPENING_BRACKET_PATTERN.test(word[segmentScannedTo]!)) {
        segmentOpeningBracketsOnly = false;
        return false;
      }
    }
    return true;
  };

  resetToken(0);
  for (const match of word.matchAll(MENTION_BOUNDARY)) {
    if (match[0] === "#") {
      // A bracket can introduce a PR in prose or right after script punctuation (`@src，(#123`),
      // but can also belong to an active path (`@docs/说明，草稿/(#123`), skill (`$review(#123`),
      // or absolute path (`请看，/tmp/(#123`).
      advancePathScan(match.index);
      const activePath =
        pathQueryStart >= 0 &&
        !pathClosed &&
        lineRef === 0 &&
        !(segmentStart > start && isSegmentOpeningBracketsOnly(match.index));
      if (!segmentStartsWithSlash && !segmentStartsWithSkill && !activePath) {
        resetToken(match.index);
      }
      continue;
    }
    const next = match.index + match[0].length;
    const head = word.slice(next, next + 3);
    segmentStart = next;
    segmentScannedTo = next;
    segmentOpeningBracketsOnly = true;
    segmentStartsWithSlash = head.startsWith("/");
    segmentStartsWithSkill = SKILL_PREFIX.test(head);
    if (head.startsWith("#") || PATH_PREFIX.test(head) || segmentStartsWithSkill) {
      resetToken(next);
    }
  }
  return start;
}

const PULL_REQUEST_TRIGGER_PATTERN = /^#([\p{L}\p{N}][\p{L}\p{M}\p{N}_-]*)?$/u;

function detectComposerPullRequestTrigger(token: string, cursor: number) {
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

// Stop a skill query at script punctuation so prose after it ends the menu.
const SKILL_TRIGGER_PATTERN = new RegExp(
  String.raw`^\p{Sc}((?:(?!${SCRIPT_PUNCTUATION.source})\S)*)$`,
  "u",
);

// `:skill-name` expands a local skill into prompt text; `:` alone or before a letter, digit, `_` or `-`.
const COLON_SKILL_TRIGGER_PATTERN = new RegExp(
  String.raw`^:(?=[\p{L}\p{N}_-]|$)((?:(?!${SCRIPT_PUNCTUATION.source})\S)*)$`,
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

const PATH_TRIGGER_PATTERN = /(?:^|(?<=^\())@(\S*)$/u;

function detectComposerPathTrigger(
  token: string,
  tokenStart: number,
  cursor: number,
  precedingChar?: string,
) {
  const match = PATH_TRIGGER_PATTERN.exec(token);
  if (!match) return null;
  const query = match[1] ?? "";
  if (isLineReferenceQuery(query)) return null;
  // A closing bracket matching the opening `(` or full-width bracket ends the mention;
  // balanced inner brackets (`(@app/(home)/a.ts`, `（@docs/说明（草稿）`) stay open.
  const outerBracket = match.index > 0 ? token[match.index - 1] : precedingChar;
  if (outerBracket !== undefined && hasClosedOuterBracket(query, outerBracket)) {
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
  const wordStart = tokenIdx + 1;
  const tokenStart = wordStart + composerTokenStart(text.slice(wordStart, cursor));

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
  const precedingChar = tokenStart > wordStart ? text[tokenStart - 1] : undefined;
  return detectComposerPathTrigger(token, tokenStart, cursor, precedingChar);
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
