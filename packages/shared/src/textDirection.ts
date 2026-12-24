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

export const DIRECTION_MARK = { ltr: "\u200e", rtl: "\u200f" } as const;

/**
 * Native text takes its direction from its first letter. When that disagrees with
 * `textDirection`, a leading mark that the renderer reads first corrects it.
 */
export function withTextDirectionMark(text: string): string {
  const direction = textDirection(text);
  const first = LETTER.exec(text)?.[0];
  return direction && first && textDirection(first) !== direction
    ? DIRECTION_MARK[direction] + text
    : text;
}

/** For a piece of a right-to-left path; `leftToRightPath` takes a whole one. */
export function markPathSeparators(text: string): string {
  return text.replace(/[\\/]/g, `$&${DIRECTION_MARK.ltr}`);
}

/**
 * Keeps a path or file name in folder-first order with its extension last. A left-to-right base
 * alone is not enough: a slash between two right-to-left names joins them into one run, which puts
 * the file before its folder. For display only: the marks are not part of the path.
 */
export function leftToRightPath(path: string): string {
  return hasRightToLeftLetter(path) ? DIRECTION_MARK.ltr + markPathSeparators(path) : path;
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
