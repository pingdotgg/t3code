import type {
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2TurnItem,
  ServerProvider,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import type { ThreadStructureTurnItem } from "@t3tools/client-runtime/state/shell";
import { classifyToolActivity, collectToolFilePaths } from "@t3tools/shared/toolActivity";

export type ContextCategory = NonNullable<
  OrchestrationV2ProviderTurnTokenUsage["categories"]
>[number];

export interface ContextRow {
  readonly id: string;
  readonly name: string;
  readonly tokens: number;
  readonly percent: number | null;
  readonly kind: ContextCategory["kind"];
}

export interface FileReadCount {
  readonly path: string;
  readonly count: number;
}

export function contextRows(
  categories: readonly ContextCategory[],
  maxTokens: number,
): ContextRow[] {
  return categories.map(({ id, name, tokens, kind }) => ({
    id,
    name,
    tokens,
    kind,
    percent:
      kind === "deferred" || maxTokens <= 0 ? null : Math.round((tokens / maxTokens) * 1000) / 10,
  }));
}

export function contextUsedTokens(rows: readonly ContextRow[]): number {
  return rows.reduce(
    (sum, row) => (row.kind === "free" || row.kind === "deferred" ? sum : sum + row.tokens),
    0,
  );
}

export function countFileReads(
  items: readonly (OrchestrationV2TurnItem | ThreadStructureTurnItem)[],
): FileReadCount[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (item.type !== "dynamic_tool") continue;
    const classified = classifyToolActivity({
      itemType: "dynamic_tool_call",
      data: { toolName: item.toolName ?? undefined, input: item.input },
    });
    if (classified !== "read") continue;
    for (const rawPath of collectToolFilePaths({ input: item.input })) {
      const path = rawPath.trim().replaceAll("\\", "/");
      if (path !== "") counts.set(path, (counts.get(path) ?? 0) + 1);
    }
  }
  return [...counts]
    .map(([path, count]) => ({ path, count }))
    .toSorted((a, b) => b.count - a.count || a.path.localeCompare(b.path));
}

/** The 5-hour and weekly windows, or none while limits are unreadable. */
export function planLimitWindows(
  provider: ServerProvider | undefined,
): readonly ServerProviderUsageWindow[] {
  const limits = provider?.usageLimits;
  if (!limits || limits.needsUsageAccess || limits.unavailable) return [];
  return limits.windows.filter((window) => window.kind === "session" || window.kind === "weekly");
}

/**
 * The plan-wide window closest to its limit: the 5-hour one on most plans, the weekly one on the
 * largest. Providers list plan-wide windows before model-scoped ones, so take the first of each.
 */
export function bindingLimitWindow(
  windows: readonly ServerProviderUsageWindow[],
): ServerProviderUsageWindow | null {
  const session = windows.find((window) => window.kind === "session");
  const weekly = windows.find((window) => window.kind === "weekly");
  if (!session || !weekly) return session ?? weekly ?? null;
  return weekly.usedPercent > session.usedPercent ? weekly : session;
}

export type LimitLevel = "normal" | "high" | "critical";

export function limitLevel(usedPercent: number): LimitLevel {
  if (usedPercent >= 90) return "critical";
  if (usedPercent >= 75) return "high";
  return "normal";
}

/** Claude's auto-compact window choices; the empty string keeps Claude's own default. */
export const AUTO_COMPACT_WINDOWS = ["", "1000000", "500000", "400000", "300000"] as const;
