import { collectComposerContextReferences } from "./composerContextReferences.ts";
import { composerFileLinkPath } from "./composerTrigger.ts";
import { markdownCodeRanges, SCRIPT_PUNCTUATION } from "./markdownLinks.ts";
import { fileBasename } from "./path.ts";

// A transcript can shift an open chip. Only follow it if exactly one side still anchors it.
export function resolveComposerChipRange(
  original: string,
  current: string,
  { source, start, end }: { readonly source: string; readonly start: number; readonly end: number },
) {
  if (original.slice(start, end) !== source) return null;
  if (current === original) return { current, start, end };
  const before = current.startsWith(original.slice(0, end));
  const after = current.endsWith(original.slice(start));
  if (before === after) return null;
  const offset = after ? current.length - original.length : 0;
  return { current, start: start + offset, end: end + offset };
}

/** The formulas a Markdown parser finds in text, as source offsets. */
export type FindMathRanges = (
  text: string,
) => ReadonlyArray<{ readonly start: number; readonly end: number }>;

export type ComposerInlineToken =
  | {
      readonly type: "mention";
      readonly value: string;
      readonly source: string;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly type: "skill";
      readonly value: string;
      readonly source: string;
      readonly start: number;
      readonly end: number;
    };

export interface CollectComposerInlineTokensOptions {
  readonly preserveTrailingFrom?: ReadonlyArray<ComposerInlineToken>;
  /** Formulas keep their literal tokens; without it, nothing is read as math. */
  readonly findMath?: FindMathRanges;
  /** The text's own `collectComposerContextReferences` result, when the caller already has it. */
  readonly contextReferences?: ReadonlyArray<{ start: number; end: number }>;
}

export const SKILL_TRAILING_PUNCTUATION = `*~.,;:!?…)]}"'’”»`;
const SKILL_TRAILING_END = String.raw`\s|$|${SCRIPT_PUNCTUATION.source}`;
export const SKILL_TRAILING_BOUNDARY = String.raw`(?=${SKILL_TRAILING_END}|[${SKILL_TRAILING_PUNCTUATION.replace("]", "\\]")}]+(?=${SKILL_TRAILING_END}))`;
// Amounts and ranges of them (`$20k`, `$40mn`, `$50-100k`) are money, as in composerTrigger.ts.
const AMOUNT = String.raw`[0-9][0-9_]*(?:[kK]|[mMbBtT]n?|[eE][0-9]+)?`;
// Bold, italic and strikethrough markers may wrap a skill (`**$review**`), as they do a file link.
const SKILL_MENTION_SOURCE = String.raw`((?:^|\s|${SCRIPT_PUNCTUATION.source})[*~]*)\p{Sc}(?!${AMOUNT}(?:-${AMOUNT})?(?![a-zA-Z0-9_-]|:[a-zA-Z0-9_-]))(?=[a-zA-Z0-9:_-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9_-]*(?::[a-zA-Z0-9_-]+)*)`;
// Keep bare `$name` and `$name:` unchipped at end-of-input while typing.
const SKILL_TOKEN_REGEX = new RegExp(
  `${SKILL_MENTION_SOURCE}(?!(?::)?$)${SKILL_TRAILING_BOUNDARY}`,
  "gu",
);
export const SKILL_MENTION_PATTERN = new RegExp(
  `${SKILL_MENTION_SOURCE}${SKILL_TRAILING_BOUNDARY}`,
  "gu",
);

const QUOTED_MENTION_SOURCE = String.raw`@"((?:\\.|[^"\\])+)"`;
const QUOTED_MENTION_REGEX = new RegExp(String.raw`(?<=^|\s)${QUOTED_MENTION_SOURCE}(?=\s|$)`, "g");

function collectQuotedMentionRanges(text: string) {
  if (!text.includes('@"')) return [];
  return Array.from(text.matchAll(QUOTED_MENTION_REGEX), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
}

/** Where tokens ending by `through` are literal: code for every token, quoted paths too for skills. */
function literalRanges(text: string, through: number) {
  if (through === 0) return { code: [], skills: [] };
  const quoted = collectQuotedMentionRanges(text);
  const last = quoted.findLast((range) => range.start < through);
  const lineEnd = text.indexOf("\n", Math.max(through, last?.end ?? 0));
  const source = lineEnd === -1 ? text : text.slice(0, lineEnd);
  let code = markdownCodeRanges(source);
  // Backticks and fence lines in a path that opens outside code are not Markdown. One that opens
  // inside code stays unmasked, so its quote cannot hide the closing fence. Masking them together
  // keeps this to two scans however many paths there are.
  let masked = "";
  let maskedThrough = 0;
  let next = 0;
  for (const { start, end } of quoted) {
    while (next < code.length && code[next]!.end <= start) next += 1;
    const range = code[next];
    if (!range) break;
    if (range.start <= start || range.start >= end) continue;
    // Line breaks stay: inline code does not pair across them.
    masked +=
      source.slice(maskedThrough, start) + source.slice(start, end).replace(/[^\r\n]/g, "x");
    maskedThrough = end;
  }
  if (maskedThrough > 0) code = markdownCodeRanges(masked + source.slice(maskedThrough));
  return { code, skills: [...code, ...excludeOverlappingRanges(quoted, code)] };
}

/**
 * The end of the last mention that could open in code, or 0. Most drafts that mix mentions with
 * code have none, and skip the Markdown scan on every keystroke.
 */
function possibleCodeMentionEnd(text: string, mentions: ReadonlyArray<ComposerInlineToken>) {
  let through = 0;
  let from = 0;
  let fenced = false;
  let lineMayBeCode = false;
  for (const { start, end } of [...mentions].sort((a, b) => a.start - b.start)) {
    const before = text.slice(from, start);
    const lineBreak = before.lastIndexOf("\n");
    if (lineBreak !== -1) lineMayBeCode = false;
    lineMayBeCode ||= /`|\t| {4}/.test(before.slice(lineBreak + 1));
    fenced ||= /```|~~~/.test(before);
    if (fenced || lineMayBeCode) through = Math.max(through, end);
    from = start;
  }
  return through;
}

/** Drops mentions that open in code. Backticks in a file name do not make its chip code. */
function excludeCodeMentions(
  mentions: ReadonlyArray<ComposerInlineToken>,
  code: ReadonlyArray<{ readonly start: number; readonly end: number }>,
) {
  return excludeOverlappingRanges(
    mentions.map((token) => ({ token, start: token.start, end: token.start + 1 })),
    code,
  ).map(({ token }) => token);
}

/** Ranges where `$name` is literal, in text order: Markdown code and quoted file mentions. */
export function skillMentionExcludedRanges(text: string) {
  return literalRanges(text, text.length).skills.sort((a, b) => a.start - b.start);
}

/** Skills named in Markdown source. In code or quoted file mentions, `$name` is literal. */
export function matchSkillMentions(text: string) {
  const items = Array.from(text.matchAll(SKILL_MENTION_PATTERN), (match) => ({
    name: match[2] ?? "",
    start: match.index + (match[1]?.length ?? 0),
    end: match.index + match[0].length,
  }));
  const last = items.at(-1);
  return last ? excludeOverlappingRanges(items, literalRanges(text, last.end).skills) : [];
}

/** Rewrites the skills `matchSkillMentions` finds; `undefined` keeps one as written. */
export function replaceSkillMentions(text: string, replace: (name: string) => string | undefined) {
  let result = "";
  let cursor = 0;
  for (const { name, start, end } of matchSkillMentions(text)) {
    result += text.slice(cursor, start) + (replace(name) ?? text.slice(start, end));
    cursor = end;
  }
  return result + text.slice(cursor);
}

// Markers that wrap a formula from the left: `($x$)`, `（$x$）`, `**$a + b$**`.
const FORMULA_OPEN_MARKERS = "(（*~";
const WRAPPED_FORMULA_REGEX = /\$\$[^$]+\$\$|\$(?!\s)[^$\r\n]*[^$\s]\$/y;
const MENTION_TOKEN_REGEX = new RegExp(
  String.raw`(^|\s)(?:${QUOTED_MENTION_SOURCE}|@([^\s@"]+))(?=\s)`,
  "g",
);
// Bound unmatched-bracket rescans to avoid quadratic work; only basenames survive, and common filesystems cap them at 255.
const MAX_FILE_LINK_LABEL_LENGTH = 512;
// Sentence punctuation typed after a chip, as in `[a.md](a.md). Thanks`, is not part of the link, nor are bold, italic or strikethrough markers (`**[a.md](a.md)**`) or wrapping parentheses (`([a.md](a.md))`) or guillemets, single guillemets and German or Danish quotes (`«[a.md](a.md)»`, `‹[a.md](a.md)›`, `„[a.md](a.md)“`).
// Full-width punctuation bounds the link without a space, as CJK text writes `（[a.md](a.md)）。谢谢`.
const MENTION_TRAILING_CHARS = ".,!?;:…’”»›";
const FILE_LINK_TRAILING_CHARS = `*~)"'«“‘‹${MENTION_TRAILING_CHARS}`;
const FILE_LINK_WRAPPERS = `[(*~"'“‘«»„‚‹›]*`;
const FILE_LINK_OPEN_SOURCE = `${FILE_LINK_WRAPPERS})\\[((?:\\\\.|&#9[13];|&(?!#9[13];)|[^[\\]\\\\&]){0,${MAX_FILE_LINK_LABEL_LENGTH}})\\]\\(`;
const FILE_LINK_OPEN_REGEX = new RegExp(
  `((?:^|\\s|${SCRIPT_PUNCTUATION.source})${FILE_LINK_OPEN_SOURCE}`,
  "gu",
);
// A link that opens inside another's destination, where an ASCII comma separates them too.
const NESTED_FILE_LINK_OPEN_REGEX = new RegExp(
  `((?:,|${SCRIPT_PUNCTUATION.source})${FILE_LINK_OPEN_SOURCE}`,
  "gu",
);
// The second group is set only when the destination holds a `](`, which may open a nested link.
const FILE_LINK_DESTINATION_REGEX = new RegExp(
  `(?=[^)\\s])((?:[^)\\s\\]]|\\](?!\\())*)(\\]\\([^)\\s]*)?\\)(?=[${FILE_LINK_TRAILING_CHARS}]*(?:\\s|${SCRIPT_PUNCTUATION.source}))`,
  "uy",
);
// Stops at the end of an unfinished destination, or before a comma in it that may open a link.
const UNFINISHED_DESTINATION_REGEX = new RegExp(`(?:[^)\\s,]|,(?!${FILE_LINK_WRAPPERS}\\[))*`, "y");
const COMMA_FILE_LINK_OPEN_REGEX = new RegExp(`(,${FILE_LINK_OPEN_SOURCE}`, "uy");
// One class, disjoint from SCRIPT_PUNCTUATION, so the repetition cannot backtrack exponentially.
const TRAILING_TOKEN_DELIMITER_REGEX = new RegExp(
  `^(?:[${FILE_LINK_TRAILING_CHARS}]|${SCRIPT_PUNCTUATION.source})*$`,
  "u",
);
const URI_SCHEME_REGEX = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WINDOWS_DRIVE_PATH_REGEX = /^[A-Za-z]:[\\/]/;
const SCOPED_PACKAGE_REFERENCE_REGEX =
  /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*(?:\/[^\s@"]+)*$/;
const DECORATOR_CALL_REFERENCE_REGEX = /^[\p{ID_Start}_$][\p{ID_Continue}.$\u200c\u200d]*\(/u;
const MENTION_TRAILING_PUNCTUATION_REGEX = new RegExp(
  `[${MENTION_TRAILING_CHARS}]|${SCRIPT_PUNCTUATION.source}`,
  "u",
);

function stripTrailingMentionPunctuation(path: string): string {
  let end = path.length;
  const extraCloseParens = { ")": 0, "）": 0 };
  for (const char of path) {
    if (char === ")" || char === "）") extraCloseParens[char] += 1;
    else if (char === "(") extraCloseParens[")"] -= 1;
    else if (char === "（") extraCloseParens["）"] -= 1;
  }
  while (end > 0) {
    const char = path[end - 1] ?? "";
    if (char === ")" || char === "）") {
      if (extraCloseParens[char] <= 0) break;
      extraCloseParens[char] -= 1;
    } else if (char === "（" || !MENTION_TRAILING_PUNCTUATION_REGEX.test(char)) break;
    end -= 1;
  }
  return path.slice(0, end);
}

interface FileLinkMatch {
  readonly index: number;
  readonly prefix: string;
  readonly label: string;
  readonly encodedPath: string;
  readonly end: number;
}

// Full-width punctuation starts a link without a space, so unclosed links in CJK text would rescan
// to the same `)` or whitespace from every mark. A destination that failed there fails the same
// way for each later link whose destination starts before it, so those are skipped.
function* fileLinkMatches(text: string) {
  if (!text.includes("](")) return;
  const open = new RegExp(FILE_LINK_OPEN_REGEX);
  let failedThrough = -1;
  let match = open.exec(text);
  while (match) {
    const destinationStart = match.index + match[0].length;
    FILE_LINK_DESTINATION_REGEX.lastIndex = destinationStart;
    const destination =
      destinationStart > failedThrough ? FILE_LINK_DESTINATION_REGEX.exec(text) : null;
    if (!destination) {
      // After a comma in the unfinished destination, a link whose label runs past its end (it has a
      // space or `)`) is still open. Every other link in there fails where this one did.
      let afterComma: RegExpExecArray | null = null;
      if (destinationStart > failedThrough) {
        failedThrough = destinationStart;
        for (;;) {
          UNFINISHED_DESTINATION_REGEX.lastIndex = failedThrough;
          UNFINISHED_DESTINATION_REGEX.exec(text);
          failedThrough = UNFINISHED_DESTINATION_REGEX.lastIndex;
          if (text[failedThrough] !== ",") break;
          COMMA_FILE_LINK_OPEN_REGEX.lastIndex = failedThrough;
          afterComma = COMMA_FILE_LINK_OPEN_REGEX.exec(text) ?? afterComma;
          failedThrough += 1;
        }
        if (afterComma && afterComma.index + afterComma[0].length <= failedThrough) {
          afterComma = null;
        }
      }
      open.lastIndex = match.index + 1;
      match = afterComma ?? open.exec(text);
      continue;
    }
    open.lastIndex = FILE_LINK_DESTINATION_REGEX.lastIndex;
    const link: FileLinkMatch = {
      index: match.index,
      prefix: match[1] ?? "",
      label: match[2] ?? "",
      encodedPath: (destination[1] ?? "") + (destination[2] ?? ""),
      end: open.lastIndex,
    };
    yield { link, nested: destination[2] ? innermostFileLink(link, destinationStart) : null };
    match = open.exec(text);
  }
}

// `（[note](一）[b.md](src/b.md)）` closes the unfinished `[note](` with the `)` of `[b.md](`.
// The last link opening inside the destination closes there too, and is the one that was meant.
function innermostFileLink(outer: FileLinkMatch, destinationStart: number): FileLinkMatch | null {
  const open = new RegExp(NESTED_FILE_LINK_OPEN_REGEX);
  let innermost: FileLinkMatch | null = null;
  for (let match = open.exec(outer.encodedPath); match; match = open.exec(outer.encodedPath)) {
    if (open.lastIndex === outer.encodedPath.length) break;
    innermost = {
      index: destinationStart + match.index,
      prefix: match[1] ?? "",
      label: match[2] ?? "",
      encodedPath: outer.encodedPath.slice(open.lastIndex),
      end: outer.end,
    };
  }
  return innermost;
}

function fileLinkMention(text: string, match: FileLinkMatch): ComposerInlineToken | null {
  const { prefix, encodedPath, end } = match;
  const label = match.label.replace(
    /\\(.)|&#9(1|3);/g,
    (_match, escaped?: string, code?: string) => escaped ?? (code === "1" ? "[" : "]"),
  );
  if (encodedPath.startsWith("//")) return null;
  let path = encodedPath;
  try {
    path = decodeURIComponent(encodedPath);
  } catch {}
  const hasExternalScheme = URI_SCHEME_REGEX.test(path) && !WINDOWS_DRIVE_PATH_REGEX.test(path);
  path = composerFileLinkPath(encodedPath, path);
  const separatorIndex = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const basename = separatorIndex >= 0 ? path.slice(separatorIndex + 1) : path;
  if (!path || hasExternalScheme || label !== basename) return null;
  const start = match.index + prefix.length;
  return { type: "mention", value: path, source: text.slice(start, end), start, end };
}

function collectMentionTokens(text: string): ComposerInlineToken[] {
  const matches: ComposerInlineToken[] = [];

  for (const { link, nested } of fileLinkMatches(text)) {
    // A path may hold a literal `](`, so the whole link stands when the nested one is no file link.
    const mention = (nested && fileLinkMention(text, nested)) ?? fileLinkMention(text, link);
    if (mention) matches.push(mention);
  }

  if (text.includes("@")) {
    for (const match of text.matchAll(MENTION_TOKEN_REGEX)) {
      const fullMatch = match[0];
      const prefix = match[1] ?? "";
      const quotedPath = match[2];
      const rawPath = match[3] ?? "";
      const path =
        quotedPath !== undefined
          ? quotedPath.replace(/\\(["\\])/g, "$1")
          : stripTrailingMentionPunctuation(rawPath);
      if (
        !path ||
        (quotedPath === undefined &&
          (SCOPED_PACKAGE_REFERENCE_REGEX.test(path) || DECORATOR_CALL_REFERENCE_REGEX.test(path)))
      ) {
        continue;
      }
      const start = (match.index ?? 0) + prefix.length;
      const trimmed = quotedPath === undefined ? rawPath.length - path.length : 0;
      const end = start + fullMatch.length - prefix.length - trimmed;
      matches.push({
        type: "mention",
        value: path,
        source: text.slice(start, end),
        start,
        end,
      });
    }
  }

  return matches;
}

/**
 * Formulas in composer text, ignoring `$` and `\[` inside file links such as `posts.$postId.tsx`
 * and `t3-context://` references. Links are masked with letters, not spaces, so a leading link
 * cannot become an indented code block. Bare `@path` mentions stay unmasked so `@README.md$` can
 * still close a formula.
 */
export function composerMathRanges(
  text: string,
  findMath: FindMathRanges,
  mentions: ReadonlyArray<ComposerInlineToken> = collectMentionTokens(text),
  contextReferences: ReadonlyArray<{
    start: number;
    end: number;
  }> = collectComposerContextReferences(text),
) {
  const links = [
    ...mentions.filter((mention) => mention.type === "mention" && mention.source.startsWith("[")),
    ...contextReferences,
  ];
  let masked = "";
  let maskedThrough = 0;
  for (const { start, end } of links.sort((a, b) => a.start - b.start)) {
    if (end <= maskedThrough) continue;
    masked += text.slice(maskedThrough, start) + "x".repeat(end - Math.max(start, maskedThrough));
    maskedThrough = end;
  }
  masked += text.slice(maskedThrough);
  // CJK writes `$a，$b` without an ASCII space; after a `$` on the same line, read the mark as one
  // so the skill's `$` cannot close a formula (the earlier `$` keeps the line from indenting).
  masked = masked.replace(SKILL_MENTION_PATTERN, (match, prefix: string, _: string, at: number) => {
    if (!/^[^ \r\n]/.test(prefix) || match[prefix.length] !== "$") return match;
    const opener = masked.lastIndexOf("$", at);
    return opener >= 0 && !/[\r\n]/.test(masked.slice(opener, at)) ? ` ${match.slice(1)}` : match;
  });
  // A `$` after emphasis markers opens a skill (`*$review*`), so a formula closing on it is prose.
  const markedSkills = new Set(
    [...text.matchAll(SKILL_MENTION_PATTERN)]
      .filter((match) => /[*~]$/.test(match[1] ?? ""))
      .map((match) => match.index + (match[1] ?? "").length),
  );
  // `$20 ($x$)` and `$review **$x$**` pair the stray `$` with the wrapped formula's opening `$`.
  // No formula ends in `(`, and emphasis closing right after a formula wraps it, so read again
  // with those markers as spaces. That reading stands only if each such `$` then opens a formula
  // and every other formula survives (`$2 + ($是$x$` would lose `$x$`).
  let ranges = findMath(masked);
  const openers = new Set<number>();
  let unwrapped = "";
  let cursor = 0;
  for (const { end } of ranges) {
    const opener = end - 1;
    let from = opener;
    while (from > cursor && FORMULA_OPEN_MARKERS.includes(masked.charAt(from - 1))) from -= 1;
    // Markers open after a space or script punctuation; full-width `（` needs neither.
    if (
      from > 0 &&
      !/\s/.test(masked.charAt(from - 1)) &&
      !SCRIPT_PUNCTUATION.test(masked.charAt(from - 1))
    ) {
      from = masked.indexOf("（", from);
    }
    if (from < 0 || from >= opener) continue;
    WRAPPED_FORMULA_REGEX.lastIndex = opener;
    if (!WRAPPED_FORMULA_REGEX.test(masked)) continue;
    const markers = masked.slice(from, opener);
    const mirrored = [...markers].reverse().join("");
    if (!/[(（]/.test(markers) && !masked.startsWith(mirrored, WRAPPED_FORMULA_REGEX.lastIndex)) {
      continue;
    }
    openers.add(opener);
    unwrapped += masked.slice(cursor, from) + " ".repeat(markers.length);
    cursor = opener;
  }
  if (openers.size > 0) {
    const reread = findMath(unwrapped + masked.slice(cursor));
    const ends = new Map(reread.map(({ start, end }) => [start, end]));
    // Some parsers read `($$x$$)` after a stray `$` as `$x$`; that one may grow into `$$x$$`.
    let wrappedEnd = 0;
    const stands = ranges.every(({ start, end }) => {
      if (!openers.has(end - 1)) {
        if (markedSkills.has(end - 1) || ends.get(start) === end) return true;
        // `($x$+$y$)` also pairs `$x$`'s closing `$` with `$y$`'s opening one. A formula has a
        // letter or digit; the `+` joining two formulas does not.
        const joinsFormulas =
          start === wrappedEnd - 1 && !/[\p{L}\p{N}]/u.test(masked.slice(start + 1, end - 1));
        if (!joinsFormulas) return end <= wrappedEnd;
      }
      wrappedEnd = ends.get(end - 1) ?? 0;
      return wrappedEnd > 0;
    });
    if (stands) ranges = reread;
  }
  ranges = ranges.filter(({ end }) => !markedSkills.has(end - 1));
  return ranges.map(({ start, end }) => ({
    start,
    end,
    source: text.slice(start, end),
  }));
}

export function collectComposerInlineTokens(
  text: string,
  options: CollectComposerInlineTokensOptions = {},
): ReadonlyArray<ComposerInlineToken> {
  const mentions = collectMentionTokens(text);
  const skills: ComposerInlineToken[] = [];

  if (/\p{Sc}/u.test(text)) {
    for (const match of text.matchAll(SKILL_TOKEN_REGEX)) {
      const fullMatch = match[0];
      const prefix = match[1] ?? "";
      const value = match[2] ?? "";
      if (!value) {
        continue;
      }
      const start = (match.index ?? 0) + prefix.length;
      const end = start + fullMatch.length - prefix.length;
      skills.push({
        type: "skill",
        value,
        source: text.slice(start, end),
        start,
        end,
      });
    }
  }

  for (const token of options.preserveTrailingFrom ?? []) {
    const found = token.type === "skill" ? skills : mentions;
    if (
      token.end === text.length &&
      text.slice(token.start, token.end) === token.source &&
      !found.some((match) => match.start === token.start && match.end === token.end)
    ) {
      found.push(token);
    }
  }

  if (mentions.length === 0 && skills.length === 0) return [];
  // A closing quote protects the path from skill matching even before a space confirms the chip.
  const literal = literalRanges(
    text,
    skills.reduce(
      (through, { end }) => Math.max(through, end),
      possibleCodeMentionEnd(text, mentions),
    ),
  );
  const matches = [
    ...excludeCodeMentions(mentions, literal.code),
    ...excludeOverlappingRanges(skills, literal.skills),
  ];

  // TeX can contain literal skill and file tokens, especially inside \text{}.
  // They remain formula source rather than becoming composer context chips.
  // Confirmed trailing file links are masked too, so a kept chip is not read as TeX.
  const math =
    matches.length > 0 && options.findMath
      ? composerMathRanges(text, options.findMath, matches, options.contextReferences)
      : [];
  const sorted = excludeOverlappingRanges(matches, math).sort(
    (left, right) => left.start - right.start || right.end - left.end,
  );
  const resolved: ComposerInlineToken[] = [];
  let cursor = 0;
  for (const token of sorted) {
    if (token.start < cursor) {
      continue;
    }
    resolved.push(token);
    cursor = token.end;
  }
  return resolved;
}

/** Items that overlap none of the `excluded` ranges, in their original order. */
export function excludeOverlappingRanges<
  T extends { readonly start: number; readonly end: number },
>(
  items: ReadonlyArray<T>,
  excluded: ReadonlyArray<{ readonly start: number; readonly end: number }>,
): T[] {
  if (items.length === 0 || excluded.length === 0) return [...items];
  const sorted = [...excluded].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last && range.start < last.end) {
      if (range.end > last.end) last.end = range.end;
    } else {
      merged.push({ start: range.start, end: range.end });
    }
  }
  return items.filter((item) => {
    let low = 0;
    let high = merged.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (merged[mid]!.end > item.start) high = mid;
      else low = mid + 1;
    }
    const range = merged[low];
    return range === undefined || range.start >= item.end;
  });
}

/**
 * Sending trims the space that confirms a trailing chip, so a sent prompt reopened for editing
 * gets it back. `collect` is the composer's own token reader, which waits for that space.
 */
export function restoreTrailingTokenSpace(
  text: string,
  collect: (text: string) => ReadonlyArray<{ readonly end: number }>,
): string {
  const endsInToken = (value: string) =>
    collect(value).some((token) => TRAILING_TOKEN_DELIMITER_REGEX.test(text.slice(token.end)));
  return !endsInToken(text) && endsInToken(`${text} `) ? `${text} ` : text;
}

/** Shows each `@`-file link by its file name, as its composer chip does, for one-line previews. */
export function composerFileLinksToPlainText(text: string): string {
  let result = "";
  let cursor = 0;
  // The composer reads a link as a mention only before whitespace, so one may end the text.
  const links = collectMentionTokens(`${text} `).filter(({ source }) => source.startsWith("["));
  const { code } = literalRanges(text, possibleCodeMentionEnd(text, links));
  for (const token of excludeCodeMentions(links, code)) {
    result += text.slice(cursor, token.start) + fileBasename(token.value);
    cursor = token.end;
  }
  return result + text.slice(cursor);
}
