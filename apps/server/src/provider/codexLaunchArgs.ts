import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";

const T3CODE_CODEX_LAUNCH_ARGS_ENV = "T3CODE_CODEX_LAUNCH_ARGS";

export const resolveCodexLaunchArgs = (
  launchArgs?: string,
  environment: NodeJS.ProcessEnv = process.env,
) => {
  const override = environment[T3CODE_CODEX_LAUNCH_ARGS_ENV];
  return override?.trim() ? override : launchArgs?.trim() ? launchArgs : "";
};

const codexLaunchArgv = (launchArgs?: string): ReadonlyArray<string> => tokenizeCliArgs(launchArgs);

export const codexUsesStrictConfig = (launchArgs?: string) =>
  codexLaunchArgv(launchArgs).includes("--strict-config");

export const codexAppServerArgs = (launchArgs?: string, strictConfigVersion?: string | null) => {
  const args = codexLaunchArgv(launchArgs);
  // Strict config rejects this key before Codex 0.154. Leave unknown versions untouched.
  const setUnloadDelay =
    !args.includes("--strict-config") ||
    (strictConfigVersion != null &&
      parseSemver(strictConfigVersion) !== null &&
      compareSemverVersions(strictConfigVersion, "0.154.0") >= 0);
  return ["app-server", ...(setUnloadDelay ? ["-c", "thread_unload_delay_secs=0"] : []), ...args];
};

interface LaunchArgFilter {
  readonly switches: ReadonlySet<string>;
  readonly valueFlags: ReadonlySet<string>;
  readonly inlinePrefixes: ReadonlyArray<string>;
}

const SHARED_VALUE_FLAGS = ["--config", "-c", "--enable", "--disable"];
const SHARED_INLINE_PREFIXES = ["--config=", "-c=", "--enable=", "--disable="];

const MCP_LIST_FILTER: LaunchArgFilter = {
  switches: new Set(),
  valueFlags: new Set([...SHARED_VALUE_FLAGS, "--profile", "-p"]),
  inlinePrefixes: [...SHARED_INLINE_PREFIXES, "--profile=", "-p="],
};

const EXEC_FILTER: LaunchArgFilter = {
  switches: new Set(["--strict-config", "--oss"]),
  valueFlags: new Set([...SHARED_VALUE_FLAGS, "--local-provider", "--profile", "-p"]),
  inlinePrefixes: [...SHARED_INLINE_PREFIXES, "--local-provider=", "--profile=", "-p="],
};

const filterLaunchArgs = (launchArgs: string | undefined, allowed: LaunchArgFilter) => {
  const args = codexLaunchArgv(launchArgs);
  const kept: Array<string> = [];

  for (let index = 0; index < args.length; index++) {
    const rawArg = args[index];
    if (rawArg === undefined) continue;
    const arg = rawArg.replace(/^(-[cp])(?=[^=])/u, "$1=");

    if (allowed.switches.has(arg)) {
      kept.push(arg);
    } else if (allowed.valueFlags.has(arg)) {
      const value = args[index + 1];
      if (value !== undefined && !value.startsWith("-")) {
        kept.push(arg, value);
        index++;
      }
    } else if (allowed.inlinePrefixes.some((prefix) => arg.startsWith(prefix))) {
      kept.push(arg);
    }
  }

  return kept;
};

const MCP_LIST_DISABLED_FEATURES = new Set(["apps", "connectors", "plugins"]);
const EXEC_DISABLED_FEATURES = new Set([...MCP_LIST_DISABLED_FEATURES, "hooks", "codex_hooks"]);

/**
 * Every feature that gives the model a tool, runs outside code, or adds MCP servers, from
 * `codex features list` on codex-cli 0.172.0, plus legacy aliases older Codex still reads.
 * Model-catalog tools (code mode, sub-agents) have no feature switch.
 */
const CODEX_TOOL_FEATURES = [
  "apps",
  "connectors",
  "plugins",
  "remote_plugin",
  "enable_mcp_apps",
  "skill_mcp_dependency_install",
  "hooks",
  "codex_hooks",
  "shell_tool",
  "unified_exec",
  "view_image",
  "browser_use",
  "browser_use_external",
  "in_app_browser",
  "computer_use",
  "image_generation",
  "multi_agent",
  "multi_agent_v2",
  "agent_message_board",
  "agent_message_board_mcp",
  "standalone_web_search",
  "web_search_request",
  "web_search_cached",
  "request_permissions_tool",
  "sleep_tool",
  "skill_search",
  "tool_suggest",
  "goals",
  "memories",
  "artifact",
] as const;

// Config overrides under these roots can turn a tool or MCP server on.
const TOOL_CONFIG_ROOTS = new Set([
  "features",
  "tools",
  "web_search",
  "mcp_servers",
  "hooks",
  "plugins",
  "apps",
]);

// Config form: Codex rejects --disable for a feature it does not know, but ignores an unknown key.
export const CODEX_TOOL_FREE_ARGS = [
  ...CODEX_TOOL_FEATURES.map((feature) => `features.${feature}=false`),
  'web_search="disabled"',
].flatMap((value) => ["--config", value]);

const OVERRIDE_FLAG = /^(--enable|--disable|--config|-c)(?:=([\s\S]*))?$/u;

const configRoot = (value: string) => value.split(/[.=]/u, 1)[0]!.replace(/["'\s]/gu, "");

/**
 * Codex can apply explicit --enable flags, and with codex 0.172 even -c enables, after trailing -c
 * overrides. `toolFree` denies by default: no feature flag, and no override under a root that can
 * add a tool.
 */
const omitOverrides = (
  args: ReadonlyArray<string>,
  disabledFeatures: ReadonlySet<string>,
  toolFree: boolean,
) => {
  const kept: Array<string> = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const match = OVERRIDE_FLAG.exec(arg);
    const flag = match?.[1];
    const inline = match?.[2];
    const value = inline ?? (match ? args[index + 1] : undefined);
    const omit =
      value !== undefined &&
      (toolFree
        ? flag === "--enable" || flag === "--disable" || TOOL_CONFIG_ROOTS.has(configRoot(value))
        : flag === "--enable" && disabledFeatures.has(value));
    if (omit) {
      if (inline === undefined) index++;
      continue;
    }
    // Strict config would reject CODEX_TOOL_FREE_ARGS keys that an older Codex does not know.
    if (!(toolFree && arg === "--strict-config")) kept.push(arg);
  }
  return kept;
};

export const codexExecLaunchArgs = (launchArgs?: string, toolFree = false) =>
  omitOverrides(filterLaunchArgs(launchArgs, EXEC_FILTER), EXEC_DISABLED_FEATURES, toolFree);

/** `toolFree` lists only servers that tool-free `codex exec` also sees. */
export const codexMcpListLaunchArgs = (launchArgs?: string, toolFree = false) =>
  omitOverrides(
    filterLaunchArgs(launchArgs, MCP_LIST_FILTER),
    MCP_LIST_DISABLED_FEATURES,
    toolFree,
  );
