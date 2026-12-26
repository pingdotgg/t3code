import type { ServerProvider } from "@t3tools/contracts/server";

type ClaudeProviderIdentity = Pick<ServerProvider, "instanceId" | "driver" | "continuation">;

export function hasSharedClaudeConfigDirectory(
  provider: ClaudeProviderIdentity,
  providers: ReadonlyArray<ClaudeProviderIdentity>,
): boolean {
  const groupKey = provider.continuation?.groupKey;
  return (
    provider.driver === "claudeAgent" &&
    groupKey !== undefined &&
    providers.some(
      (candidate) =>
        candidate.instanceId !== provider.instanceId &&
        candidate.driver === "claudeAgent" &&
        candidate.continuation?.groupKey === groupKey,
    )
  );
}
