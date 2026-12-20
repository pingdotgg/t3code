import {
  EnvironmentId,
  isProviderAvailable,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import {
  accountKeyResolver,
  collectLimitAccounts,
  collectLimitPools,
  collectProviderUsageLimits,
  displayLimitWindows,
  hubRoutes,
  instanceHubs,
  nativeAccountReport,
  sortUsageWindows,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";

export type ThreadDetailsLimits =
  | { readonly kind: "instance"; readonly limits: ServerProviderUsageLimits }
  | { readonly kind: "pool"; readonly windows: readonly LimitPoolWindow[] };

// collectLimitAccounts keys its input by environment; the card reads one, so any id serves.
const CARD_ENVIRONMENT = EnvironmentId.make("thread-details");

function sameAccountReportLimits(
  provider: ServerProvider,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  report: ReturnType<typeof collectProviderUsageLimits>,
): ServerProviderUsageLimits | undefined {
  if (
    !report ||
    !provider.enabled ||
    !provider.installed ||
    !isProviderAvailable(provider) ||
    provider.auth.status === "unauthenticated" ||
    provider.usageLimits?.needsUsageAccess ||
    provider.usageLimits?.unavailable?.reason === "unsupported" ||
    instanceHubs(provider, sources).length > 0
  ) {
    return undefined;
  }
  const resolveKey = accountKeyResolver([
    ...providers.filter((entry) => entry.enabled).map(nativeAccountReport),
    ...sources.flatMap((source) => source.accounts),
  ]);
  const targetKey = resolveKey(nativeAccountReport(provider));
  if (targetKey === null) return undefined;
  const providerById = new Map(providers.map((entry) => [entry.instanceId, entry] as const));
  return report.accounts.find((entry) => {
    if (entry.instanceId === undefined || limitsNotice(entry.limits) !== null) return false;
    const candidate = providerById.get(entry.instanceId);
    return candidate !== undefined && resolveKey(nativeAccountReport(candidate)) === targetKey;
  })?.limits;
}

export function resolveThreadDetailsLimits(
  providerInstanceId: ProviderInstanceId | null,
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  if (!provider) return null;
  // Never replace an instance's own authorization prompt with another instance's snapshot.
  if (provider.usageLimits?.needsUsageAccess) {
    return { kind: "instance", limits: provider.usageLimits };
  }
  const report = collectProviderUsageLimits(provider.instanceId, providers, sources, now, model);
  // Prefer this instance's report entry, or another instance proven to share the exact same login
  // and workspace; never fall back to a different login or workspace.
  const fallbackOwn = provider.usageLimits;
  const fallbackWindows = fallbackOwn
    ? sortUsageWindows(provider.driver, fallbackOwn.windows)
    : undefined;
  const own =
    report?.accounts.find((entry) => entry.instanceId === provider.instanceId)?.limits ??
    sameAccountReportLimits(provider, providers, sources, report) ??
    (fallbackOwn && fallbackWindows !== fallbackOwn.windows
      ? { ...fallbackOwn, windows: fallbackWindows! }
      : fallbackOwn);
  if (!own) return null;
  const hubs = instanceHubs(provider, sources);
  if (limitsNotice(own) === null || hubs.length === 0) return { kind: "instance", limits: own };
  // An instance sent to a hub reads no limits of its own; its hub pools the accounts it spends.
  return hubPool(provider.driver, model, providers, hubs, now) ?? { kind: "instance", limits: own };
}

export interface UsageLimitInstanceEntry {
  /** Stable render and collapse-storage key (`account:<key>` when merged, else `instance:<id>`). */
  readonly key: string;
  /** Provider whose snapshot should be read (freshest usable snapshot in the group). */
  readonly provider: ServerProvider;
  /** Highest-priority covered provider (coordinator > worker > other). */
  readonly primaryProvider: ServerProvider;
  /** Enabled instances represented by this card, ordered by priority rank. */
  readonly coveredProviders: readonly ServerProvider[];
  /** Shared account email when present on any covered provider. */
  readonly email: string | undefined;
  /** Section heading naming the instance or merged instances (e.g. "Antigravity Coordinator · Antigravity"). */
  readonly instanceLabel: string;
  /** Model routed for the highest-priority covered instance. */
  readonly model: string | null;
}

function formatSingleInstanceLabel(provider: ServerProvider): string {
  const displayName = provider.displayName?.trim();
  return displayName && displayName !== provider.instanceId
    ? `${displayName} (${provider.instanceId})`
    : provider.instanceId;
}

function formatCoveredInstancesLabel(coveredProviders: readonly ServerProvider[]): string {
  if (coveredProviders.length === 1) {
    return formatSingleInstanceLabel(coveredProviders[0]!);
  }
  const counts = new Map<string, number>();
  for (const provider of coveredProviders) {
    const base = (provider.displayName?.trim() || provider.instanceId).toLowerCase();
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  return coveredProviders
    .map((provider) => {
      const displayName = provider.displayName?.trim();
      const base = displayName || provider.instanceId;
      return (counts.get(base.toLowerCase()) ?? 0) > 1 ? formatSingleInstanceLabel(provider) : base;
    })
    .join(" · ");
}

function usageSnapshotQuality(provider: ServerProvider): {
  readonly tier: number;
  readonly checkedAt: number;
} {
  const limits = provider.usageLimits;
  if (!limits) return { tier: 0, checkedAt: Number.NEGATIVE_INFINITY };
  const tier = limitsNotice(limits) === null ? 2 : limits.windows.length > 0 ? 1 : 0;
  const parsed = Date.parse(limits.checkedAt);
  return { tier, checkedAt: Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY };
}

/**
 * Deduplicate instances proven by `accountKeyResolver` to share one underlying account, while
 * keeping separate logins, unidentified instances, per-instance `needsUsageAccess` prompts,
 * CLIProxy hub pools, and HTTP-quota-linked instances independent.
 */
export function usageLimitInstances(
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  selected: ProviderInstanceId | null,
  workers: ReadonlyMap<string, string | null>,
  selectedModel: string | null = null,
): readonly UsageLimitInstanceEntry[] {
  const rank = (provider: ServerProvider) =>
    provider.instanceId === selected ? 0 : workers.has(provider.instanceId) ? 1 : 2;
  const enabledProviders = providers.filter((provider) => provider.enabled);
  const resolveKey = accountKeyResolver([
    ...enabledProviders.map(nativeAccountReport),
    ...sources.flatMap((source) => source.accounts),
  ]);

  interface MutableGroup {
    readonly key: string;
    readonly members: Array<{
      readonly provider: ServerProvider;
      readonly index: number;
      readonly rank: number;
      readonly displayable: boolean;
    }>;
  }

  const groups = new Map<string, MutableGroup>();
  const addToGroup = (key: string, member: MutableGroup["members"][number]) => {
    const existing = groups.get(key);
    if (existing) existing.members.push(member);
    else groups.set(key, { key, members: [member] });
  };

  for (const [index, provider] of enabledProviders.entries()) {
    const needsUsageAccess = provider.usageLimits?.needsUsageAccess === true;
    const hasHttpQuotas = resolveThreadHttpQuotas(provider.instanceId, sources).length > 0;
    const hasOwnUsableLimits =
      provider.usageLimits !== undefined && limitsNotice(provider.usageLimits) === null;
    const hasOwnWindows = Boolean(provider.usageLimits?.windows.length);
    const hubs = instanceHubs(provider, sources);
    const isHubRouted = hubs.length > 0;
    const hasHubPool = Boolean(
      !hasOwnUsableLimits &&
      !needsUsageAccess &&
      provider.usageLimits &&
      hubs.some((hub) =>
        hub.accounts.some((account) => limitsNotice(account.usageLimits) === null),
      ),
    );
    const displayable = hasOwnWindows || needsUsageAccess || hasHubPool || hasHttpQuotas;
    const member = { provider, index, rank: rank(provider), displayable };

    if (needsUsageAccess || hasHttpQuotas || hasHubPool) {
      addToGroup(`instance:${provider.instanceId}`, member);
      continue;
    }

    const canDeduplicateByAccount =
      !isHubRouted &&
      provider.installed &&
      isProviderAvailable(provider) &&
      provider.auth.status !== "unauthenticated" &&
      provider.usageLimits?.unavailable?.reason !== "unsupported";
    const resolvedAccountKey = canDeduplicateByAccount
      ? resolveKey(nativeAccountReport(provider))
      : null;

    if (resolvedAccountKey !== null) {
      addToGroup(`account:${resolvedAccountKey}`, member);
      continue;
    }

    if (displayable) {
      addToGroup(`instance:${provider.instanceId}`, member);
    }
  }

  return [...groups.values()]
    .filter((group) => group.members.some((member) => member.displayable))
    .map((group) => {
      const orderedByPriority = [...group.members].sort(
        (left, right) => left.rank - right.rank || left.index - right.index,
      );
      const bestSnapshot = [...group.members].sort((left, right) => {
        const leftQuality = usageSnapshotQuality(left.provider);
        const rightQuality = usageSnapshotQuality(right.provider);
        return (
          rightQuality.tier - leftQuality.tier ||
          rightQuality.checkedAt - leftQuality.checkedAt ||
          left.rank - right.rank ||
          left.index - right.index
        );
      })[0]!;
      const primary = orderedByPriority[0]!;
      const coveredProviders = orderedByPriority.map((member) => member.provider);
      const email =
        primary.provider.auth.email?.trim() ||
        bestSnapshot.provider.auth.email?.trim() ||
        coveredProviders.find((candidate) => candidate.auth.email?.trim())?.auth.email?.trim() ||
        undefined;
      const model = coveredProviders.some((candidate) => candidate.instanceId === selected)
        ? selectedModel
        : (coveredProviders
            .map((candidate) => workers.get(candidate.instanceId))
            .find((candidate) => candidate !== undefined) ?? null);
      return {
        rank: primary.rank,
        firstIndex: Math.min(...group.members.map((member) => member.index)),
        entry: {
          key: group.key,
          provider: bestSnapshot.provider,
          primaryProvider: primary.provider,
          coveredProviders,
          email,
          instanceLabel: formatCoveredInstancesLabel(coveredProviders),
          model,
        } satisfies UsageLimitInstanceEntry,
      };
    })
    .sort((left, right) => left.rank - right.rank || left.firstIndex - right.firstIndex)
    .map(({ entry }) => entry);
}

export function resolveThreadHttpQuotas(
  providerInstanceId: ProviderInstanceId | null,
  sources: UsageLimitSourceSnapshots,
) {
  if (providerInstanceId === null) return [];
  return sources.flatMap((source) =>
    source.kind === "http"
      ? (source.quotaAccounts ?? []).flatMap((account) =>
          account.providerInstanceId === providerInstanceId
            ? account.windows.map((window) => ({
                key: JSON.stringify([source.id, account.id, window.id]),
                accountLabel: account.label,
                window,
              }))
            : [],
        )
      : [],
  );
}

export function nextPoolReset(window: LimitPoolWindow, now: number) {
  const pooled = window.members.length > 1;
  return (
    window.resets.find((reset) => reset.at > now && (!pooled || reset.restoresPercent > 0)) ?? null
  );
}

function hubPool(
  driver: ServerProvider["driver"],
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const routes = hubRoutes(sources, driver, model);
  const routed = sources.map((source) => ({
    ...source,
    accounts: source.accounts.filter(routes),
  }));
  const readable = routed
    .flatMap((source) => source.accounts)
    .filter((account) => limitsNotice(account.usageLimits) === null);
  if (readable.length === 0) return null;
  // A signed-in login joins the pool only as a fresher reading of an account the hub routes to.
  const signedIn = providers.filter((provider) =>
    readable.some(
      (account) =>
        account.driver === provider.driver &&
        account.workspaceId === provider.auth.workspaceId &&
        account.email !== undefined &&
        account.email.toLowerCase() === provider.auth.email?.toLowerCase(),
    ),
  );
  const presentations = new Map([
    [
      CARD_ENVIRONMENT,
      {
        entry: { target: { label: "" } },
        serverConfig: { providers: signedIn, usageLimitSources: routed },
      },
    ],
  ]);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  return pools.length > 0 ? { kind: "pool", windows: pools.flatMap(displayLimitWindows) } : null;
}

export function poolSources(window: Pick<LimitPoolWindow, "members">) {
  const hubs = window.members.flatMap(({ account }) =>
    account.environments.length === 0 && account.sourceLabel ? [account.sourceLabel] : [],
  );
  const signedIn = window.members.some(({ account }) => account.environments.length > 0);
  return { hubs: [...new Set(hubs)], signedIn };
}
