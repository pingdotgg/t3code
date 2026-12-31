const OPENER = ":::question_for_user";
const CLOSER = "\n:::";
// What may follow the name on the opening line: `{recommend=1}`.
const OPENER_REST = /^(?:\{[^{}\n]*\})?[ \t\r]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/gm;
const isSpace = (code: number) => code === 32 || (code >= 9 && code <= 13);

function endsInsideCodeFence(markdown: string): boolean {
  let open: string | null = null;
  for (const [, marker = "", info = ""] of markdown.matchAll(FENCE)) {
    if (open === null) {
      if (marker[0] === "~" || !info.includes("`")) open = marker;
    } else if (marker[0] === open[0] && marker.length >= open.length && info.trim() === "") {
      open = null;
    }
  }
  return open !== null;
}

/**
 * Codex ends a reply with `:::question_for_user{…}`, the question, and a closing `:::`. Returns
 * the reply with those two lines as spaces, so every offset into it stays valid. Only a reply
 * whose last line is `:::` is searched for the opening line.
 */
export function blankCodexQuestionFences(markdown: string): string {
  let end = markdown.length;
  while (end > 0 && isSpace(markdown.charCodeAt(end - 1))) end--;
  const closer = end - CLOSER.length;
  if (closer < 0 || !markdown.startsWith(CLOSER, closer)) return markdown;
  const opener = markdown.lastIndexOf(OPENER, closer);
  if (opener < 0 || (opener > 0 && markdown[opener - 1] !== "\n")) return markdown;
  const openerEnd = markdown.indexOf("\n", opener);
  if (
    // Another container's line in between means the last `:::` does not close this block.
    markdown.indexOf(CLOSER, openerEnd) !== closer ||
    !OPENER_REST.test(markdown.slice(opener + OPENER.length, openerEnd)) ||
    endsInsideCodeFence(markdown.slice(0, opener))
  ) {
    return markdown;
  }
  return (
    markdown.slice(0, opener) +
    " ".repeat(openerEnd - opener) +
    markdown.slice(openerEnd, closer + 1) +
    "   " +
    markdown.slice(end)
  );
}
