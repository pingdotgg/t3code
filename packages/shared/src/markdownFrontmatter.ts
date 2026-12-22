const LEADING_FRONTMATTER =
  /^\uFEFF?---[ \t]*(?:\r\n|\r|\n)(?:[\s\S]*?(?:\r\n|\r|\n))??(?:---|\.\.\.)[ \t]*(?=\r\n|\r|\n|$)/;
// As in Pandoc, a `---` before a blank line is a horizontal rule.
const LEADING_RULE = /^\uFEFF?---[ \t]*(?:\r\n|\r(?!\n)|\n)[ \t]*[\r\n]/;

/** For files known to open with metadata, such as skills, where a leading `---` is never a rule. */
export function stripMarkdownFrontmatter(markdown: string): string {
  return markdown.replace(LEADING_FRONTMATTER, "");
}

/**
 * Blanks a leading YAML frontmatter block so rendered previews skip it instead
 * of showing a rule and a setext heading. Masked characters become spaces and
 * line breaks stay, so source offsets (task checkbox edits) stay valid.
 */
export function maskMarkdownFrontmatter(markdown: string): string {
  if (LEADING_RULE.test(markdown)) return markdown;
  return markdown.replace(LEADING_FRONTMATTER, (block) =>
    block.replace(/[^\r\n]+/g, (run) => " ".repeat(run.length)),
  );
}
