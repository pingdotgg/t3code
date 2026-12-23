const LEADING_FRONTMATTER =
  /^\uFEFF?---[ \t]*(?:\r\n|\r|\n)(?:[\s\S]*?(?:\r\n|\r|\n))??(?:---|\.\.\.)[ \t]*(?=\r\n|\r|\n|$)/;

// CRLF is one line break here, never a CR line and an LF line.
const RULE_AND_BLANK_LINE = /^\uFEFF?---[ \t]*(?:\r\n|\n|\r(?!\n))[ \t]*(?:\r\n|\n|\r(?!\n))/;
const LINE = /([^\r\n]*)(?:\r\n|\n|\r|$)/y;
const FENCE_CLOSE = /^(?:---|\.\.\.)[ \t]*$/;
const COMMENT = /^[ \t]*#/;
const NESTED = /^(?:[ \t]|-(?:[ \t]|$)|[}\]])/;
const ENTRY = /^(?:"[^"]*"|'[^']*'|[\p{L}\p{N}_$@].*?)[ \t]*:(?:[ \t]|$)/u;
const SHORT_KEY = /^(?:["']|\S+(?: \S+)?[ \t]*:(?:[ \t]|$))/;

/**
 * Whether "---" and a blank line open a section, not YAML frontmatter. Up to the closing fence,
 * a line that is no mapping entry is prose and two entries without prose are a mapping. One entry
 * is a mapping unless its key passes two words or a "#" line above a blank line (a heading) leads.
 */
export function startsWithMarkdownRule(markdown: string): boolean {
  const open = RULE_AND_BLANK_LINE.exec(markdown);
  if (!open) return false;
  let entries = 0;
  let shortKey = false;
  let heading = false;
  let afterComment = false;
  LINE.lastIndex = open[0].length;
  while (LINE.lastIndex < markdown.length) {
    const line = LINE.exec(markdown)?.[1] ?? "";
    if (FENCE_CLOSE.test(line)) break;
    const comment = COMMENT.test(line);
    if (comment || line.trim() === "") {
      heading ||= entries === 0 && afterComment && !comment;
      afterComment = comment;
    } else if (entries === 0 && line.startsWith("{")) {
      return false;
    } else if (NESTED.test(line)) {
      if (entries === 0) return true;
    } else if (ENTRY.test(line)) {
      shortKey = ++entries === 1 && SHORT_KEY.test(line);
    } else {
      return true;
    }
  }
  if (entries > 1) return false;
  return entries === 0 ? heading : heading || !shortKey;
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
