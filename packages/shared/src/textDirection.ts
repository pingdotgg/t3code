export type TextDirection = "ltr" | "rtl";

// Hebrew through Arabic Extended-A, their presentation forms, and the
// supplementary right-to-left blocks.
export const RTL_LETTER =
  /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;
export const LETTER = /\p{L}/u;
const SENTENCE_END = /(?<=[.!?؟．！？])(?<!\b(?:e[.．]g|i[.．]e)[.．])[\s\u200B]+|\n+/i;
// A slash between right-to-left letters joins words; any other slash is part of a path.
const WORD_SEPARATOR = new RegExp(
  `${/[\s\u200B\u2013\u2014]+/.source}|(?<=${RTL_LETTER.source})/(?=${RTL_LETTER.source})`,
  "u",
);

// A straight mark touching a letter or digit from outside is an inch mark, an apostrophe or a Hebrew
// abbreviation such as צה"ל, not the edge of a quote.
const QUOTE =
  /«[^«»\n]*»|“[^“”\n]*”|„[^„“”\n]*[“”]|(?<![\p{L}\p{N}])"(?=\S)(?:[^"\n]|(?<=\p{L})"(?=\p{L}))*(?<!\s)"(?![\p{L}\p{N}])/gu;
export const QUOTE_MARK = /[«“„"]/;

function majority(
  units: Iterable<TextDirection | undefined>,
  tieDirection?: () => TextDirection | undefined,
): TextDirection | undefined {
  let rtl = 0;
  let ltr = 0;
  let first: TextDirection | undefined;
  for (const direction of units) {
    if (!direction) continue;
    first ??= direction;
    if (direction === "rtl") rtl += 1;
    else ltr += 1;
  }
  if (rtl === ltr) return tieDirection ? tieDirection() : first;
  return rtl > ltr ? "rtl" : "ltr";
}

export function hasRightToLeftLetter(text: string): boolean {
  return RTL_LETTER.test(text);
}

function wordDirection(word: string): TextDirection | undefined {
  const letter = LETTER.exec(word)?.[0];
  if (!letter) return undefined;
  return RTL_LETTER.test(letter) ? "rtl" : "ltr";
}

/**
 * `dir="auto"` misreads Arabic prose that opens with an English term.
 * Each sentence follows its main language by word count, and the text follows most of its
 * sentences, so one long English sentence cannot outvote the Arabic ones around it.
 * Sentence ties use the whole-text word majority, then the first word.
 */
export function textDirection(text: string): TextDirection | undefined {
  if (!RTL_LETTER.test(text)) return LETTER.test(text) ? "ltr" : undefined;
  return majority(
    text
      .split(SENTENCE_END)
      .map((sentence) => majority(sentence.split(WORD_SEPARATOR).map(wordDirection))),
    () => majority(text.split(WORD_SEPARATOR).map(wordDirection)),
  );
}

export interface OpposingQuote {
  readonly start: number;
  readonly end: number;
  readonly direction: TextDirection;
}

/** The insides of the quotes in `text` that read against `direction`, the line's own. */
export function opposingQuotes(text: string, direction: TextDirection): OpposingQuote[] {
  if (!RTL_LETTER.test(text) && direction === "ltr") return [];
  const quotes: OpposingQuote[] = [];
  for (const match of text.matchAll(QUOTE)) {
    const start = match.index + 1;
    const end = match.index + match[0].length - 1;
    const quoteDirection = textDirection(text.slice(start, end));
    if (quoteDirection && quoteDirection !== direction) {
      quotes.push({ start, end, direction: quoteDirection });
    }
  }
  return quotes;
}

export interface UnquotedDirection {
  readonly direction: TextDirection | undefined;
  readonly quotes: ReadonlyArray<OpposingQuote>;
}

const NO_QUOTES: ReadonlyArray<OpposingQuote> = [];

/**
 * `textDirection` by the author's own words: quoted ones only count when there are no others. Only
 * for a caller that isolates every one of `quotes`, or a quote that mixes scripts reads out of order.
 */
export function unquotedDirection(text: string): UnquotedDirection {
  if (!RTL_LETTER.test(text)) {
    return { direction: LETTER.test(text) ? "ltr" : undefined, quotes: NO_QUOTES };
  }
  const unquoted = text.replace(QUOTE, " ");
  if (unquoted === text) return { direction: textDirection(text), quotes: NO_QUOTES };
  const direction = textDirection(LETTER.test(unquoted) ? unquoted : text);
  return { direction, quotes: direction ? opposingQuotes(text, direction) : NO_QUOTES };
}

/** Closes a `textDirectionIsolate` mark. */
export const POP_DIRECTIONAL_ISOLATE = "\u2069";

/**
 * Opens a Unicode bidi isolate for `text`, for native text that cannot use `<bdi>`, so a value
 * placed after a label keeps the order it has on its own. Close it with `POP_DIRECTIONAL_ISOLATE`.
 */
export function textDirectionIsolate(text: string): string {
  const direction = textDirection(text);
  return direction === "rtl" ? "\u2067" : direction === "ltr" ? "\u2066" : "\u2068";
}

export const DIRECTION_MARK = { ltr: "\u200e", rtl: "\u200f" } as const;

/**
 * Native text takes its direction from its first letter. When that disagrees with
 * `textDirection`, a leading mark that the renderer reads first corrects it.
 */
export function withTextDirectionMark(text: string, direction = textDirection(text)): string {
  const first = LETTER.exec(text)?.[0];
  return direction && first && textDirection(first) !== direction
    ? DIRECTION_MARK[direction] + text
    : text;
}

// A run of tildes is a code fence only where it opens a line, after any quote and list markers;
// anywhere else it is prose. Backticks open code wherever they stand.
const TILDE_FENCE =
  /(?<![^\n\r])[ \t]*(?:(?:>|(?:[-*+]|\d{1,9}[.)])[ \t])[ \t]*)*(?<tildes>~{3,})[\s\S]*?(?:[\n\r][ \t>]*\k<tildes>~*[ \t]*(?=[\n\r]|$)|$)/
    .source;
const MARKDOWN_CODE_OR_URL = new RegExp(
  `${TILDE_FENCE}|${/(?<fence>`{3,})[\s\S]*?(?:\k<fence>|$)|(?<span>`{1,2})(?!`)[\s\S]*?(?<!`)\k<span>(?!`)|<https?:\/\/[^\s<>]+>|https?:\/\/\S+/.source}`,
  "gi",
);

function markdownProse(markdown: string): string {
  return markdown.replace(MARKDOWN_CODE_OR_URL, " ");
}

/**
 * Tilde fences are found by line, so pass the text with its line breaks. `flatten` then reads
 * the prose as one line, for a caller whose text is shown with its line breaks collapsed.
 */
export function markdownProseDirection(
  markdown: string,
  options?: { readonly flatten?: boolean },
): TextDirection | undefined {
  const prose = markdownProse(markdown);
  return textDirection(options?.flatten ? prose.replace(/\s+/g, " ") : prose);
}

/** `unquotedDirection` for one Markdown text shown in parts, with the quotes to isolate in each. */
export function markdownPartsDirection(parts: ReadonlyArray<string>): {
  readonly direction: TextDirection | undefined;
  readonly quotes: ReadonlyArray<ReadonlyArray<OpposingQuote>>;
} {
  const prose = markdownProse(parts.join(" "));
  const { direction, quotes } = unquotedDirection(prose);
  if (direction && quotes.length > 0) {
    const found = parts.map((part) => opposingQuotes(part, direction));
    // A quote around a part between these ones cannot be isolated.
    if (found.flat().length >= quotes.length) return { direction, quotes: found };
  }
  return {
    direction: quotes.length > 0 ? textDirection(prose) : direction,
    quotes: parts.map(() => NO_QUOTES),
  };
}

/** One direction for Markdown fields shown together; code left open in one cannot hide the next. */
export function markdownFieldsDirection(fields: Iterable<string>): TextDirection | undefined {
  return textDirection(Array.from(fields, markdownProse).join(" "));
}
