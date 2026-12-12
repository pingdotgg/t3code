import { groupBy } from "effect/Array";

import { copySorted } from "./Array.ts";
import { formatModelSlugName } from "./model.ts";
import { formatTokens } from "./usageFormat.ts";

/**
 * A provider's breakdown of what fills its context window. Adapters map their native report onto
 * it; a provider that only knows a total reports a single `used` category.
 */
export interface ContextUsageReport {
  /** The provider's model id, as the report names it. */
  readonly model?: string;
  readonly usedTokens: number;
  readonly maxTokens?: number;
  readonly categories: readonly ContextUsageCategory[];
}

export interface ContextUsageCategory {
  readonly label: string;
  /** `used` occupies the window, `free` is room left, `buffer` is held back for compaction. */
  readonly kind: "used" | "free" | "buffer";
  readonly tokens: number;
  /** Loaded only on demand, so listed for awareness and kept out of the window. */
  readonly deferredTokens?: number;
  readonly entries?: readonly ContextUsageEntry[];
}

export interface ContextUsageEntry {
  /** From the outermost group to the entry itself, such as `[server, tool]`. */
  readonly path: readonly [string, ...string[]];
  readonly tokens: number;
}

export interface ContextUsageNode {
  readonly label: string;
  readonly tokens: number;
  /** Entries this node covers; 1 for a leaf. */
  readonly count: number;
  readonly children: readonly ContextUsageNode[];
}

/**
 * Folds entries into a tree along their paths, largest first, summing each group. A level holding
 * a single group gives way to that group's children, so a breakdown never opens onto one lone row.
 */
export function contextUsageTree(
  entries: readonly ContextUsageEntry[],
): readonly ContextUsageNode[] {
  return foldLevel(entries, 0);
}

function foldLevel(
  entries: readonly ContextUsageEntry[],
  depth: number,
): readonly ContextUsageNode[] {
  const nodes = copySorted(
    Object.entries(groupBy(entries, (entry) => entry.path[depth]!)).map(([label, members]) => ({
      label,
      tokens: sumTokens(members),
      count: members.length,
      children: foldLevel(
        members.filter((entry) => entry.path.length > depth + 1),
        depth + 1,
      ),
    })),
    (left, right) => right.tokens - left.tokens,
  );
  const [only] = nodes;
  return nodes.length === 1 && only!.children.length > 0 ? only!.children : nodes;
}

/**
 * Renders a report as chat Markdown: a summary line, a ```stacked-bar of the window, and a
 * collapsible breakdown per category.
 */
export function contextUsageMarkdown(report: ContextUsageReport): string {
  const breakdowns = report.categories.flatMap((category) =>
    category.entries?.length ? [breakdown(category.label, category.entries)] : [],
  );
  return [summary(report), stackedBar(report), ...breakdowns]
    .filter((block) => block !== null)
    .join("\n\n");
}

function summary(report: ContextUsageReport): string {
  const window = report.maxTokens;
  const buffer = sumTokens(report.categories.filter((category) => category.kind === "buffer"));
  return [
    "**Context**",
    report.model ? formatModelSlugName(report.model) : null,
    window
      ? `${formatTokens(report.usedTokens)} of ${formatTokens(window)} used (${formatShare(report.usedTokens, window)})`
      : `${formatTokens(report.usedTokens)} tokens used`,
    window && buffer > 0 ? `auto-compacts at ${formatTokens(window - buffer)}` : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
}

const SEGMENT_MARK = { used: "", free: " [empty]", buffer: " [reserved]" } as const;

/**
 * The window in order: what is in use, then free space, then the compaction buffer at the far end
 * where compaction starts. Null when there is only one segment to draw.
 */
function stackedBar(report: ContextUsageReport): string | null {
  // A category loaded only on demand takes no room but still belongs in the legend.
  const shown: ContextUsageCategory[] = report.categories.filter(
    (category) => category.tokens > 0 || (category.deferredTokens ?? 0) > 0,
  );
  // A provider that leaves free space out of its rows still has it.
  const unreported = report.maxTokens ? report.maxTokens - sumTokens(shown) : 0;
  if (unreported > 0 && !shown.some((category) => category.kind === "free")) {
    shown.push({ label: "Free space", kind: "free", tokens: unreported });
  }
  const lines = (["used", "free", "buffer"] as const).flatMap((kind) =>
    shown
      .filter((category) => category.kind === kind)
      .map((category) => {
        const deferred = category.deferredTokens
          ? ` (+${formatTokens(category.deferredTokens)} on demand)`
          : "";
        return `${segmentLabel(category.label)}${deferred}: ${category.tokens}${SEGMENT_MARK[kind]}`;
      }),
  );
  return lines.length < 2 ? null : ["```stacked-bar", ...lines, "```"].join("\n");
}

function breakdown(label: string, entries: readonly ContextUsageEntry[]): string {
  return details(label, contextUsageTree(entries), entries.length);
}

function details(label: string, nodes: readonly ContextUsageNode[], count: number): string {
  const groups = nodes.filter((node) => node.children.length > 0);
  const leaves = nodes.filter((node) => node.children.length === 0);
  return [
    `<details>\n<summary>${htmlText(label)} · ${count} · ${formatTokens(sumTokens(nodes))}</summary>`,
    ...groups.map((group) => details(group.label, group.children, group.count)),
    leaves.length > 0
      ? [
          "| Name | Tokens |",
          "| --- | ---: |",
          ...leaves.map((leaf) => `| ${tableCell(leaf.label)} | ${formatTokens(leaf.tokens)} |`),
        ].join("\n")
      : null,
    "</details>",
  ]
    .filter((block) => block !== null)
    .join("\n\n");
}

function sumTokens(items: readonly { readonly tokens: number }[]): number {
  return items.reduce((sum, item) => sum + item.tokens, 0);
}

function formatShare(tokens: number, window: number): string {
  const percent = (tokens / window) * 100;
  if (percent > 0 && percent < 0.1) return "<0.1%";
  return `${percent.toFixed(1).replace(/\.0$/, "")}%`;
}

function tableCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
}

// A fence line is `label: value`, so a label keeps to one line.
function segmentLabel(text: string): string {
  return text.replace(/[\r\n]+/g, " ").trim();
}

function htmlText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
