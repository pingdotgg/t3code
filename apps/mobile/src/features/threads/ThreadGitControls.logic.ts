import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

const REGIONAL_INDICATOR = /^\p{RI}$/u;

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
  if (splitsFlag(value, headEnd)) headEnd -= 2;
  if (splitsFlag(value, tailFrom)) {
    const marks = /\p{M}*/uy;
    marks.lastIndex = tailFrom + 2;
    marks.test(value);
    tailFrom = marks.lastIndex;
  }
  return `${value.slice(0, headEnd)}…${value.slice(tailFrom)}`;
}

export function compactMenuBranchLabel(branch: string): string {
  return truncateMiddle(branch, 24);
}
