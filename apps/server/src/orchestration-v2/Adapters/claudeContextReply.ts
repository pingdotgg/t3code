const SECTION = /^(?=### )/m;

/**
 * Claude Code answers `/context` with a category table, then one table row per MCP tool, memory
 * file, agent and skill. Those lists start collapsed. Every row stays as sent.
 */
export function claudeContextReply(text: string): string {
  const [totals = "", categories = "", ...lists] = text.split(SECTION);
  return totals + categories + lists.map(collapsedList).join("");
}

/** The heading also stays inside: a client that draws no folds skips the tags and their title. */
function collapsedList(section: string): string {
  const [heading = "", ...body] = section.trimEnd().split("\n");
  const rows = body.filter((line) => line.startsWith("|")).length - 2;
  const title = heading.replace("### ", "") + (rows > 0 ? ` (${rows})` : "");
  return `<details>\n<summary>${title}</summary>\n\n${section.trimEnd()}\n\n</details>\n\n`;
}
