import type {
  RuntimePanelResult,
  RuntimePanelRow,
  RuntimePanelState,
  RuntimePanelSummaryItem,
} from "@t3tools/contracts";

import type { UsageTone } from "../chat/ThreadDetailsUsage";

export { panelUsesThreadId } from "@t3tools/shared/projectRuntimes";

const roundTenth = (value: number) => Math.round(value * 10) / 10;

export function summaryFill(item: RuntimePanelSummaryItem): number | null {
  if (typeof item.value !== "number" || item.max === undefined || item.max <= 0) return null;
  return Math.min(100, Math.max(0, (item.value / item.max) * 100));
}

export const summaryTone = (state: RuntimePanelState): UsageTone =>
  state === "failed" ? "error" : state === "queued" ? "warning" : null;

export function formatSummaryValue(item: RuntimePanelSummaryItem): string {
  if (typeof item.value !== "number") return item.value;
  const value = String(roundTenth(item.value));
  const unit = item.unit === undefined ? "" : ` ${item.unit}`;
  return item.max === undefined ? `${value}${unit}` : `${value} / ${roundTenth(item.max)}${unit}`;
}

export const ROW_DOT_CLASS_NAME: Record<RuntimePanelState, string> = {
  running: "bg-info",
  queued: "bg-warning",
  ok: "bg-success",
  failed: "bg-destructive",
  cancelled: "bg-muted-foreground/40",
  info: "bg-muted-foreground/40",
};

export type RowTimeSource =
  | { readonly kind: "estimate"; readonly seconds: number }
  | { readonly kind: "elapsed"; readonly since: string }
  | { readonly kind: "ago"; readonly at: string }
  | null;

export function rowTimeSource(row: RuntimePanelRow): RowTimeSource {
  if (row.state === "queued" && row.estimateSeconds !== undefined) {
    return { kind: "estimate", seconds: Math.round(row.estimateSeconds) };
  }
  if (row.state === "running" && row.startedAt !== undefined) {
    return { kind: "elapsed", since: row.startedAt };
  }
  if (row.endedAt !== undefined) return { kind: "ago", at: row.endedAt };
  return null;
}

export const hasThreadRows = (result: RuntimePanelResult) =>
  result.sections.some((section) => section.rows.some((row) => row.threadId !== undefined));

export function filterResultForThread(
  result: RuntimePanelResult,
  threadId: string | null,
): { readonly sections: RuntimePanelResult["sections"]; readonly empty: boolean } {
  if (threadId === null) {
    return { sections: result.sections, empty: false };
  }
  const sections = result.sections
    .map((section) => ({
      ...section,
      rows: section.rows.filter((row) => row.threadId === threadId),
    }))
    .filter((section) => section.rows.length > 0);
  return { sections, empty: sections.length === 0 };
}
