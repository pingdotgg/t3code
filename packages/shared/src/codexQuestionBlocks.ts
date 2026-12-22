export const CODEX_QUESTION_NAME = "question_for_user";
export const CODEX_QUESTION_MARKER = `:::${CODEX_QUESTION_NAME}`;

// Each probed line is a block to parse, so a reply of nothing but `:::` lines must not probe them all.
const MAX_PROBED_LINES = 200;

const DELIMITER_LINE =
  /^(\uFEFF? {0,3})(:{3,})(question_for_user(?:\[[^\]\r\n]*\])?(?:\{[^}\r\n]*\})?)?[ \t]*$/gm;

/**
 * Blanks the lines that open and close a `:::question_for_user{…}` block; the default `fill`
 * keeps source offsets. `probeIds` returns the `probe` ids the caller's renderer reads as leaf
 * directives in a rewritten copy, since only the renderer knows which lines are code.
 */
export function blankCodexQuestionDelimiters(
  markdown: string,
  probeIds: (probe: string) => ReadonlyArray<string | null | undefined>,
  fill: " " | "" = " ",
): string {
  // Text that spells out a probe itself would have to know the length of the whole reply.
  const key = markdown.length;
  let candidates = 0;
  const probe = markdown.replace(DELIMITER_LINE, (line, indent: string) =>
    candidates < MAX_PROBED_LINES
      ? `${indent}::${CODEX_QUESTION_NAME}{probe="${key}-${candidates++}"}`
      : line,
  );
  const delimiters = new Set(probeIds(probe));
  let index = 0;
  let openColons = 0;
  return markdown.replace(
    DELIMITER_LINE,
    (line, indent: string, colons: string, name: string | undefined) => {
      if (!delimiters.has(`${key}-${index++}`)) return line;
      const opens = openColons === 0 && name !== undefined;
      const closes = openColons > 0 && name === undefined && colons.length >= openColons;
      if (!opens && !closes) return line;
      openColons = opens ? colons.length : 0;
      return indent + fill.repeat(line.length - indent.length);
    },
  );
}
