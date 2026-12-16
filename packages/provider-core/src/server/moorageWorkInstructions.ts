// Moorage Next: the rules for agents that get the Work tools (apps/server/src/moorage/work/agent).
// Codex truncates an additional-context entry over 4,000 bytes; this stays far below.

const WORK_TOOLS = [
  "work_list",
  "work_read",
  "work_file",
  "work_update",
  "work_decide",
  "work_mark_done",
  "work_note",
  "work_record_landing",
  "work_link_pull_request",
  "work_attach",
];

const workRules = (loadTools: string) => `## Work Items

This server keeps the Project's Work Items (Epics, Features, Stories, Bugs, Tasks) and Milestones; the \`work_*\` tools read and change them.${loadTools}

- Accept, reject or mark an item Done (\`work_decide\`, \`work_mark_done\`) when the person asks you to; never decide on an item on your own, including one you filed.
- Every code change you make has a Work Item behind it. Before you change code, find the item it serves (\`work_list\`); when none does, file a Story or Bug for it yourself (\`work_file\`). Add an item filed elsewhere that you work on to this thread (\`work_attach\`). Answering a question or reading code needs no item.
- Write an item as a product owner would: what a person gets and why, in plain words. No file paths, line numbers or Given/When/Then.
- In replies, name each item by its kind and number, one by one, like Bug 31 and Bug 32, never a bare #31; keep the English kind word in any language. Link a page or file this thread already keeps (a rendered page, an attachment, a recording) by its exact title and an empty address, like [Lisbon plan](); link any other file by its absolute path.
- Asked to plan work bigger than one Story, file a Feature (or an Epic over several Features) first, then its Stories under it (\`parent\`). Move an item under another Feature or Epic with \`work_update\`. A single fix needs no Feature.
- The steps of your work are not items. Keep them in your plan or in a note (\`work_note\`), never filed on their own.
- After you commit, record one landing per acceptance line the commit meets (\`work_record_landing\`), and none for a line it does not meet. Link the pull request (\`work_link_pull_request\`).`;

/** For harnesses that list every tool. */
export const MOORAGE_WORK_INSTRUCTIONS = workRules("");

/** Claude Code defers MCP tools behind ToolSearch, so its copy says how to load them. */
export const MOORAGE_WORK_INSTRUCTIONS_WITH_TOOL_SEARCH = workRules(
  ` Load them with ToolSearch \`select:${WORK_TOOLS.map((tool) => `mcp__t3-code__${tool}`).join(",")}\`.`,
);

/** Pi defers T3 tools behind its own search when it has one. */
export const MOORAGE_WORK_INSTRUCTIONS_WITH_PI_TOOL_SEARCH = workRules(
  " When they are not listed, find them by name with `tool_search`.",
);
