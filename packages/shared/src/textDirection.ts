export type TextDirection = "ltr" | "rtl";

// Hebrew through Arabic Extended-A, their presentation forms, and the
// supplementary right-to-left blocks.
export const RTL_LETTER =
  /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;
export const LETTER = /\p{L}/u;
const SENTENCE_END = /(?<=[.!?؟])(?<!\b(?:e\.g|i\.e)\.)[\s\u200B]+|\n+/i;
const URL_WORD_BREAK = /\u200B\u2014/.source;
const WORD_SEPARATOR = new RegExp(`[\\s${URL_WORD_BREAK}]+`);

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

const MARKDOWN_CODE = /(`{3,}|~{3,})[\s\S]*?(?:\1|$)|(`{1,2})(?!`)[\s\S]*?(?<!`)\2(?!`)/;
// A separator inside a URL starts prose only if the next word's first letter is RTL.
const URL_PROSE_BREAK = String.raw`[${URL_WORD_BREAK}][^\p{L}\s${URL_WORD_BREAK}]*(?=${RTL_LETTER.source})\p{L}`;
const VISIBLE_URL = String.raw`https?://(?:(?!${URL_PROSE_BREAK})[^\s<>])+`;
// Link and image destinations and reference definitions are hidden, so they never vote.
const HTTP_DESTINATION = String.raw`(?:<https?://[^<>\n]*>|https?://\S+)`;
const HIDDEN_DESTINATION = String.raw`\]\(\s*${HTTP_DESTINATION}`;
const REFERENCE_DEFINITION = String.raw`(?<![^\n])[ \t>]*\[(?!\^)[^\]\n]+\]:[ \t]*(?:\n[ \t]*)?${HTTP_DESTINATION}`;
const MARKDOWN_CODE_OR_URL = new RegExp(
  `${MARKDOWN_CODE.source}|${HIDDEN_DESTINATION}|${REFERENCE_DEFINITION}|<https?://[^\\s<>]+>|${VISIBLE_URL}`,
  "giu",
);

export function markdownProseDirection(markdown: string): TextDirection | undefined {
  return textDirection(markdown.replace(MARKDOWN_CODE_OR_URL, " "));
}
