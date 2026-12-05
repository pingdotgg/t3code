/**
 * Spellings that T3 Code wrote and L3 Code still reads (scripts/rebrand/DECISIONS.md #2).
 * L3 writes only L3 spellings; these keep existing checkpoints, transcripts and settings
 * readable, including in T3 in-place mode. The rename codemod skips this file.
 */

/** Git ref namespaces T3 Code wrote checkpoints under. */
export const legacyGitRef = <Ref extends string>(ref: Ref): Ref | null => {
  const legacy = ref.replace(/^refs\/l3(code)?\//, "refs/t3$1/");
  return legacy === ref ? null : (legacy as Ref);
};

/** Per-branch git config keys T3 Code recorded a branch's merge base under. */
export const legacyBranchConfigKey = (key: string): string | null => {
  const legacy = key.replace(/\.l3-(?=merge-base(?:-ref)?$)/, ".t3-");
  return legacy === key ? null : legacy;
};

/** Thread, context and citation links in stored messages; same length, so offsets survive. */
export const fromLegacyLink = (text: string): string =>
  text.replace(/(?<![A-Za-z0-9-])t3-(?=(?:thread|context|citation):)/g, "l3-");

export const LEGACY_LINK_PROTOCOLS = ["t3-thread", "t3-context", "t3-citation"] as const;

/** MCP server and tool names in stored tool calls: `mcp__t3-code__t3_thread_read`, `t3_code.x`. */
export const fromLegacyToolName = (name: string): string =>
  name.replace(/(?<![A-Za-z0-9])t3(?=[-_ ]?code|_)/gi, "l3");

/** Tool output key that marks an MCP app result in stored payloads. */
export const LEGACY_MCP_APP_OUTPUT_KEY = "t3McpApp";

/** Built-in theme ids from before the plain ids, still found in stored settings. */
export const LEGACY_THEME_ALIASES: Readonly<Record<string, string>> = {
  "t3-grove": "grove",
  "t3-ocean": "ocean",
  "t3-ember": "ember",
  "t3-iris": "iris",
};
