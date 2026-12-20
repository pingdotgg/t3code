import {
  ProviderDriverKind,
  type EnvironmentId,
  type ServerProvider,
  type ServerProviderUsageWindow as UsageWindow,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  type LimitAccount,
  type LimitPresentations,
  paceRemainingPercent,
  remainingPercent,
  resetCountdown,
} from "@t3tools/shared/usageLimits";

type HttpQuotaAccount = NonNullable<UsageLimitSourceSnapshot["quotaAccounts"]>[number];
type Period = "session" | "weekly";

function rank(window: UsageWindow, period: Period) {
  if (window.modelIds?.length || window.providerIds?.length || window.id.startsWith("seven_day_"))
    return 0;
  const duration = window.windowDurationMins;
  const expected = period === "session" ? 300 : 10080;
  const named =
    window.id === period || window.id === (period === "session" ? "five_hour" : "seven_day");
  // Codex primary and secondary are slots. Their kind can change with the plan.
  if (window.kind !== period && window.kind !== "other") return 0;
  if (window.kind === "other" && !named && duration !== expected) return 0;
  if (duration !== undefined && duration > 0 && duration !== expected) return 0;
  if (named) return 4;
  if (window.kind === period && (window.id === "primary" || window.id === "secondary")) return 3;
  return window.kind === period ? 2 : 1;
}

export function selectLimitWindow(windows: readonly UsageWindow[], period: Period) {
  let best = 0;
  let selected: UsageWindow | null = null;
  for (const window of windows) {
    const score = rank(window, period);
    if (!score || score < best) continue;
    selected = score === best ? null : window;
    best = score;
  }
  if (
    !selected ||
    !Number.isFinite(selected.usedPercent) ||
    selected.usedPercent < 0 ||
    selected.usedPercent > 100
  )
    return null;
  return selected;
}

export function windowReading(window: UsageWindow | null, now: number) {
  const resetting = window !== null && resetCountdown(window, now)?.kind === "now";
  return {
    window,
    remaining: window ? remainingPercent(window) : null,
    resetting,
    pace:
      window && !resetting && Number.isFinite(window.windowDurationMins)
        ? paceRemainingPercent(window, now)
        : null,
  };
}

export type WindowReading = ReturnType<typeof windowReading>;

export interface SidebarLimitAccount extends LimitAccount {
  readonly iconUrl?: string | undefined;
}

export interface SidebarAccount {
  readonly account: SidebarLimitAccount;
  readonly session: UsageWindow | null;
  readonly weekly: UsageWindow | null;
  readonly sessionLabel?: string | null | undefined;
  readonly weeklyLabel?: string | null | undefined;
}

const httpQuotaDriver = ProviderDriverKind.make("httpQuota");
const quotaKindOrder: Record<UsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

function resolveQuotaProvider(
  quota: HttpQuotaAccount,
  source: UsageLimitSourceSnapshot,
  providers: readonly ServerProvider[],
) {
  if (quota.providerInstanceId) {
    return providers.find((provider) => provider.instanceId === quota.providerInstanceId);
  }
  const labels = new Set([quota.label, source.label].map((label) => label.trim().toLowerCase()));
  const matches = providers.filter((provider) =>
    labels.has(provider.displayName?.trim().toLowerCase() ?? ""),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export function sidebarAccounts(presentations: LimitPresentations): readonly SidebarAccount[] {
  const available = new Map<EnvironmentId, NonNullable<ReturnType<LimitPresentations["get"]>>>();
  const providers: ServerProvider[] = [];
  for (const [id, presentation] of presentations) {
    const config = presentation.serverConfig;
    if (!config) continue;
    providers.push(...config.providers);
    const availableProviders = config.providers.filter(
      (provider) =>
        provider.auth.status !== "unauthenticated" && !provider.usageLimits?.needsUsageAccess,
    );
    available.set(id, {
      ...presentation,
      serverConfig: { ...config, providers: availableProviders },
    });
  }
  const native = collectLimitAccounts(available).flatMap((account) => {
    const session = selectLimitWindow(account.limits.windows, "session");
    const weekly = selectLimitWindow(account.limits.windows, "weekly");
    return session || weekly ? [{ account, session, weekly }] : [];
  });
  const quota = collectHttpQuotaSources(available).flatMap((source) => {
    const seen = new Set<string>();
    return (source.quotaAccounts ?? []).flatMap((account): SidebarAccount[] => {
      if (seen.has(account.id)) return [];
      seen.add(account.id);
      const windows = [...account.windows]
        .filter(
          (window) =>
            Number.isFinite(window.usedPercent) &&
            window.usedPercent >= 0 &&
            window.usedPercent <= 100,
        )
        .sort((left, right) => quotaKindOrder[left.kind] - quotaKindOrder[right.kind]);
      const session = windows[0] ?? null;
      const weekly = windows[1] ?? null;
      if (!session) return [];
      const provider = resolveQuotaProvider(account, source, providers);
      return [
        {
          account: {
            key: `${source.key}:${account.id}`,
            driver: provider?.driver ?? httpQuotaDriver,
            displayName: account.label,
            email: undefined,
            plan: undefined,
            accentColor: provider?.accentColor,
            iconUrl: provider?.iconUrl,
            environments: [],
            sourceLabel:
              source.label.trim().toLowerCase() === account.label.trim().toLowerCase()
                ? null
                : source.label,
            redeem: null,
            // Keep the source's array identity so the refresh atom can preserve connection state.
            limits: { checkedAt: source.checkedAt, windows: account.windows },
          },
          session,
          weekly,
          sessionLabel: session.label,
          weeklyLabel: weekly?.label ?? null,
        },
      ];
    });
  });
  return [...native, ...quota].sort((left, right) => {
    const leftLabel = left.account.displayName ?? left.account.driver;
    const rightLabel = right.account.displayName ?? right.account.driver;
    return (
      leftLabel.localeCompare(rightLabel) ||
      left.account.driver.localeCompare(right.account.driver) ||
      left.account.key.localeCompare(right.account.key)
    );
  });
}

export const USAGE_STALE_AFTER_MS = 10 * 60_000;

export function isStaleUsage(checkedAt: string, connected: boolean, now: number) {
  const checked = Date.parse(checkedAt);
  return !connected || !Number.isFinite(checked) || now - checked >= USAGE_STALE_AFTER_MS;
}
