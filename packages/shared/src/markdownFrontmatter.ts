const LEADING_FRONTMATTER =
  /^\uFEFF?---[ \t]*(?:\r\n|\r|\n)(?:[\s\S]*?(?:\r\n|\r|\n))??(?:---|\.\.\.)[ \t]*(?=\r\n|\r|\n|$)/;
const YAML_KEY = /^(?:"[^"]*"|'[^']*'|[\p{L}\p{N}_.-]+)[ \t]*:(?:[ \t]|$)/u;
const YAML_CONTINUATION = /^(?:$|[ \t]|-[ \t]|[\]}])/;

// As in Pandoc, a `---` before a blank line is a horizontal rule, unless a YAML mapping follows.
function opensWithRule(block: string): boolean {
  const lines = block.split(/\r\n|\r|\n/).slice(1, -1);
  if (lines[0] === undefined || /[^ \t]/.test(lines[0])) return false;
  const first = lines.find((line) => /[^ \t]/.test(line));
  return (
    first === undefined ||
    !YAML_KEY.test(first) ||
    !lines.every((line) => YAML_KEY.test(line) || YAML_CONTINUATION.test(line))
  );
}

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
  return markdown.replace(LEADING_FRONTMATTER, (block) =>
    opensWithRule(block) ? block : block.replace(/[^\r\n]+/g, (run) => " ".repeat(run.length)),
  );
}
