import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

const REGIONAL_INDICATOR = /^\p{RI}$/u;
const EMOJI_SEQUENCE =
  /\p{Extended_Pictographic}[\p{Grapheme_Extend}\p{Emoji_Modifier}]*(?:\u200d\p{Extended_Pictographic}[\p{Grapheme_Extend}\p{Emoji_Modifier}]*)*/u;
const CONJUNCT_CONSONANT =
  /[\u0915-\u0939\u0958-\u095F\u0978-\u097F\u0995-\u09A8\u09AA-\u09B0\u09B2\u09B6-\u09B9\u09DC\u09DD\u09DF\u09F0\u09F1\u0A95-\u0AA8\u0AAA-\u0AB0\u0AB2\u0AB3\u0AB5-\u0AB9\u0AF9\u0B15-\u0B28\u0B2A-\u0B30\u0B32\u0B33\u0B35-\u0B39\u0B5C\u0B5D\u0B5F\u0B71\u0C15-\u0C28\u0C2A-\u0C39\u0C58-\u0C5A\u0D15-\u0D3A\u0D54-\u0D56\u0D7A-\u0D7F]/u
    .source;
const CONJUNCT_LINKER = /[\u094D\u09CD\u0ACD\u0B4D\u0C4D\u0D4D]/u.source;
const CONJUNCT_EXTEND = /(?!\u200c)[\p{Grapheme_Extend}\p{Emoji_Modifier}\u200d]/u.source;
const CONJUNCT_SEQUENCE = String.raw`\u0d4e*${CONJUNCT_CONSONANT}(?:(?:(?!${CONJUNCT_LINKER})${CONJUNCT_EXTEND})*${CONJUNCT_LINKER}(?:${CONJUNCT_EXTEND})*${CONJUNCT_CONSONANT})+[\p{M}\p{Grapheme_Extend}\p{Emoji_Modifier}\u200d]*`;
const COMPOSITE_SEQUENCE = new RegExp(`${EMOJI_SEQUENCE.source}|${CONJUNCT_SEQUENCE}`, "gu");

// Regional indicators pair into flags from the start of their run, so an odd
// count before the offset means it falls inside a flag.
function splitsFlag(value: string, offset: number): boolean {
  let before = 0;
  while (REGIONAL_INDICATOR.test(value.slice(offset - 2 * before - 2, offset - 2 * before))) {
    before += 1;
  }
  return before % 2 === 1 && REGIONAL_INDICATOR.test(value.slice(offset, offset + 2));
}

function truncateMiddle(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }

  const headLength = Math.ceil((maxLength - 1) / 2);
  const tailStart = value.length - Math.floor((maxLength - 1) / 2);
  let headEnd = splitsSurrogatePair(value, headLength) ? headLength - 1 : headLength;
  let tailFrom = splitsSurrogatePair(value, tailStart) ? tailStart + 1 : tailStart;
  for (const match of value.matchAll(COMPOSITE_SEQUENCE)) {
    const start = match.index;
    if (start >= tailStart) break;
    const end = start + match[0].length;
    if (start < headLength && headLength < end) headEnd = start;
    if (tailStart < end) tailFrom = end;
  }
  // Drop a letter whose marks cross the head cut, so the head never grows.
  if (/^\p{M}/u.test(value.slice(headEnd))) {
    headEnd = value.slice(0, headEnd).search(/\P{M}?\p{M}*$/u);
  }
  if (splitsFlag(value, headEnd)) headEnd -= 2;
  if (splitsFlag(value, tailFrom)) tailFrom += 2;
  const marks = /\p{M}*/uy;
  marks.lastIndex = tailFrom;
  marks.test(value);
  tailFrom = marks.lastIndex;
  return `${value.slice(0, headEnd)}…${value.slice(tailFrom)}`;
}

export function compactMenuBranchLabel(branch: string): string {
  return truncateMiddle(branch, 24);
}
