const LEADING_FRONTMATTER =
  /^\uFEFF?---[ \t]*(?:\r\n|\r|\n)(?:[\s\S]*?(?:\r\n|\r|\n))??(?:---|\.\.\.)[ \t]*(?=\r\n|\r|\n|$)/;

// "---" and a blank line are a horizontal rule unless YAML follows: after blank lines and "#"
// comments, a key of one or two words, a flow mapping or the closing fence. A "#" line with a
// blank line under it is a heading. CRLF is one line break, never a CR line and an LF line.
const LEADING_RULE =
  /^\uFEFF?---[ \t]*(?:\r\n|\n|\r(?!\n))[ \t]*(?:\r\n|\n|\r(?!\n))(?!(?:[ \t]*(?:#[^\r\n]*(?:\r\n|\n|\r(?!\n))(?![ \t]*(?:[\r\n]|$))|(?:\r\n|\n|\r(?!\n))))*[ \t]*(?:\{|(?:---|\.\.\.)[ \t]*(?:[\r\n]|$)|(?:"[^"\r\n]*"|'[^'\r\n]*'|[\p{L}\p{N}_$@]\S*(?: \S+)?)[ \t]*:(?:[ \t\r\n]|$)))/u;

/** Whether the text opens with a horizontal rule and a section, not with YAML frontmatter. */
export function startsWithMarkdownRule(markdown: string): boolean {
  return LEADING_RULE.test(markdown);
}

const blankRuns = (block: string) => block.replace(/[^\r\n]+/g, (run) => " ".repeat(run.length));

/**
 * Blanks a leading YAML frontmatter block so rendered previews skip it instead
 * of showing a rule and a setext heading. Masked characters become spaces and
 * line breaks stay, so source offsets (task checkbox edits) stay valid.
 */
export function maskMarkdownFrontmatter(markdown: string): string {
  return markdown.replace(LEADING_FRONTMATTER, (block) =>
    startsWithMarkdownRule(block) ? block : blankRuns(block),
  );
}

/** Blanks a leading "---" block whatever it holds, for files that always open with metadata. */
export function maskMarkdownMetadata(markdown: string): string {
  return markdown.replace(LEADING_FRONTMATTER, blankRuns);
}
