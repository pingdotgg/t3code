import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ContextAgentAttention, EnvironmentId } from "@t3tools/contracts";

/**
 * Whether an attention is new to this app: the same waits of a thread are told once, even when
 * the subscription reads its last value again after a reconnect.
 */
export function createGoalAttentionGate() {
  const told = new Set<string>();
  return (environmentId: EnvironmentId, attention: ContextAgentAttention): boolean => {
    const key = `${threadKey({ environmentId, threadId: attention.threadId })}:${attention.key}`;
    if (told.has(key)) return false;
    told.add(key);
    return true;
  };
}
