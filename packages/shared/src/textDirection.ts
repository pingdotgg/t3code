export type TextDirection = "ltr" | "rtl";

// Hebrew through Arabic Extended-A, their presentation forms, and the
// supplementary right-to-left blocks.
export const RTL_LETTER =
  /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;
export const LETTER = /\p{L}/u;
const SENTENCE_END = /(?<=[.!?؟．！？])(?<!\b(?:e[.．]g|i[.．]e)[.．])[\s\u200B]+|[\n\r]+/i;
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

// A run of tildes is a code fence only where it opens a line, after any quote and list markers;
// anywhere else it is prose. Backticks open code wherever they stand.
// The groups have no names: `replace` would build an object of them for every match.
const MARKDOWN_CODE_OR_URL =
  /(?<![^\n\r])[ \t]*(?:(?:>|(?:[-*+]|\d{1,9}[.)])[ \t])[ \t]*)*(~{3,})[\s\S]*?(?:[\n\r][ \t>]*\1~*[ \t]*(?=[\n\r]|$)|$)|(`{3,})[\s\S]*?(?:\2|$)|(`{1,2})(?!`)[\s\S]*?(?<!`)\3(?!`)|<https?:\/\/[^\s<>]+>|https?:\/\/\S+/gi;
const FENCE_INFO_LINE = /[^`\n\r]*[\n\r]/y;
const FENCE_CLOSING_LINE = /[\n\r] {0,3}(`{3,})(?=[ \t]*(?:[\n\r]|$))/g;
const FENCE_CLOSING_LINE_END = /(?<=[\n\r] {0,3}`+)[ \t]*(?=[\n\r]|$)/y;

// A backtick fence at the very start of a line is in no quote or list, so only a line of its own
// closes it. Backticks later on its opening line make it inline code instead.
function opensBlock(markdown: string, start: number, fence: string): boolean {
  if (start > 0 && markdown[start - 1] !== "\n" && markdown[start - 1] !== "\r") return false;
  FENCE_INFO_LINE.lastIndex = start + fence.length;
  return FENCE_INFO_LINE.test(markdown);
}

function closesInsideBlock(markdown: string, start: number, end: number, fence: string): boolean {
  if (!opensBlock(markdown, start, fence) || !markdown.startsWith(fence, end - fence.length)) {
    return false;
  }
  FENCE_CLOSING_LINE_END.lastIndex = end;
  return !FENCE_CLOSING_LINE_END.test(markdown);
}

function markdownProseByLine(markdown: string): string {
  let prose = "";
  let read = 0;
  MARKDOWN_CODE_OR_URL.lastIndex = 0;
  for (let code; (code = MARKDOWN_CODE_OR_URL.exec(markdown));) {
    prose += `${markdown.slice(read, code.index)} `;
    read = MARKDOWN_CODE_OR_URL.lastIndex;
    const fence = code[2];
    if (fence === undefined || !opensBlock(markdown, code.index, fence)) continue;
    read = markdown.length;
    FENCE_CLOSING_LINE.lastIndex = code.index + fence.length;
    for (let line; (line = FENCE_CLOSING_LINE.exec(markdown));) {
      if (line[1]!.length < fence.length) continue;
      read = FENCE_CLOSING_LINE.lastIndex;
      break;
    }
    MARKDOWN_CODE_OR_URL.lastIndex = read;
  }
  return prose + markdown.slice(read);
}

// Fields run this on each edit, so blocks are matched by line only for text where the one pass
// ended a block on backticks inside its code.
function markdownProse(markdown: string): string {
  let cutBlock = false;
  const prose = markdown.replace(
    MARKDOWN_CODE_OR_URL,
    (code, _tildes, fence: string | undefined, _span, start: number) => {
      cutBlock ||=
        fence !== undefined && closesInsideBlock(markdown, start, start + code.length, fence);
      return " ";
    },
  );
  return cutBlock ? markdownProseByLine(markdown) : prose;
}

/**
 * Code fences are found by line, so pass the text with its line breaks. `flatten` then reads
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
