import {
  EnvironmentId,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
  type UsageLimitSourceSnapshot,
  type UsageLimitSourceSnapshots,
  type UsageLimitsReport,
} from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  type LimitPace,
  type LimitPoolWindow,
  type LimitPresentations,
  remainingPercent,
  resetCountdown,
} from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { mSource, msg } from "gt-react";

import { type MessageResolver } from "../../i18n/messages";
import { providerClients } from "../settings/providerDriverMeta";
import { composerVisibleUsageWindows, formatShortWindowLabel } from "./ComposerStatusMetrics.logic";

export type PopoverWindowTone = "error" | "warning" | "default";

export type WindowPaceBadge =
  | { readonly kind: "exhausted"; readonly emphasis: "error" }
  | { readonly kind: "critical"; readonly emphasis: "error" }
  | { readonly kind: "ahead"; readonly emphasis: "warning" }
  | { readonly kind: "under"; readonly emphasis: "calm" };

export interface WindowDeficitRange {
  readonly leftPercent: number;
  readonly widthPercent: number;
  readonly tone: "error" | "warning";
}

export interface WindowBarPresentation {
  readonly tone: PopoverWindowTone;
  readonly paceBadge: WindowPaceBadge | null;
  readonly deficitRange: WindowDeficitRange | null;
}

export interface PopoverAccountShortMetric {
  readonly key: string;
  readonly shortLabel: string;
  readonly remainingPercent: number;
  readonly tone: PopoverWindowTone;
}

export interface PopoverAccountSummary {
  readonly id: string;
  readonly label: string;
  readonly isEmail: boolean;
  readonly plan: string | undefined;
  readonly shortMetrics: readonly PopoverAccountShortMetric[];
  readonly notice: string | null;
  readonly availableResetCredits: number;
}

export interface PopoverPooledWindowEntry {
  readonly key: string;
  readonly driver: ServerProvider["driver"];
  readonly accentColor: string | undefined;
  readonly window: LimitPoolWindow;
}

export type ComposerUsagePopoverModel =
  | {
      readonly kind: "single";
      readonly account: UsageLimitsReport["accounts"][number];
      readonly label: string;
      readonly isEmail: boolean;
      readonly notice: string | null;
    }
  | {
      readonly kind: "multi";
      readonly pooledWindows: readonly PopoverPooledWindowEntry[];
      readonly accountSummaries: readonly PopoverAccountSummary[];
      readonly totalResetCredits: number;
      readonly firstCreditAccountId: string | null;
    }
  | {
      readonly kind: "empty";
    };

const SYNTHETIC_POOL_ENVIRONMENT = EnvironmentId.make("composer-usage-limits");

function windowTone(remaining: number): PopoverWindowTone {
  if (remaining <= 10) return "error";
  if (remaining <= 25) return "warning";
  return "default";
}

export function resolveWindowBarPresentation(
  remaining: number,
  timeLeft: number | null,
  pace: LimitPace | null,
): WindowBarPresentation {
  const tone = windowTone(remaining);
  let paceBadge: WindowPaceBadge | null = null;
  if (remaining === 0) {
    paceBadge = { kind: "exhausted", emphasis: "error" };
  } else if (remaining <= 10) {
    paceBadge = { kind: "critical", emphasis: "error" };
  } else if (pace === "ahead") {
    paceBadge = { kind: "ahead", emphasis: "warning" };
  } else if (pace === "under") {
    paceBadge = { kind: "under", emphasis: "calm" };
  }

  const deficitWidth = timeLeft !== null ? timeLeft - remaining : 0;
  const deficitRange: WindowDeficitRange | null =
    timeLeft !== null && deficitWidth >= 4 && (pace === "ahead" || remaining <= 25)
      ? {
          leftPercent: remaining,
          widthPercent: deficitWidth,
          tone: remaining <= 10 ? "error" : "warning",
        }
      : null;

  return { tone, paceBadge, deficitRange };
}

export function formatCompactResetDuration(
  window: ServerProviderUsageWindow,
  now: number,
  resolve: MessageResolver = mSource,
): string | null {
  const countdown = resetCountdown(window, now);
  if (countdown === null) return null;
  if (countdown.kind === "now") {
    return resolve(msg({ context: "compact reset countdown meaning right now" })`now`);
  }
  if (countdown.kind === "momentarily") {
    return resolve(msg({ context: "compact reset countdown under one minute" })`<1m`);
  }
  return formatDuration(countdown.ms, resolve);
}

function formatUsageAccountLabel(account: UsageLimitsReport["accounts"][number]): string {
  if (!account.instanceId) return account.label;
  const driver = providerClients.get(account.driver)?.label ?? String(account.driver);
  const instance =
    account.displayName?.trim() ||
    (String(account.instanceId) !== String(account.driver) ? String(account.instanceId) : "");
  return instance && instance.toLowerCase() !== driver.toLowerCase()
    ? `${driver} · ${instance}`
    : driver;
}

export function resolveSummaryAccountLabel(account: UsageLimitsReport["accounts"][number]): string {
  const driver = providerClients.get(account.driver)?.label ?? String(account.driver);
  const displayName = account.displayName?.trim();
  if (displayName && displayName.toLowerCase() !== driver.toLowerCase()) {
    return displayName;
  }
  const email = account.email?.trim();
  if (email) return email;
  if (!account.instanceId) return account.label;
  if (String(account.instanceId) !== String(account.driver)) {
    return String(account.instanceId);
  }
  return driver;
}

function buildPooledWindows(
  report: UsageLimitsReport,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
  resolve: MessageResolver,
): readonly PopoverPooledWindowEntry[] {
  const readableAccounts = report.accounts.filter(
    (account) => limitsNotice(account.limits, resolve) === null,
  );
  if (readableAccounts.length === 0) return [];

  const drivers = new Set(readableAccounts.map((account) => account.driver));
  const poolProviders: ServerProvider[] = [];
  const sourceAccountsBySourceKey = new Map<
    string,
    { readonly source: UsageLimitSourceSnapshot; readonly accounts: UsageLimitSourceAccount[] }
  >();

  for (const account of readableAccounts) {
    if (account.instanceId) {
      const matched = providers.find((entry) => entry.instanceId === account.instanceId);
      poolProviders.push({
        ...(matched ?? {
          instanceId: account.instanceId,
          driver: account.driver,
          version: null,
          status: "ready",
          models: [],
          slashCommands: [],
          skills: [],
        }),
        enabled: true,
        installed: true,
        availability: undefined,
        checkedAt: account.limits.checkedAt,
        displayName: account.displayName ?? matched?.displayName,
        accentColor: account.accentColor ?? matched?.accentColor,
        auth: matched?.auth ?? {
          status: "authenticated",
          type: "subscription",
          ...(account.email ? { email: account.email } : {}),
          ...(account.plan ? { label: account.plan } : {}),
        },
        usageLimits: account.limits,
      });
      continue;
    }

    const matchedSource = sources.find((source) =>
      source.accounts.some((entry) => `${source.id}:${entry.id}` === account.id),
    );
    const matchedSourceAccount = matchedSource?.accounts.find(
      (entry) => `${matchedSource.id}:${entry.id}` === account.id,
    );
    const sourceKey = matchedSource ? String(matchedSource.id) : "__composer_hub__";
    const bucket = sourceAccountsBySourceKey.get(sourceKey) ?? {
      source: matchedSource ?? {
        id: sourceKey as UsageLimitSourceSnapshot["id"],
        kind: "cliproxy",
        // oxlint-disable-next-line t3code/no-untranslated-copy -- product name
        label: account.sourceLabel ?? "CLI Proxy",
        checkedAt: account.limits.checkedAt,
        accounts: [],
      },
      accounts: [],
    };
    bucket.accounts.push({
      ...(matchedSourceAccount ?? {
        id: account.id,
        driver: account.driver,
        ...(account.email ? { email: account.email } : {}),
        ...(account.plan ? { plan: account.plan } : {}),
      }),
      usageLimits: account.limits,
    });
    sourceAccountsBySourceKey.set(sourceKey, bucket);
  }

  const poolSources: UsageLimitSourceSnapshot[] = [...sourceAccountsBySourceKey.values()].map(
    ({ source, accounts }) => ({
      ...source,
      accounts,
    }),
  );

  const presentations: LimitPresentations = new Map([
    [
      SYNTHETIC_POOL_ENVIRONMENT,
      {
        entry: { target: { label: "" } },
        serverConfig: {
          providers: poolProviders,
          usageLimitSources: poolSources,
        },
      },
    ],
  ]);

  const limitAccounts = collectLimitAccounts(presentations);
  const pools = collectLimitPools(limitAccounts, now).filter((pool) => drivers.has(pool.driver));

  return pools.flatMap((pool) =>
    displayLimitWindows(pool).map((window) => ({
      key: `${pool.driver}:${window.kind}:${window.id}`,
      driver: pool.driver,
      accentColor: pool.accounts[0]?.accentColor,
      window,
    })),
  );
}

export function resolveComposerUsagePopoverModel(input: {
  readonly report: UsageLimitsReport;
  readonly model?: string | null | undefined;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly now: number;
  readonly resolve?: MessageResolver;
}): ComposerUsagePopoverModel {
  const { report, providers, sources, now } = input;
  const resolve = input.resolve ?? mSource;
  const [first] = report.accounts;
  if (!first) return { kind: "empty" };

  if (report.accounts.length === 1) {
    const label = formatUsageAccountLabel(first);
    return {
      kind: "single",
      account: first,
      label,
      isEmail: label.includes("@"),
      notice: limitsNotice(first.limits, resolve),
    };
  }

  const pooledWindows = buildPooledWindows(report, providers, sources, now, resolve);
  let totalResetCredits = 0;
  let firstCreditAccountId: string | null = null;

  const accountSummaries: PopoverAccountSummary[] = report.accounts.map((account) => {
    const availableResetCredits = account.limits.resetCredits?.availableCount ?? 0;
    if (availableResetCredits > 0) {
      totalResetCredits += availableResetCredits;
      firstCreditAccountId ??= account.id;
    }
    const label = resolveSummaryAccountLabel(account);
    const notice = limitsNotice(account.limits, resolve);
    const shortMetrics: PopoverAccountShortMetric[] =
      notice !== null
        ? []
        : composerVisibleUsageWindows(account.limits.windows, input.model ?? null)
            .slice(0, 2)
            .map((window) => {
              const left = remainingPercent(window);
              return {
                key: window.id,
                shortLabel: formatShortWindowLabel(
                  window.kind,
                  window.label,
                  window.windowDurationMins,
                  resolve,
                ),
                remainingPercent: left,
                tone: windowTone(left),
              };
            });

    return {
      id: account.id,
      label,
      isEmail: label.includes("@"),
      plan: account.plan,
      shortMetrics,
      notice,
      availableResetCredits,
    };
  });

  return {
    kind: "multi",
    pooledWindows,
    accountSummaries,
    totalResetCredits,
    firstCreditAccountId,
  };
}
