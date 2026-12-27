import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import { agentActivityAttentionCount } from "@t3tools/shared/agentActivity";

export function agentActivitySummary(
  aggregate: RelayAgentActivityAggregateState,
  staleLabel?: string,
) {
  if (staleLabel === undefined) {
    return { ...aggregate, attentionCount: agentActivityAttentionCount(aggregate) };
  }
  return {
    ...aggregate,
    attentionCount: 0,
    subtitle: staleLabel,
    activities: aggregate.activities.map((row) =>
      row.phase === "completed" || row.phase === "failed"
        ? row
        : { ...row, phase: "stale" as const, status: staleLabel },
    ),
  };
}
