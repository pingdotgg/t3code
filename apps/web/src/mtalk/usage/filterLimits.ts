import type { UsageLimitSourceSnapshot } from "@t3tools/contracts";

export function filterUsageSource(
  source: UsageLimitSourceSnapshot,
  hiddenDrivers: ReadonlySet<string>,
): UsageLimitSourceSnapshot | null {
  if (source.kind === "agy" && hiddenDrivers.has("antigravity")) return null;
  const accounts = source.accounts.filter((account) => !hiddenDrivers.has(account.driver));
  const hubAccountStates = source.hubAccountStates?.filter(
    (account) => !hiddenDrivers.has(account.driver),
  );
  if (
    accounts.length === 0 &&
    !hubAccountStates?.length &&
    (source.accounts.length > 0 || (source.hubAccountStates?.length ?? 0) > 0)
  )
    return null;
  return { ...source, accounts, hubAccountStates };
}
