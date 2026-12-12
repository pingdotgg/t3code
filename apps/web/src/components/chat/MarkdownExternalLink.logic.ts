const BREAKABLE_WORD_MIN_LENGTH = 17;
export const MAX_SLASH_BREAK_OPPORTUNITIES = 64;

export interface BreakableLinkLayout {
  readonly longWords: ReadonlyArray<{ readonly start: number; readonly end: number }>;
  readonly slashBreaks: ReadonlyArray<number>;
}

// Keep short labels such as PR numbers intact in narrow table columns.
export function computeBreakableLinkLayout(text: string): BreakableLinkLayout {
  const longWords: Array<{ start: number; end: number }> = [];
  const slashBreaks: number[] = [];
  for (const { 0: word, index: wordStart } of text.matchAll(/\S+/g)) {
    if (word.length < BREAKABLE_WORD_MIN_LENGTH) continue;
    longWords.push({ start: wordStart, end: wordStart + word.length });
    if (!word.includes("/") || slashBreaks.length >= MAX_SLASH_BREAK_OPPORTUNITIES) continue;
    for (const match of word.matchAll(/\/+/g)) {
      if (slashBreaks.length >= MAX_SLASH_BREAK_OPPORTUNITIES) break;
      const end = match.index + match[0].length;
      if (end === word.length) continue;
      // Keep leading and protocol slashes attached to the segment that follows.
      if (match.index === 0 || word[match.index - 1] === ":") continue;
      slashBreaks.push(wordStart + end);
    }
  }
  return { longWords, slashBreaks };
}
