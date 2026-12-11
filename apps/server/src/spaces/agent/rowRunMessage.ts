export function rowAgentRunMessage(input: {
  readonly label: string | undefined;
  readonly rowTitle: string;
  readonly databaseTitle: string;
  readonly prompt: string;
  readonly lines: readonly string[];
  readonly environmentId: string;
  readonly databaseId: string;
  readonly dataSourceId: string;
  readonly pageId: string;
}) {
  const label = input.label || "Run agent";
  return [
    `You were asked to run "${label}" on the row "${input.rowTitle || "Untitled"}" of the Spaces database "${input.databaseTitle || "Untitled database"}".`,
    `Request: ${input.prompt.trim()}`,
    "Row properties:",
    input.lines.length === 0 ? "(none)" : input.lines.join("\n"),
    "The row's body is attached as page context.",
    "Use the Spaces tools: change this row's properties with t2_spaces_databases_rows_update (property and option ids come from t2_spaces_databases_get) and its body with t2_spaces_blocks_read and t2_spaces_blocks_apply, only as the request needs. Do not create other rows. When you are done, say in one or two sentences what you changed.",
    `environmentId: ${input.environmentId} · databaseId: ${input.databaseId} · dataSourceId: ${input.dataSourceId} · pageId: ${input.pageId}`,
  ].join("\n");
}
