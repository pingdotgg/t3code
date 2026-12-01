import type { SDKContextUsage } from "@anthropic-ai/claude-agent-sdk";
import type {
  ContextUsageCategory,
  ContextUsageEntry,
  ContextUsageReport,
} from "@t3tools/shared/contextUsage";

// The CLI lists out-of-window tool schemas as a sibling row named "<row> (deferred)".
const DEFERRED_SUFFIX = /\s*\(deferred\)\s*$/i;

/**
 * The report's detail lists, each keyed by the row it breaks down. The twin carries no row ids,
 * so the CLI's row names are the only link between a list and its row.
 */
function claudeBreakdowns(usage: SDKContextUsage): ReadonlyMap<string, ContextUsageEntry[]> {
  return new Map([
    [
      "MCP tools",
      usage.mcp_tools.flatMap((tool) =>
        entry([tool.server_name, tool.name.replace(`mcp__${tool.server_name}__`, "")], tool.tokens),
      ),
    ],
    [
      "Memory files",
      usage.memory_files.flatMap((file) => entry([file.type, file.path], file.tokens)),
    ],
    [
      "Custom agents",
      usage.agents.flatMap((agent) =>
        entry([sourceLabel(agent.source), agent.agent_type], agent.tokens),
      ),
    ],
    [
      "Skills",
      (usage.skills ?? []).flatMap((skill) =>
        entry([skill.plugin_name ?? sourceLabel(skill.source), skill.name], skill.tokens),
      ),
    ],
  ]);
}

/**
 * Maps the `context_usage` twin Claude Code attaches to its `/context` reply. A deferred row
 * folds into its in-window sibling, whose breakdown spans both.
 */
export function claudeContextUsageReport(
  usage: SDKContextUsage | undefined,
): ContextUsageReport | undefined {
  if (usage === undefined || !Array.isArray(usage.categories)) return undefined;
  const breakdowns = claudeBreakdowns(usage);
  const categories = usage.categories.reduce((byLabel, row) => {
    const label = row.name.replace(DEFERRED_SUFFIX, "").trim();
    const tokens = tokenCount(row.tokens);
    if (label.length === 0 || (tokens === 0 && row.kind !== "free")) return byLabel;
    const current: ContextUsageCategory = byLabel.get(label) ?? { label, kind: "used", tokens: 0 };
    return byLabel.set(
      label,
      row.kind === "deferred"
        ? { ...current, deferredTokens: (current.deferredTokens ?? 0) + tokens }
        : { ...current, kind: row.kind, tokens: current.tokens + tokens },
    );
  }, new Map<string, ContextUsageCategory>());
  const maxTokens = tokenCount(usage.raw_max_tokens);
  const model = usage.model?.trim();
  return {
    ...(model ? { model } : {}),
    usedTokens: tokenCount(usage.total_tokens),
    ...(maxTokens > 0 ? { maxTokens } : {}),
    categories: [...categories.values()].map((category) => {
      const entries = breakdowns.get(category.label);
      return entries?.length ? { ...category, entries } : category;
    }),
  };
}

function entry(path: readonly string[], tokens: number): ContextUsageEntry[] {
  const segments = path.map((segment) => segment.trim()).filter((segment) => segment.length > 0);
  const [head, ...rest] = segments;
  return head === undefined ? [] : [{ path: [head, ...rest], tokens: tokenCount(tokens) }];
}

/** The CLI reports sources as raw ids such as `userSettings`; show them as words. */
function sourceLabel(source: string): string {
  const words = source.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function tokenCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}
