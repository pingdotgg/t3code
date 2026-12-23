export interface MathRange {
  readonly start: number;
  readonly end: number;
}

// Symbols, as `$` is, so a mark beside a formula leaves the emphasis around it as it was.
const OPEN = "\u2402";
const CLOSE = "\u2403";
const MARKED = new RegExp(`${OPEN}(\\d+)${OPEN}([^${CLOSE}]*)${CLOSE}`, "g");

// Marks go inside a fence: on its own lines they would stop it being one.
const FENCE_OPENING = /^(?:`{3,}|~{3,})[^\n]*\n[ \t>]*/;
const FENCE_CLOSING = /\r?\n[ \t>]*(?:`{3,}|~{3,})\s*$/;

/** `markdown` with each formula's place marked by its index, for `readMarkedMath`. */
export function markMath(markdown: string, formulas: readonly MathRange[]): string {
  let marked = "";
  let from = 0;
  for (const [index, { start, end }] of formulas.entries()) {
    const formula = markdown.slice(start, end);
    const opening = FENCE_OPENING.exec(formula)?.[0].length ?? 0;
    const closing = opening > 0 ? (FENCE_CLOSING.exec(formula)?.[0].length ?? 0) : 0;
    const textStart = start + opening;
    const textEnd = Math.max(textStart, end - closing);
    marked += `${markdown.slice(from, textStart)}${OPEN}${index}${OPEN}`;
    marked += `${markdown.slice(textStart, textEnd)}${CLOSE}`;
    from = textEnd;
  }
  return marked + markdown.slice(from);
}

/** The text of each marked formula, by index, in what thread find reads from marked Markdown. */
export function readMarkedMath(segments: readonly string[]): ReadonlyMap<number, string> {
  return new Map(
    [...segments.join("").matchAll(MARKED)].map((match) => [Number(match[1]), match[2]!]),
  );
}
