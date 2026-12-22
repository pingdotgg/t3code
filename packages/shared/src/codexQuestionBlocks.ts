const QUESTION_OPENER = ":::question_for_user";
const OPENER_LINE = /^ {0,3}(:{3,})question_for_user(?:\[[^\]]*\])?(?:\{[^}]*\})?[ \t]*$/;
const CLOSER_LINE = /^ {0,3}(:{3,})[ \t]*$/;
// A fence can also open after list or quote markers, or indented inside an item.
const FENCE_LINE = /^(?:[ \t>*+-]|\d{1,9}[.)])*(`{3,}|~{3,})[ \t]*(.*)$/;

/**
 * Blanks the lines that open and close Codex's `:::question_for_user{…}` blocks, leaving the
 * question's own Markdown. Each delimiter becomes as many `fill` characters, so the default keeps
 * every source offset valid.
 */
export function blankCodexQuestionDelimiters(markdown: string, fill: " " | "" = " "): string {
  if (!markdown.includes(QUESTION_OPENER)) return markdown;

  let fence: string | null = null;
  let colons = 0;
  return markdown.replace(/[^\r\n]+/g, (written, offset: number) => {
    const line = offset === 0 ? written.replace(/^\uFEFF/, "") : written;
    const [, marker, info] = FENCE_LINE.exec(line) ?? [];
    if (fence !== null) {
      if (marker?.startsWith(fence) && info === "") fence = null;
      return written;
    }
    // A backtick after the run makes it a code span, not a fence.
    if (marker !== undefined && !(marker.startsWith("`") && info?.includes("`"))) {
      fence = marker;
      return written;
    }
    const delimiter = (colons === 0 ? OPENER_LINE : CLOSER_LINE).exec(line)?.[1];
    if (delimiter === undefined || delimiter.length < colons) return written;
    colons = colons === 0 ? delimiter.length : 0;
    return written.slice(0, written.length - line.length) + fill.repeat(line.length);
  });
}
