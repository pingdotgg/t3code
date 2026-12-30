/** Rough letter widths in ems for the site's semibold sans, checked in this order. */
const LETTER_WIDTHS: ReadonlyArray<[RegExp, number]> = [
  [/[\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]/, 1],
  [/[\sijlfrtIıİ.,'’:!-]/, 0.3],
  [/[mwMWжмфшщыюЖМФШЩЫЮ]/, 0.82],
  [/\p{Lu}/u, 0.66],
];

const estimateEms = (line: string) =>
  Array.from(line).reduce(
    (sum, letter) => sum + (LETTER_WIDTHS.find(([letters]) => letters.test(letter))?.[1] ?? 0.55),
    0,
  );

const widest = (lines: ReadonlyArray<string>, indent: number) =>
  Math.max(...lines.map((line, index) => estimateEms(line) + (index > 0 ? indent : 0)));

/**
 * How much to shrink a translated headline so it is no wider than the English one, which has the
 * logos and windows placed around it. `indent` is the indent of the second line in ems.
 */
export const fitLines = (
  lines: ReadonlyArray<string>,
  english: ReadonlyArray<string>,
  indent = 0,
) => {
  const ratio = widest(english, indent) / widest(lines, indent);
  // The estimate can be a few percent off, so a headline that has to shrink gets some slack.
  return ratio < 1 ? ratio * 0.95 : 1;
};
