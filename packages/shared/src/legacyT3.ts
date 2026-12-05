/**
 * Spellings that T3 Code wrote and L3 Code still reads (scripts/rebrand/DECISIONS.md #2).
 * L3 writes only L3 spellings; these keep existing checkpoints, transcripts and settings
 * readable, including in T3 in-place mode. The rename codemod skips this file.
 */

export const LEGACY_PROJECT_FILE_NAME = "t3.json";
export const LEGACY_WEB_STORAGE_PREFIX = "t3code:";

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

/**
 * The upstream app's data home, which L3 offers to use in place or copy on first launch
 * (scripts/rebrand/DECISIONS.md #3). L3 never writes inside it when copying.
 */
export const LEGACY_PRODUCT_NAME = "T3 Code";
export const LEGACY_HOME_ENV = "T3CODE_HOME";
export const LEGACY_HOME_DIR_NAME = ".t3";
/** `data-source.json` spellings: the in-place mode and the field naming the upstream home. */
export const LEGACY_IN_PLACE_MODE = "t3-in-place";
export const LEGACY_HOME_FIELD = "t3Home";
/** `l3 data` subcommands that act on the upstream home. */
export const LEGACY_DATA_COMMANDS = { useInPlace: "use-t3", copy: "copy-t3" } as const;
