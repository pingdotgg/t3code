const SECTION = /^(?=### )/m;

/**
 * Claude Code answers `/context` with the total, then one table row per category, MCP tool, memory
 * file, agent and skill. Every table starts folded with its rows as sent, so the total stays in view.
 */
export function claudeContextReply(text: string): string {
  const [totals = "", ...tables] = text.split(SECTION);
  return totals + tables.map(foldedTable).join("");
}

/** The heading also stays inside: a client that draws no folds skips the tags and their title. */
function foldedTable(section: string): string {
  const [heading = "", ...body] = section.trimEnd().split("\n");
  const rows = body.filter((line) => line.startsWith("|")).length - 2;
  const title = heading.replace("### ", "") + (rows > 0 ? ` (${rows})` : "");
  return `<details>\n<summary>${title}</summary>\n\n${section.trimEnd()}\n\n</details>\n\n`;
}
