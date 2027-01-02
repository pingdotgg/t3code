// oxlint-disable effecttsgo/node-builtin-import -- Runs inside the SDK's promise-based request context hook and matches the paths the SDK reports.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

interface CursorRule {
  readonly fullPath: string;
  readonly content: string;
}

/**
 * Reads the workspace's rule files with the SDK's own discovery and drops those `.cursorignore`
 * hides. The @cursor/sdk patch offers this loader only for a workspace runtime opened without
 * the `"project"` setting source. It builds the rules service alone: no hooks, MCP servers,
 * skills or subagents.
 */
export type CursorProjectRulesLoader = () => Promise<ReadonlyArray<CursorRule>>;

/**
 * Keeps only the user's own rules: `~/.cursor/rules` and the instruction files directly in the
 * home folder. The SDK finds them as it walks up from a workspace inside that folder.
 */
export function onlyCursorUserRules(load: CursorProjectRulesLoader): CursorProjectRulesLoader {
  return async () => {
    const rules = await load();
    const home = NodePath.resolve(NodeOS.homedir());
    const homes = [home, await NodeFSP.realpath(home).catch(() => home)];
    return rules.filter(({ fullPath }) =>
      homes.some((folder) => {
        const [first, second, ...rest] = NodePath.relative(folder, fullPath).split(NodePath.sep);
        if (first === "..") return false;
        return (
          second === undefined || (first === ".cursor" && second === "rules" && rest.length > 0)
        );
      }),
    );
  };
}

/**
 * Starts reading project rules. The returned edit puts them ahead of the other rules, where the
 * SDK puts them. A failed read adds nothing.
 */
export async function loadCursorProjectRules(load: CursorProjectRulesLoader | undefined) {
  const rules = (await load?.().catch(() => undefined)) ?? [];
  return (context: { rules: Array<CursorRule> }) => {
    if (rules.length > 0) context.rules = [...rules, ...context.rules];
  };
}
