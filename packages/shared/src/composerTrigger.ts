import type { PullRequestReferenceSigil } from "@t3tools/contracts/pullRequest";

import { parseMarkdownFileLink, SCRIPT_PUNCTUATION } from "./markdownLinks.ts";
import { trimMessageText } from "./model.ts";

export type ComposerTriggerKind = "path" | "pull-request" | "slash-command" | "skill";
export type ComposerSlashCommand = "model" | "plan" | "default";

export interface ComposerTrigger {
  kind: ComposerTriggerKind;
  query: string;
  /** What to search for while no result shows that `query`, typed on across a space, is still a name. */
  searchQuery?: string;
  /**
   * The text is as likely prose as a reference (`!important`, a sentence's ` !`): the menu offers
   * its results, and Enter completes only a row the user moved to.
   */
  tentative?: true;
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

/** `@table.tsx:266-271` and `@terminal-1:12` already name lines, so there is no file left to search for. */
export function isLineReferenceQuery(query: string): boolean {
  return /[^:]:\d+(?:[-\u2013]\d+)?[^\w/\\]*$/u.test(query);
}

const PULL_REQUEST_QUERY = String.raw`([\p{L}\p{N}][\p{L}\p{M}\p{N}_-]*)?$`;

// In a word that starts with a mention or path, a bracket may belong to the name still being
// spelled (`@docs/a(#123`, `@【需求】#12.md`) and a full-width currency sign starts a skill, so only
// the other full-width marks start a pull request there.
const MENTION_SEPARATOR = String.raw`(?![\p{Ps}\p{Pe}\p{Sc}])${SCRIPT_PUNCTUATION.source}`;

/** The patterns for a host that writes `sigil` before a change request's number. */
function mentionGrammar(sigil: PullRequestReferenceSigil) {
  const separatedPullRequest = `${sigil}(?<=${MENTION_SEPARATOR}${sigil})`;
  // An `@` or change request mention that starts right after full-width punctuation inside a
  // word. Each branch reads its own character first, so long words are scanned quickly.
  const separatedReference = String.raw`@(?<=${SCRIPT_PUNCTUATION.source}@)|${separatedPullRequest}`;
  const separatedMention = String.raw`${separatedReference}|\p{Sc}(?=[a-zA-Z])(?<=${MENTION_SEPARATOR}.)`;
  return {
    // Pull request chips also start right after full-width punctuation, as in `请看，#123`.
    pullRequest: new RegExp(
      String.raw`(?:^|\p{Ps}|${SCRIPT_PUNCTUATION.source})${sigil}${PULL_REQUEST_QUERY}`,
      "u",
    ),
    separatedPullRequest: new RegExp(`${separatedPullRequest}${PULL_REQUEST_QUERY}`, "u"),
    separatedReference: new RegExp(separatedReference, "u"),
    separatedMention: new RegExp(separatedMention, "u"),
    // File chips also start after a word-leading `(` or full-width punctuation, as in `请看，@src`,
    // so a later `，@` or `，#` begins the next mention while other full-width marks stay in the file name.
    path: new RegExp(
      String.raw`(?:^|(?<=^\()|(?<=${SCRIPT_PUNCTUATION.source}))@((?:(?!${separatedMention})\S)*)$`,
      "u",
    ),
  };
}

type MentionGrammar = ReturnType<typeof mentionGrammar>;

const MENTION_GRAMMARS: Record<PullRequestReferenceSigil, MentionGrammar> = {
  "#": mentionGrammar("#"),
  "!": mentionGrammar("!"),
};

/**
 * A mention that starts right after full-width punctuation inside a word. It ends the `@` mention
 * before it, which does not come back once the new one is finished (`@src，#123。`). A currency
 * sign counts only before a letter, so a price stays in a file name (`@报价，￥100`).
 */
export function separatedMentionPattern(changeRequestSigil: PullRequestReferenceSigil = "#") {
  return MENTION_GRAMMARS[changeRequestSigil].separatedMention;
}

function detectComposerPullRequestTrigger(
  token: string,
  cursor: number,
  sigil: PullRequestReferenceSigil,
  grammar: MentionGrammar,
) {
  const pattern = /^[/@\p{Sc}]/u.test(token) ? grammar.separatedPullRequest : grammar.pullRequest;
  const match = pattern.exec(token);
  if (!match) return null;
  const query = match[1] ?? "";
  // `!` also negates and ends sentences. A number after it is a reference; a word or nothing may
  // be one only where prose puts it, not after a bracket as in `if (!enabled`.
  const tentative = sigil === "!" && !/^\p{Nd}+$/u.test(query);
  if (tentative && /^\p{Ps}/u.test(match[0])) return null;
  return {
    kind: "pull-request" as const,
    query,
    ...(tentative ? { tentative } : {}),
    rangeStart: cursor - query.length - 1,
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

function detectComposerPathTrigger(
  token: string,
  tokenStart: number,
  cursor: number,
  grammar: MentionGrammar,
) {
  const match = grammar.path.exec(token);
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

function detectComposerMentionTrigger(
  token: string,
  tokenStart: number,
  cursor: number,
  sigil: PullRequestReferenceSigil,
) {
  const grammar = MENTION_GRAMMARS[sigil];
  const pullRequestTrigger = detectComposerPullRequestTrigger(token, cursor, sigil, grammar);
  if (pullRequestTrigger) return pullRequestTrigger;
  const skillTrigger = detectComposerSkillTrigger(token, tokenStart, cursor);
  if (skillTrigger !== undefined) return skillTrigger;
  return detectComposerPathTrigger(token, tokenStart, cursor, grammar);
}

const WHITESPACE_SCAN_CHUNK = 1024;

/**
 * `changeRequestSigil` is what the project's host writes before a change request's number: `!` on
 * GitLab, where `#` names an issue and stays text.
 */
export function detectComposerTrigger(
  text: string,
  cursorInput: number,
  changeRequestSigil: PullRequestReferenceSigil = "#",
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
    // `/tmp/log，@src` mentions a file right after the path.
    const mention = MENTION_GRAMMARS[changeRequestSigil].separatedReference.test(token)
      ? detectComposerMentionTrigger(token, tokenStart, cursor, changeRequestSigil)
      : null;
    if (mention) return mention;
    if (isPathWord(text, tokenStart, cursor, wsCheck)) return null;
    return {
      kind: "slash-command",
      query: token.slice(1),
      rangeStart: tokenStart,
      rangeEnd: cursor,
    };
  }
  return detectComposerMentionTrigger(token, tokenStart, cursor, changeRequestSigil);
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

/**
 * `/captain [prompt]` as the whole message: the thread becomes a captain, or starts as one, and
 * the prompt is sent to it.
 */
export function parseCaptainCommand(text: string): { prompt: string } | null {
  const match = /^\/captain(?=\s|$)([\s\S]*)$/i.exec(text.trim());
  return match ? { prompt: trimMessageText(match[1] ?? "") } : null;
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
