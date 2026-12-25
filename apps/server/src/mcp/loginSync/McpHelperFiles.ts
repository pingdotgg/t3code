// Local helper credential files that login sync may copy. Paths stay inside the user's home.
// File contents are never logged.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- listing the user's home is a filesystem boundary.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- helper paths are joined on the local filesystem.
import * as NodePath from "node:path";

/** Test-only homes, keyed by environment id. Production leaves this empty. */
export const helperHomes = new Map<string, string>();

export const helperHome = (): string | undefined => {
  if (process.env.T3_MCP_HELPER_HOME) return process.env.T3_MCP_HELPER_HOME;
  // Tests must not copy the developer's real helper credentials.
  if (process.env.VITEST !== undefined) return undefined;
  return NodeOS.homedir();
};

const FIXED = [
  ".agents/slack.env",
  ".agents/coolify.env",
  ".config/google-mcp/client.json",
  ".config/gmail-draft/client.json",
  ".config/google-analytics-mcp/client.json",
] as const;

const DIRS = [
  ".config/google-mcp",
  ".config/gmail-draft",
  ".config/google-analytics-mcp",
  ".ghl-workflow-toolkit",
  ".local/share/agent-mcp-tools/ghl",
] as const;

const blocked = (relative: string) =>
  relative.includes("..") ||
  relative.startsWith(".t3/") ||
  relative.includes("cua-driver") ||
  NodePath.isAbsolute(relative);

/** Relative paths under `home` that exist and are in scope. */
export function listHelperFiles(home = helperHome() ?? NodeOS.homedir()): ReadonlyArray<string> {
  const found = new Set<string>();
  for (const relative of FIXED) {
    if (NodeFS.existsSync(NodePath.join(home, relative))) found.add(relative);
  }
  const config = NodePath.join(home, ".config");
  if (NodeFS.existsSync(config)) {
    for (const name of NodeFS.readdirSync(config)) {
      if (!name.endsWith("-mcp")) continue;
      const token = NodePath.join(".config", name, "token.json");
      if (NodeFS.existsSync(NodePath.join(home, token))) found.add(token);
    }
  }
  for (const dir of DIRS) {
    const root = NodePath.join(home, dir);
    if (!NodeFS.existsSync(root)) continue;
    const walk = (current: string, relative: string) => {
      for (const entry of NodeFS.readdirSync(current, { withFileTypes: true })) {
        const next = NodePath.join(relative, entry.name);
        if (blocked(next)) continue;
        const full = NodePath.join(current, entry.name);
        if (entry.isDirectory()) walk(full, next);
        else if (entry.isFile()) found.add(next);
      }
    };
    walk(root, dir);
  }
  return [...found].filter((relative) => !blocked(relative)).toSorted();
}

export function readHelperFile(
  relative: string,
  home = helperHome() ?? NodeOS.homedir(),
): Uint8Array | undefined {
  if (blocked(relative) || !listHelperFiles(home).includes(relative)) return undefined;
  return new Uint8Array(NodeFS.readFileSync(NodePath.join(home, relative)));
}

/** Writes a received helper file with mode 0600. Refuses a path outside the allowlist shape. */
export function writeHelperFile(
  relative: string,
  bytes: Uint8Array,
  home = helperHome() ?? NodeOS.homedir(),
): void {
  if (blocked(relative)) throw new Error("Refused helper path.");
  const allowed =
    (FIXED as ReadonlyArray<string>).includes(relative) ||
    /^\.config\/[^/]+-mcp\/token\.json$/.test(relative) ||
    DIRS.some((dir) => relative === dir || relative.startsWith(`${dir}/`));
  if (!allowed) throw new Error("Refused helper path.");
  const full = NodePath.join(home, relative);
  NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(full, bytes, { mode: 0o600 });
  NodeFS.chmodSync(full, 0o600);
}

export function removeHelperFile(relative: string, home = helperHome() ?? NodeOS.homedir()): void {
  if (blocked(relative)) return;
  NodeFS.rmSync(NodePath.join(home, relative), { force: true });
}

const EXCLUDE_FILE = ".t3/mcp-helper-sync-exclude";

/** Relative helper paths this environment keeps to itself. */
export function excludedHelperFiles(home = helperHome() ?? NodeOS.homedir()): ReadonlySet<string> {
  const path = NodePath.join(home, EXCLUDE_FILE);
  if (!NodeFS.existsSync(path)) return new Set();
  return new Set(
    NodeFS.readFileSync(path, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#")),
  );
}
