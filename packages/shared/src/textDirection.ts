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

// A run of tildes is a code fence only where it opens a line, after any quote and list markers;
// anywhere else it is prose. Backticks open code wherever they stand.
const TILDE_FENCE =
  /(?<![^\n\r])[ \t]*(?:(?:>|(?:[-*+]|\d{1,9}[.)])[ \t])[ \t]*)*(?<tildes>~{3,})[\s\S]*?(?:[\n\r][ \t>]*\k<tildes>|$)/
    .source;
const TILDE_FENCE_OR_URL = new RegExp(
  `${TILDE_FENCE}|${/<https?:\/\/[^\s<>]+>|https?:\/\/\S+/.source}`,
  "gi",
);
const BLANK_LINE = /(?:\r(?!\n)|\n)(?:[ \t]*>)*[ \t]*[\r\n]/g;

interface BacktickRun {
  readonly start: number;
  readonly end: number;
}

// Backtick code is found from an index of backtick runs, not a regex, because a regex rescans
// the rest of the paragraph for every delimiter that never closes.
// A backslash pair is literal. An odd one escapes only the first backtick of a run.
// A span can cross a soft break, but not a blank line, including one inside a quote.
function markdownProse(markdown: string): string {
  const runs: BacktickRun[] = Array.from(markdown.matchAll(/`+/g), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
  const runsByLength = new Map<number, number[]>();
  runs.forEach((run, index) => {
    const length = run.end - run.start;
    const sameLength = runsByLength.get(length);
    if (sameLength) sameLength.push(index);
    else runsByLength.set(length, [index]);
  });
  const nextByLength = new Map<number, number>();
  let blankLine = -1;
  let prose = "";
  let position = 0;

  const blankLineFrom = (index: number) => {
    if (blankLine < index) {
      BLANK_LINE.lastIndex = index;
      blankLine = BLANK_LINE.exec(markdown)?.index ?? markdown.length;
    }
    return blankLine;
  };

  const codeAt = (index: number): readonly [number, number] | undefined => {
    const run = runs[index]!;
    let codeStart = run.start;
    while (codeStart > position && markdown[codeStart - 1] === "\\") codeStart -= 1;
    const escaped = (run.start - codeStart) % 2 === 1;
    const length = run.end - run.start - (escaped ? 1 : 0);
    if (!escaped && length >= 3) {
      let close = index + 1;
      while (close < runs.length && runs[close]!.end - runs[close]!.start < length) close += 1;
      return [codeStart, close < runs.length ? runs[close]!.start + length : markdown.length];
    }
    const sameLength = runsByLength.get(length);
    if (!sameLength) return undefined;
    let next = nextByLength.get(length) ?? 0;
    while (next < sameLength.length && sameLength[next]! <= index) next += 1;
    nextByLength.set(length, next);
    const close = sameLength[next] === undefined ? undefined : runs[sameLength[next]!];
    return close && close.start < blankLineFrom(run.end) ? [codeStart, close.end] : undefined;
  };

  let other: RegExpExecArray | null | undefined;
  let runIndex = 0;
  for (;;) {
    if (other === undefined || (other && other.index < position)) {
      TILDE_FENCE_OR_URL.lastIndex = position;
      other = TILDE_FENCE_OR_URL.exec(markdown);
    }
    const otherStart = other?.index ?? markdown.length;
    let code: readonly [number, number] | undefined;
    for (; !code && runIndex < runs.length && runs[runIndex]!.start < otherStart; runIndex += 1) {
      if (runs[runIndex]!.start >= position) code = codeAt(runIndex);
    }
    const [start, end] = code ?? (other ? [other.index, other.index + other[0].length] : []);
    if (start === undefined || end === undefined) return prose + markdown.slice(position);
    prose += `${markdown.slice(position, start)} `;
    position = end;
  }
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
