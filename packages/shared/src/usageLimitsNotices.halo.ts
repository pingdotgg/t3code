import type { ServerProvider, UsageLimitSourceSnapshots } from "@t3tools/contracts";

function isAntigravityHttpSource(id: string, label: string): boolean {
  return /(?:^|[^a-z0-9])antigravity(?:[^a-z0-9]|$)/i.test(`${id} ${label}`);
}

export function isProviderCoveredByHttpQuotaSource(
  provider: Pick<ServerProvider, "instanceId" | "driver" | "auth">,
  sources: UsageLimitSourceSnapshots | undefined,
): boolean {
  if (!sources || sources.length === 0) return false;
  for (const source of sources) {
    if (source.kind !== "http" || source.error) continue;
    const accounts = source.quotaAccounts ?? [];
    if (
      accounts.some(
        (account) =>
          account.providerInstanceId === provider.instanceId && account.windows.length > 0,
      )
    ) {
      return true;
    }
    if (
      provider.driver === "antigravity" &&
      provider.auth.status === "authenticated" &&
      isAntigravityHttpSource(source.id, source.label) &&
      accounts.some(
        (account) => account.providerInstanceId === undefined && account.windows.length > 0,
      )
    ) {
      return true;
    }
  }
  return false;
}
