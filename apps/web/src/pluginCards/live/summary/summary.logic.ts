import type { EnvironmentId, PluginDispatchSummary } from "@t3tools/contracts";

import type { CardTone, CheckIconName } from "../../cards/dispatchCards.logic";

interface SummaryEntry {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly summary: PluginDispatchSummary | undefined;
}

export interface SummarySelection extends SummaryEntry {
  readonly summary: PluginDispatchSummary;
  readonly cached: boolean;
}

export function pickSummary(entries: ReadonlyArray<SummaryEntry>): SummarySelection | null {
  let selected: SummarySelection | null = null;
  let selectedAt = -Infinity;
  for (const { environmentId, label, summary } of entries) {
    if (summary === undefined) continue;
    const at = Date.parse(summary.generatedAt);
    if (!Number.isFinite(at)) continue;
    const cached = !summary.isHub;
    if (
      selected === null ||
      (selected.cached && !cached) ||
      (selected.cached === cached && at > selectedAt)
    ) {
      selected = { environmentId, label, summary, cached };
      selectedAt = at;
    }
  }
  return selected;
}

const ATTENTION_STATUS = {
  urgent: { tone: "destructive", icon: "x" },
  warn: { tone: "warning", icon: "circle" },
  info: { tone: "muted", icon: "minus" },
} as const satisfies Record<
  PluginDispatchSummary["attention"][number]["level"],
  { tone: CardTone; icon: CheckIconName }
>;

const ALLOWANCE_STATUS = {
  urgent: ATTENTION_STATUS.urgent,
  early: ATTENTION_STATUS.warn,
  none: ATTENTION_STATUS.info,
} as const satisfies Record<
  PluginDispatchSummary["allowance"][number]["warning"],
  { tone: CardTone; icon: CheckIconName }
>;

export function summaryStaleAt(generatedAt: string): number | null {
  const at = Date.parse(generatedAt);
  return Number.isFinite(at) ? at + 15 * 60_000 : null;
}

export function summaryView(summary: PluginDispatchSummary, nowMs: number) {
  const staleAt = summaryStaleAt(summary.generatedAt);
  return {
    attention: summary.attention.map(({ text, level }) => ({ text, ...ATTENTION_STATUS[level] })),
    allowance: summary.allowance.map((row) => ({
      account: row.organizationName || row.accountUuid,
      usedPercentage: row.usedPercentage,
      runOut:
        row.forecast === "runs-out" &&
        row.runsOutAt !== null &&
        Number.isFinite(Date.parse(row.runsOutAt))
          ? { at: row.runsOutAt, hoursLeft: row.hoursLeft }
          : null,
      ...ALLOWANCE_STATUS[row.warning],
    })),
    pauseCandidates: summary.pauseCandidates.map((row) => ({
      ...row,
      command: row.command?.trim() ? row.command : null,
    })),
    counts: summary.counts,
    outOfDate: staleAt !== null && nowMs >= staleAt,
  };
}
