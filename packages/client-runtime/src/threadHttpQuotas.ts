import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import * as Arr from "effect/Array";

/** The windows of every HTTP quota account bound to a thread's provider instance. */
export function resolveThreadHttpQuotas(
  providerInstanceId: ProviderInstanceId | null,
  sources: UsageLimitSourceSnapshots,
) {
  if (providerInstanceId === null) return [];
  const accounts = sources.flatMap((source) =>
    source.kind === "http"
      ? (source.quotaAccounts ?? [])
          .filter(
            (account) =>
              account.providerInstanceId === providerInstanceId && account.windows.length > 0,
          )
          .map((account) => ({ source, account }))
      : [],
  );
  const byLabel = Arr.groupBy(accounts, ({ account }) => account.label);
  return accounts.flatMap(({ source, account }) => {
    const qualifier = accountQualifier(source, account, byLabel[account.label] ?? []);
    return account.windows.map((window) => ({
      key: JSON.stringify([source.id, account.id, window.id]),
      accountKey: [source.id, account.id] as const,
      accountLabel: account.label,
      qualifier,
      window,
    }));
  });
}

type Source = UsageLimitSourceSnapshots[number];
type Account = NonNullable<Source["quotaAccounts"]>[number];

/** Tells apart accounts that share a label. A source name reads better than an opaque ID. */
function accountQualifier(
  source: Source,
  account: Account,
  matches: ReadonlyArray<{ readonly source: Source; readonly account: Account }>,
) {
  if (matches.length < 2) return undefined;
  if (new Set(matches.map((match) => match.source.label)).size === matches.length) {
    return source.label;
  }
  return new Set(matches.map((match) => match.account.id)).size === matches.length
    ? account.id
    : `${source.id}/${account.id}`;
}
