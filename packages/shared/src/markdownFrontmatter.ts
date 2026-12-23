const LEADING_FRONTMATTER =
  /^\uFEFF?---[ \t]*(?:\r\n|\r|\n)(?:[\s\S]*?(?:\r\n|\r|\n))??(?:---|\.\.\.)[ \t]*(?=\r\n|\r|\n|$)/;

// "---" and a blank line open frontmatter only when the first line after blanks and "#" lines
// (YAML comments, or headings) is a mapping key. Otherwise the "---" is a horizontal rule.
const LEADING_RULE =
  /^\uFEFF?---[ \t]*(?:\r\n|\r|\n)[ \t]*(?:\r\n|\r|\n)(?!(?:[ \t]*(?:#[^\r\n]*)?(?:\r\n|\n|\r(?!\n)))*[ \t]*[\p{L}\p{N}_"'$@][^\r\n]*?:(?:[ \t\r\n]|$))/u;

/** Whether the text opens with a horizontal rule and a section, not with YAML frontmatter. */
export function startsWithMarkdownRule(markdown: string): boolean {
  return LEADING_RULE.test(markdown);
}

/**
 * Blanks a leading YAML frontmatter block so rendered previews skip it instead
 * of showing a rule and a setext heading. Masked characters become spaces and
 * line breaks stay, so source offsets (task checkbox edits) stay valid.
 */
export function maskMarkdownFrontmatter(markdown: string): string {
  if (startsWithMarkdownRule(markdown)) return markdown;
  return markdown.replace(LEADING_FRONTMATTER, (block) =>
    block.replace(/[^\r\n]+/g, (run) => " ".repeat(run.length)),
  );
}
