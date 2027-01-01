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
 * Starts reading project rules. The returned edit puts them ahead of the other rules, where the
 * SDK puts them. A failed read adds nothing.
 */
export async function loadCursorProjectRules(load: CursorProjectRulesLoader | undefined) {
  const rules = (await load?.().catch(() => undefined)) ?? [];
  return (context: { rules: Array<CursorRule> }) => {
    if (rules.length > 0) context.rules = [...rules, ...context.rules];
  };
}
