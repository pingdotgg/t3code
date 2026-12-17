import type {
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2TurnItem,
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
