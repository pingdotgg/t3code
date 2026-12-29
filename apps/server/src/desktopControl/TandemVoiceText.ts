/**
 * Reply text as Kokoro should read it, one piece per line. Ported from Nova Control's
 * `voice.py` (`speakable`, `sentences`): the synthesis engine speaks line by line, so short
 * pieces make the first sound come sooner.
 */

// Longer pieces are cut at a clause break, so the wait for the first sound stays short.
const LONG = 160;
const MIN_CUT = 40;
const CLAUSE_BREAKS = [", ", "; ", ": "];

function speakable(text: string): string {
  return (
    text
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/https?:\/\/(?:www\.)?([^/\s]+)\S*/g, "$1")
      .replace(/^\s*(?:#+|[-*•]|\d+\.)\s+/gm, "")
      // Marks around words only: not the one inside snake_case, nor a lone times sign.
      .replace(/(?<!\w)[*_`]{1,3}(?=\S)|(?<=\S)[*_`]{1,3}(?!\w)/g, "")
      .trim()
  );
}

function cutLong(piece: string): string[] {
  const out: string[] = [];
  let rest = piece;
  while (rest.length > LONG) {
    const window = rest.slice(0, LONG);
    const cut = Math.max(...CLAUSE_BREAKS.map((mark) => window.lastIndexOf(mark)));
    if (cut < MIN_CUT) break;
    out.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1);
  }
  if (rest.trim()) out.push(rest.trim());
  return out;
}

export function tandemSpeechText(text: string): string {
  return speakable(text)
    .split(/(?<=[.!?…])\s+|\n+/)
    .flatMap(cutLong)
    .join("\n");
}
