import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

export type ThreadToolSubagent = Pick<
  OrchestrationV2Subagent,
  "providerInstanceId" | "remoteChild"
>;

/** The thread's provider, then each provider that ran a local child or worker. */
export function resolveThreadUsedProviderIds(
  providerInstanceId: ProviderInstanceId | null,
  subagents: ReadonlyArray<ThreadToolSubagent>,
): ReadonlyArray<ProviderInstanceId> {
  const providerIds: Array<ProviderInstanceId> = [];
  const seen = new Set<ProviderInstanceId>();
  const add = (instanceId: ProviderInstanceId) => {
    if (seen.has(instanceId)) return;
    seen.add(instanceId);
    providerIds.push(instanceId);
  };
  if (providerInstanceId !== null) add(providerInstanceId);
  for (const subagent of subagents) {
    if (subagent.remoteChild !== undefined) continue;
    add(subagent.providerInstanceId);
  }
  return providerIds;
}
