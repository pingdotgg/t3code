/**
 * About how many lines a draft takes, up to `max`. Native editors report their size a few frames
 * after they mount, so a saved draft opens at this height instead of growing into view.
 */
export function estimateDraftLines(text: string, charactersPerLine: number, max: number): number {
  let lines = 0;
  for (const line of text.slice(0, max * charactersPerLine).split("\n", max)) {
    lines += Math.max(1, Math.ceil(line.length / charactersPerLine));
  }
  return Math.min(max, lines);
}
