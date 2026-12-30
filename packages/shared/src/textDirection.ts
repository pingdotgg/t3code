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

// Bidi keeps `10:30`, `1,234.56` and `30/12/2026` together, but after right-to-left letters it
// reorders the parts of a number around spaces, hyphens and a leading sign.
const GAP = /[ \u00a0\u202f\u2010\u2011-]/.source;
const SEVEN_DIGITS = `(?=(?:(?:${GAP}|[()]){0,3}\\d){7})`;
const PHONE_GROUPS = `(?:${GAP}?\\(\\d{1,4}\\)${GAP}?\\d{1,12}|${GAP}\\d{1,12}){1,6}`;
// `كوفيد-19` holds a hyphen, not a sign.
const NOT_JOINED = /(?<![\p{L}\p{M}\p{N}_)\]/+\u2212-])/u.source;
const NUMBER_START = /(?<!\p{N}[-.,:]?|[/\\_])/u.source;
const NUMBER_END = `(?![-/.,:_]?(?!${RTL_LETTER.source})[\\p{L}\\p{N}])`;
const REORDERED_NUMBER = [
  // +966 50 123 4567, +1 (555) 123-4567
  `${NOT_JOINED}\\+${SEVEN_DIGITS}\\d{1,4}${PHONE_GROUPS}`,
  // -1, +2.5
  `${NOT_JOINED}[+\\u2212-]\\d+(?:[.,]\\d+)*`,
  // 2026-12-30T10:30:00Z
  `${NUMBER_START}\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,9})?)?(?:Z|[+-]\\d{2}:?\\d{2})?`,
  // 2026-12-30, 966-50-123-4567. Two groups are left alone: `10-20` may be a range.
  `${NUMBER_START}${SEVEN_DIGITS}\\d{1,12}(?:[\\u2010\\u2011-]\\d{1,12}){2,7}`,
  // 050 123 4567. Without the leading zero, spaced groups may be separate numbers.
  `${NUMBER_START}${SEVEN_DIGITS}0\\d{1,4}(?:${GAP}\\d{2,8}){1,5}`,
  // (555) 123-4567
  `${NUMBER_START}\\(\\d{2,4}\\) ?\\d{3,4}${GAP}\\d{4}`,
].join("|");
const NUMBER_OR_LETTERS = new RegExp(
  `(?<number>(?:${REORDERED_NUMBER})${NUMBER_END})|(?<rtl>${RTL_LETTER.source}+)|\\p{L}+`,
  "gu",
);

const REORDERED = new RegExp(REORDERED_NUMBER, "u");

/** Whether `text` has right-to-left letters and a number `reorderedNumbers` could find. */
export function mayReorderNumbers(text: string): boolean {
  return RTL_LETTER.test(text) && REORDERED.test(text);
}

/**
 * The phone numbers, signed numbers and dashed dates in `text` that need a left-to-right isolate
 * to read as typed. `afterRtl` is whether the letters before `text` are right-to-left, or its
 * paragraph is when there are none; the result says the same for the text that follows. A number
 * after left-to-right letters already reads as typed, and an isolate would move it away from them.
 */
export function reorderedNumbers(text: string, afterRtl: boolean) {
  const numbers: Array<{ readonly start: number; readonly end: number }> = [];
  if (!afterRtl && !RTL_LETTER.test(text)) return { numbers, afterRtl };
  for (const match of text.matchAll(NUMBER_OR_LETTERS)) {
    if (match.groups?.number === undefined) afterRtl = match.groups?.rtl !== undefined;
    else if (afterRtl) numbers.push({ start: match.index, end: match.index + match[0].length });
  }
  return { numbers, afterRtl };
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

/** One direction for Markdown fields shown together; code left open in one cannot hide the next. */
export function markdownFieldsDirection(fields: Iterable<string>): TextDirection | undefined {
  return textDirection(Array.from(fields, markdownProse).join(" "));
}
