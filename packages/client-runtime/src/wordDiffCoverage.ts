const MAX_LINE_LENGTH = 1_000;
const SIMILAR_PREFIX_LENGTH = 12;
const ASCII_ONLY = /^[\x00-\x7f]*$/;
const NON_WHITESPACE_TOKEN = /\w+|\S/g;

function sharePrefix(left: string, right: string): boolean {
  if (left.length < SIMILAR_PREFIX_LENGTH || right.length < SIMILAR_PREFIX_LENGTH) return false;
  for (let index = 0; index < SIMILAR_PREFIX_LENGTH; index += 1) {
    if (left.charCodeAt(index) !== right.charCodeAt(index)) return false;
  }
  return true;
}

// True only when jsdiff `diffWordsWithSpace` must highlight over `maxCoverage` of both ASCII lines.
// Its ASCII non-whitespace tokens are `\w+` runs or single characters; matching them ignoring order
// overestimates unchanged text, and span joins only grow highlights, so a skip never hides one.
export function wordDiffCannotStayWithinCoverage(
  deletionLine: string,
  additionLine: string,
  maxCoverage: number,
): boolean {
  if (
    deletionLine.length > MAX_LINE_LENGTH ||
    additionLine.length > MAX_LINE_LENGTH ||
    sharePrefix(deletionLine, additionLine) ||
    !ASCII_ONLY.test(deletionLine) ||
    !ASCII_ONLY.test(additionLine)
  ) {
    return false;
  }

  const deletionTokens = new Map<string, number>();
  let deletionLength = 0;
  for (const [token] of deletionLine.matchAll(NON_WHITESPACE_TOKEN)) {
    deletionTokens.set(token, (deletionTokens.get(token) ?? 0) + 1);
    deletionLength += token.length;
  }
  let additionLength = 0;
  let matchedLength = 0;
  for (const [token] of additionLine.matchAll(NON_WHITESPACE_TOKEN)) {
    additionLength += token.length;
    const remaining = deletionTokens.get(token);
    if (remaining) {
      deletionTokens.set(token, remaining - 1);
      matchedLength += token.length;
    }
  }

  return (
    deletionLength > 0 &&
    additionLength > 0 &&
    (deletionLength - matchedLength) / deletionLength > maxCoverage &&
    (additionLength - matchedLength) / additionLength > maxCoverage
  );
}
