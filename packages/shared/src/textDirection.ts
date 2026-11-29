import type { Nodes } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

export type TextDirection = "ltr" | "rtl";

// Hebrew through Arabic Extended-A, their presentation forms, and the
// supplementary right-to-left blocks.
export const RTL_LETTER =
  /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;
export const LETTER = /\p{L}/u;
const SENTENCE_END = /(?<=[.!?؟])(?<!\b(?:e\.g|i\.e)\.)[\s\u200B]+|\n+/i;
const URL_WORD_BREAK = /[\u200B\u2014]/;
const WORD_SEPARATOR_CHARACTERS = String.raw`\s${URL_WORD_BREAK.source.slice(1, -1)}`;
const WORD_SEPARATOR = new RegExp(`[${WORD_SEPARATOR_CHARACTERS}]+`);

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
const HTTP_URL = /^https?:\/\//i;
// A separator inside a URL starts prose only if the next word's first letter is RTL.
const URL_PROSE_BREAK = new RegExp(
  String.raw`${URL_WORD_BREAK.source}[^\p{L}${WORD_SEPARATOR_CHARACTERS}]*(?=${RTL_LETTER.source})\p{L}`,
  "u",
);
const VISIBLE_URL = String.raw`https?://(?:(?!${URL_PROSE_BREAK.source})[^\s<>])+`;
const MARKDOWN_CODE_OR_URL = new RegExp(
  `${MARKDOWN_CODE.source}|<${VISIBLE_URL}>|${VISIBLE_URL}`,
  "giu",
);
const markdownParser = unified().use(remarkParse).use(remarkGfm).freeze();

function withoutExplicitHttpDestinations(markdown: string): string {
  if (!markdown.includes("[") || !URL_PROSE_BREAK.test(markdown)) return markdown;
  let prose = "";
  let copied = 0;

  function visit(node: Nodes) {
    if ("children" in node) {
      for (const child of node.children) visit(child);
    }
    if (node.type !== "link" && node.type !== "image" && node.type !== "definition") return;
    if (!HTTP_URL.test(node.url) || !URL_PROSE_BREAK.test(node.url)) return;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    if (node.type === "link" && markdown[start] !== "[") return;

    // The parser accounts for container prefixes and supplies the source end of the label.
    const hiddenStart =
      node.type === "link" ? (node.children.at(-1)?.position?.end.offset ?? start + 1) : start;
    const replacement = node.type === "image" ? (node.alt ?? "") : "";
    prose +=
      markdown.slice(copied, hiddenStart) +
      replacement +
      markdown.slice(hiddenStart, end).replace(/[^\r\n]+/g, " ");
    copied = end;
  }

  visit(markdownParser.parse(markdown));
  return prose + markdown.slice(copied);
}

export function markdownProseDirection(markdown: string): TextDirection | undefined {
  return textDirection(
    withoutExplicitHttpDestinations(markdown).replace(MARKDOWN_CODE_OR_URL, " "),
  );
}
