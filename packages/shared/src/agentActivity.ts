import type {
  RelayAgentActivityAggregateState,
  RelayAgentAwarenessPhase,
} from "@t3tools/contracts/relay";

export function isAttentionPhase(phase: RelayAgentAwarenessPhase): boolean {
  return phase === "waiting_for_approval" || phase === "waiting_for_input";
}

// Older relays only sent the preview. Its waiting rows are a lower bound on the total.
export function agentActivityAttentionCount({
  activeCount,
  attentionCount,
  activities,
}: RelayAgentActivityAggregateState): number {
  const visible = activities.filter((row) => isAttentionPhase(row.phase)).length;
  return attentionCount !== undefined &&
    Number.isSafeInteger(attentionCount) &&
    attentionCount >= visible &&
    attentionCount <= activeCount
    ? attentionCount
    : Math.min(visible, activeCount);
}
