import {
  CHATGPT_USAGE_URL,
  collectDisplayQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  type LimitPool,
  type LimitPoolMember,
  type LimitPoolWindow,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type {
  QuotaTokenEfficiency,
  QuotaTokenEfficiencyComparison,
  UsageDay,
  UsageQuotaCycle,
  UsageQuotaHistory,
  UsageQuotaWindowEfficiency,
} from "@t3tools/contracts/usage";
import { computeMetricDelta, formatUsageDayInTimeZone } from "@t3tools/shared/usageCompare";
import { formatDayShort } from "@t3tools/shared/usageFormat";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  formatDuration,
  formatResetsIn,
} from "@t3tools/shared/usageLimitsCopy";
import {
  compareQuotaTokenEfficiency,
  selectWindowTokenEfficiencies,
} from "@t3tools/shared/usageQuotaEfficiency";
import type { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { T, useGT, useLocale, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  HistoryIcon,
  InfoIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import { UsageDeltaBadge } from "~/fork/usage/UsageCompareBar";
import {
  CycleEfficiencySparkline,
  QuotaTokenEfficiencyComparisonReadout,
  QuotaTokenEfficiencyReadout,
  WindowTokenEfficiencyLoading,
  formatCompactPercent,
} from "~/fork/usage/UsageQuotaEfficiencyDisplay";
import { QuotaYieldPanels, type QuotaScopeTarget } from "~/fork/usage/UsageQuotaYield";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { ensureLocalApi } from "../../localApi";
import { useLimitHistory } from "../../state/limitHistory";
import { useUsageQuotaHistory, type EnvironmentQuotaHistoryStatus } from "../../state/usage";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { UsageMeter } from "../chat/UsageMeter";
import { OpenAI } from "../Icons";
import { Alert, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  AccountChip,
  accountInitials,
  ActiveSegmentPopover,
  type LimitPresentations,
  SegmentPopoverContext,
  type SegmentPayload,
} from "./UsageLimitAccount";
import { LIMIT_VIEW_BACK_MS, SimpleLimitPool, UsageLimitPool } from "./UsageLimitPool";
import { DEFAULT_LIMITS_VIEW, type UsageLimitsView } from "./usagePagePreferences";
import { PROVIDER_PRESENTATION, REPORTING_PRESENTATION } from "./usageProviders";
import type { LimitUsage } from "./useLimitUsage";

export { AccountChip, accountInitials };

type ExternalUsageLink = ReturnType<typeof collectExternalUsageLinks>[number];

interface AccountCycleSeries {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly scopeTargetKey: string;
  readonly windowId: string;
  readonly accountLabel: string;
  readonly environmentLabel: string;
  readonly accountScopeKey: string | null;
  readonly trackingSince: string | null;
  readonly hasPriorEpochs: boolean;
  readonly cycles: readonly UsageQuotaCycle[];
  readonly liveWindowEfficiency: UsageQuotaWindowEfficiency | null;
}

function resolveMemberQuotaTargets({
  account,
  window,
}: LimitPoolMember): readonly QuotaScopeTarget[] {
  return (account.historySources ?? []).map((source) => ({
    ...source,
    driver: account.driver,
    accountKey: account.key,
    accountLabel: account.email ?? account.displayName ?? String(account.driver),
    windowId: window.id,
    windowLabel: window.label,
    windowKind: window.kind,
  }));
}

function resolveAccountCycleSeries(
  targets: readonly QuotaScopeTarget[],
  quotaHistoryByEnvironment: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>,
): readonly AccountCycleSeries[] {
  const series: AccountCycleSeries[] = [];
  for (const target of targets) {
    const history = quotaHistoryByEnvironment.get(target.environmentId)?.history ?? null;
    if (history === null) continue;
    const scopeInfo = history.scopes.find(
      (candidate) => candidate.scopeTargetKey === target.scopeTargetKey,
    );
    const matchingCycles = history.cycles.filter(
      (cycle) =>
        cycle.scopeTargetKey === target.scopeTargetKey && cycle.windowId === target.windowId,
    );
    const activeEpoch = scopeInfo?.epochId ?? matchingCycles[0]?.accountScopeKey ?? null;
    const activeCycles =
      activeEpoch === null
        ? []
        : matchingCycles.filter((cycle) => cycle.accountScopeKey === activeEpoch);
    const hasPriorEpochs =
      activeEpoch !== null && matchingCycles.some((cycle) => cycle.accountScopeKey !== activeEpoch);
    const liveWindowEfficiency =
      history.windowEfficiencies?.find(
        (item) =>
          item.scopeTargetKey === target.scopeTargetKey &&
          item.windowId === target.windowId &&
          (activeEpoch === null ||
            item.accountScopeKey === null ||
            item.accountScopeKey === activeEpoch),
      ) ?? null;
    series.push({
      key: `${target.environmentId}:${target.scopeTargetKey}:${activeEpoch ?? "none"}:${target.windowId}`,
      environmentId: target.environmentId,
      scopeTargetKey: target.scopeTargetKey,
      windowId: target.windowId,
      accountLabel: target.accountLabel,
      environmentLabel: target.environmentLabel,
      accountScopeKey: activeEpoch,
      trackingSince: scopeInfo?.trackingSince ?? null,
      hasPriorEpochs,
      cycles: activeCycles,
      liveWindowEfficiency,
    });
  }
  return series;
}

function getClientTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function fallbackWindowEfficiency(
  window: LimitPoolWindow | ServerProviderUsageWindow,
): QuotaTokenEfficiency {
  const hasKnownBounds =
    "columns" in window
      ? window.members.some(
          (member) =>
            typeof member.window.resetsAt === "string" &&
            member.window.resetsAt.length > 0 &&
            typeof member.window.windowDurationMins === "number" &&
            member.window.windowDurationMins > 0,
        )
      : typeof window.resetsAt === "string" &&
        window.resetsAt.length > 0 &&
        typeof window.windowDurationMins === "number" &&
        window.windowDurationMins > 0;
  if (window.usedPercent < 1) {
    return { kind: "unavailable", reason: "below_min_percent" };
  }
  if (!hasKnownBounds) {
    return { kind: "unavailable", reason: "window_unknown" };
  }
  return { kind: "unavailable", reason: "tokens_missing" };
}

function resolveWindowCardComparison(
  match: ReturnType<typeof selectWindowTokenEfficiencies>[number],
  history: UsageQuotaHistory | null,
): QuotaTokenEfficiencyComparison | null {
  const rawComparison =
    match.entry.comparison ??
    (() => {
      const activeEpoch =
        history?.scopes.find((scope) => scope.scopeTargetKey === match.scopeTargetKey)?.epochId ??
        match.entry.accountScopeKey;
      const prevCycle = history?.cycles.find(
        (cycle) =>
          cycle.scopeTargetKey === match.scopeTargetKey &&
          cycle.windowId === match.windowId &&
          cycle.closedAt !== null &&
          (activeEpoch === null || cycle.accountScopeKey === activeEpoch),
      );
      if (prevCycle === undefined && match.entry.tokenEfficiency.kind === "unavailable") {
        return null;
      }
      return compareQuotaTokenEfficiency(
        match.entry.tokenEfficiency,
        prevCycle?.tokenEfficiency ?? null,
        {
          partial: true,
          currentContext: {
            scopeTargetKey: match.entry.scopeTargetKey,
            ...(activeEpoch == null ? {} : { accountScopeKey: activeEpoch }),
            driver: match.entry.driver,
            windowId: match.entry.windowId,
          },
          ...(prevCycle === undefined
            ? {}
            : {
                previousContext: prevCycle,
                previousClosed: prevCycle.closedAt !== null,
                previousCompleteness: prevCycle.completeness,
              }),
        },
      );
    })();
  if (rawComparison === null) return null;
  if (
    match.entry.tokenEfficiency.kind === "unavailable" &&
    rawComparison.kind === "not_comparable" &&
    (rawComparison.reason === match.entry.tokenEfficiency.reason ||
      rawComparison.reason === "no_previous_cycle")
  ) {
    return null;
  }
  return rawComparison;
}

function resolveCycleEfficiency(
  cycle: UsageQuotaCycle,
  liveWindowEfficiency: UsageQuotaWindowEfficiency | null,
): QuotaTokenEfficiency | null {
  if (cycle.closedAt === null) {
    const candidate = cycle.tokenEfficiency ?? liveWindowEfficiency?.tokenEfficiency ?? null;
    if (candidate === null) return null;
    if (candidate.kind === "unavailable" && candidate.reason === "incomplete_history") {
      return { kind: "unavailable", reason: "tokens_missing" };
    }
    return candidate;
  }
  return (
    cycle.tokenEfficiency ?? {
      kind: "unavailable",
      reason: cycle.completeness !== "complete" ? "incomplete_history" : "tokens_missing",
    }
  );
}

function resolveCycleComparison(
  cycle: UsageQuotaCycle,
  prevClosedCycle: UsageQuotaCycle | undefined,
  cycleEfficiency: QuotaTokenEfficiency | null,
): QuotaTokenEfficiencyComparison | null {
  if (cycle.comparison !== undefined) {
    return cycle.comparison;
  }
  if (cycleEfficiency === null) return null;
  if (cycleEfficiency.kind === "unavailable" && prevClosedCycle === undefined) {
    return null;
  }
  const prevEfficiency = prevClosedCycle ? resolveCycleEfficiency(prevClosedCycle, null) : null;
  return compareQuotaTokenEfficiency(cycleEfficiency, prevEfficiency, {
    partial: cycle.closedAt === null,
    currentContext: cycle,
    ...(prevClosedCycle === undefined
      ? {}
      : {
          previousContext: prevClosedCycle,
          previousClosed: prevClosedCycle.closedAt !== null,
          previousCompleteness: prevClosedCycle.completeness,
        }),
  });
}

function targetKey(
  target: Pick<QuotaScopeTarget, "environmentId" | "scopeTargetKey" | "windowId">,
) {
  return `${target.environmentId}\0${target.scopeTargetKey}\0${target.windowId}`;
}

function WindowTokenEfficiencySection({
  window,
  targets,
  quotaHistoryByEnvironment,
  label,
}: {
  readonly window: LimitPoolWindow | ServerProviderUsageWindow;
  readonly targets: readonly QuotaScopeTarget[];
  readonly quotaHistoryByEnvironment: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>;
  readonly label?: string | undefined;
}) {
  const resolved = selectWindowTokenEfficiencies(targets, quotaHistoryByEnvironment);
  const isTrackedWindow = window.kind === "session" || window.kind === "weekly";
  const hasAnyStatus = targets.some((target) =>
    quotaHistoryByEnvironment.has(target.environmentId),
  );
  if (targets.length === 0 || !hasAnyStatus || (!isTrackedWindow && resolved.length === 0)) {
    return null;
  }
  const resolvedByKey = new Map(resolved.map((item) => [targetKey(item), item]));
  const fallback = fallbackWindowEfficiency(window);
  const distinctEnvs = new Set(targets.map((target) => target.environmentId)).size > 1;
  return (
    <div data-slot="quota-efficiency" className="flex flex-col gap-1.5">
      {label ? <span className="text-2xs font-medium text-muted-foreground">{label}</span> : null}
      {targets.map((target) => {
        const key = targetKey(target);
        const match = resolvedByKey.get(key);
        const status = quotaHistoryByEnvironment.get(target.environmentId);
        const accountLabel = targets.length > 1 ? target.accountLabel : undefined;
        const environmentLabel = distinctEnvs ? target.environmentLabel : undefined;
        if (!match && !isTrackedWindow) return null;
        const cardComparison = match
          ? resolveWindowCardComparison(match, status?.history ?? null)
          : null;
        return match ? (
          <div key={key} className="flex flex-col gap-1">
            <QuotaTokenEfficiencyReadout
              efficiency={match.entry.tokenEfficiency}
              accountLabel={accountLabel}
              environmentLabel={environmentLabel}
              isSoFar={match.entry.tokenEfficiency.kind === "estimate"}
              provider={match.entry.driver}
              plan={match.entry.plan}
              windowKind={match.entry.windowKind}
              windowDurationMins={match.entry.windowDurationMins}
            />
            {cardComparison ? (
              <QuotaTokenEfficiencyComparisonReadout comparison={cardComparison} />
            ) : null}
          </div>
        ) : status?.isPending ? (
          <WindowTokenEfficiencyLoading
            key={key}
            accountLabel={accountLabel}
            environmentLabel={environmentLabel}
          />
        ) : (
          <QuotaTokenEfficiencyReadout
            key={key}
            efficiency={fallback}
            accountLabel={accountLabel}
            environmentLabel={environmentLabel}
          />
        );
      })}
    </div>
  );
}

function previousClosedCycles(cycles: readonly UsageQuotaCycle[]) {
  const result: (UsageQuotaCycle | undefined)[] = [];
  result.length = cycles.length;
  let previous: UsageQuotaCycle | undefined;
  for (let index = cycles.length - 1; index >= 0; index--) {
    result[index] = previous;
    const cycle = cycles[index]!;
    if (cycle.closedAt !== null) previous = cycle;
  }
  return result;
}

function CycleHistoryDisclosure({
  targets,
  quotaHistoryByEnvironment,
  now,
  onViewTokensForCycle,
}: {
  readonly targets: readonly QuotaScopeTarget[];
  readonly quotaHistoryByEnvironment: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>;
  readonly now: number;
  readonly onViewTokensForCycle?:
    | ((range: { readonly sinceDay: UsageDay; readonly untilDay: UsageDay }) => void)
    | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const [open, setOpen] = useState(false);

  if (targets.length === 0) return null;

  const imported = targets[0]?.scopeTargetKey.startsWith("omp:");
  const series = resolveAccountCycleSeries(targets, quotaHistoryByEnvironment);
  const totalCycles = series.reduce((sum, entry) => sum + entry.cycles.length, 0);
  const anyPending = targets.some(
    (target) => quotaHistoryByEnvironment.get(target.environmentId)?.isPending === true,
  );
  const hasAnyStatus = targets.some((target) =>
    quotaHistoryByEnvironment.has(target.environmentId),
  );
  if (!hasAnyStatus) return null;
  const clientTimeZone = getClientTimeZone();

  return (
    <div className="border-t border-border/50 pt-2">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger
          render={<Button variant="ghost-muted" size="xs" className="w-full justify-start" />}
        >
          <HistoryIcon className="size-3.5" aria-hidden />
          <span>
            {imported ? `${REPORTING_PRESENTATION.omp.label} · ` : null}
            {gt`Cycle history`}
          </span>
          {totalCycles > 0 ? (
            <Badge variant="secondary" size="sm">
              <span className="tabular-nums">{totalCycles}</span>
            </Badge>
          ) : null}
          <ChevronDownIcon
            aria-hidden
            className={cn("ms-auto size-3.5 transition-transform", !open && "-rotate-90")}
          />
        </CollapsibleTrigger>

        <CollapsiblePanel>
          <div className="flex flex-col gap-3 pt-2.5">
            {series.length > 1 ? (
              <p className="text-2xs text-muted-foreground">
                {gt`Tracked per account window; never pooled across changing pool membership.`}
              </p>
            ) : null}

            {anyPending && totalCycles === 0 ? (
              <p className="text-xs text-muted-foreground">{gt`Loading cycle history…`}</p>
            ) : totalCycles === 0 ? (
              <p className="text-xs text-muted-foreground">
                {gt`No cycle history recorded yet. Tracking starts forward from now and cannot reconstruct earlier resets.`}
              </p>
            ) : (
              series.map((entry) => {
                const previous = previousClosedCycles(entry.cycles);
                return (
                  <div key={entry.key} className="flex flex-col gap-2">
                    {imported ||
                    series.length > 1 ||
                    entry.trackingSince ||
                    entry.hasPriorEpochs ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
                        <span className="font-medium text-foreground">
                          {entry.accountLabel}
                          {imported || targets.length > 1 ? ` · ${entry.environmentLabel}` : ""}
                        </span>
                        <span className="flex flex-wrap items-center gap-2">
                          {entry.trackingSince ? (
                            <span>
                              {gt`Tracking since ${{ date: formatDayShort(formatUsageDayInTimeZone(Date.parse(entry.trackingSince), clientTimeZone), locale) }}`}
                            </span>
                          ) : null}
                          {entry.hasPriorEpochs ? (
                            <span>{gt`Prior account session cycles excluded`}</span>
                          ) : null}
                        </span>
                      </div>
                    ) : null}

                    {entry.cycles.length > 0 &&
                    entry.cycles.every((cycle) => cycle.closedAt === null) ? (
                      <p className="text-2xs text-muted-foreground">
                        {gt`0 completed cycles yet; current cycle is open.`}
                      </p>
                    ) : null}

                    {!imported ? <CycleEfficiencySparkline cycles={entry.cycles} /> : null}

                    <div className="flex flex-col gap-1.5">
                      {entry.cycles.map((cycle, index) => {
                        const prevClosedCycle = previous[index];
                        const ppDelta =
                          prevClosedCycle !== undefined &&
                          prevClosedCycle.completeness === "complete" &&
                          prevClosedCycle.lastUsedPercent >= 1
                            ? computeMetricDelta(
                                cycle.lastUsedPercent,
                                prevClosedCycle.lastUsedPercent,
                                "percent",
                              )
                            : null;
                        const startDay = formatUsageDayInTimeZone(
                          Date.parse(cycle.startedAt),
                          clientTimeZone,
                        );
                        const endMs =
                          cycle.closedAt !== null
                            ? Date.parse(cycle.closedAt)
                            : Math.min(
                                now,
                                cycle.resetsAt !== null ? Date.parse(cycle.resetsAt) : now,
                              );
                        const endDay = formatUsageDayInTimeZone(
                          Math.max(Date.parse(cycle.startedAt), endMs),
                          clientTimeZone,
                        );
                        const rangeLabel =
                          cycle.closedAt === null
                            ? `${formatDayShort(startDay, locale)} – ${gt`Current`}`
                            : startDay === endDay
                              ? formatDayShort(startDay, locale)
                              : `${formatDayShort(startDay, locale)} – ${formatDayShort(endDay, locale)}`;

                        const observedLabel =
                          cycle.observationBadgeKind === "atReset"
                            ? gt`At reset`
                            : cycle.closedAt !== null &&
                                cycle.msBeforeReset !== null &&
                                cycle.msBeforeReset > 0
                              ? gt`Last observed: ${{ percent: formatCompactPercent(cycle.lastUsedPercent) }}% (${{ age: formatDuration(cycle.msBeforeReset, m) }} before reset)`
                              : (() => {
                                  const ageMs = Math.max(0, now - Date.parse(cycle.lastObservedAt));
                                  const age =
                                    ageMs < 60_000
                                      ? gt`just now`
                                      : gt`${{ age: formatDuration(ageMs, m) }} ago`;
                                  return gt`Last observed: ${{ percent: formatCompactPercent(cycle.lastUsedPercent) }}% (${{ age }})`;
                                })();

                        const cycleEfficiency = imported
                          ? null
                          : resolveCycleEfficiency(cycle, entry.liveWindowEfficiency);
                        const cycleComparison = resolveCycleComparison(
                          cycle,
                          prevClosedCycle,
                          cycleEfficiency,
                        );
                        const showCycleComparison =
                          cycleComparison !== null &&
                          !(
                            cycleEfficiency?.kind === "unavailable" &&
                            cycleComparison.kind === "not_comparable" &&
                            (cycleComparison.reason === cycleEfficiency.reason ||
                              (cycleComparison.reason === "no_previous_cycle" &&
                                prevClosedCycle === undefined))
                          );
                        const isClosedIncomplete =
                          cycle.closedAt !== null &&
                          (cycle.completeness !== "complete" ||
                            (cycleEfficiency?.kind === "unavailable" &&
                              cycleEfficiency.reason === "incomplete_history"));

                        return (
                          <div
                            key={cycle.id}
                            className="flex flex-col gap-1.5 rounded-md border border-border/50 bg-background/60 px-2.5 py-2 text-xs"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                              <div className="flex min-w-0 flex-wrap items-center gap-2">
                                <span className="font-medium text-foreground tabular-nums">
                                  {rangeLabel}
                                </span>
                                <Badge variant="outline" size="sm">
                                  {cycle.closedAt === null ? gt`Open` : gt`Closed`}
                                </Badge>
                                {cycle.closedAt === null ? (
                                  <Badge
                                    variant={
                                      cycle.completeness === "complete" ? "outline" : "warning"
                                    }
                                    size="sm"
                                  >
                                    {cycle.completeness === "complete" ? gt`So far` : gt`Partial`}
                                  </Badge>
                                ) : (
                                  <Badge
                                    variant={isClosedIncomplete ? "warning" : "secondary"}
                                    size="sm"
                                  >
                                    {isClosedIncomplete ? gt`Partial` : gt`Complete`}
                                  </Badge>
                                )}
                              </div>

                              <div className="flex flex-wrap items-center gap-2 tabular-nums">
                                <span className="font-medium text-foreground">
                                  {gt`${{ percent: formatCompactPercent(cycle.lastUsedPercent) }}% used`}
                                </span>
                                {ppDelta ? (
                                  <UsageDeltaBadge
                                    delta={ppDelta}
                                    metricLabel={cycle.windowLabel}
                                    compact
                                  />
                                ) : null}
                                <span className="text-2xs text-muted-foreground">
                                  {observedLabel}
                                </span>
                                {onViewTokensForCycle ? (
                                  <Button
                                    size="xs"
                                    variant="ghost-muted"
                                    onClick={() =>
                                      onViewTokensForCycle({
                                        sinceDay: startDay,
                                        untilDay: endDay,
                                      })
                                    }
                                  >
                                    <span>{gt`View tokens`}</span>
                                    <ArrowUpRightIcon className="size-3" aria-hidden />
                                  </Button>
                                ) : null}
                              </div>
                            </div>
                            {cycleEfficiency !== null ? (
                              <div className="flex flex-col gap-1 border-t border-border/40 pt-1.5">
                                <QuotaTokenEfficiencyReadout
                                  efficiency={cycleEfficiency}
                                  isSoFar={
                                    cycle.closedAt === null && cycleEfficiency.kind === "estimate"
                                  }
                                  provider={cycle.driver}
                                  plan={entry.liveWindowEfficiency?.plan}
                                  windowKind={cycle.windowKind}
                                  windowDurationMins={cycle.windowDurationMins}
                                />
                                {showCycleComparison ? (
                                  <QuotaTokenEfficiencyComparisonReadout
                                    comparison={cycleComparison}
                                  />
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })
            )}

            <div className="flex flex-col gap-0.5 rounded-md bg-muted/40 px-2.5 py-2 text-2xs text-muted-foreground">
              <span className="font-medium text-foreground">{gt`Capacity: Unavailable`}</span>
              {!imported ? (
                <span>
                  {gt`T3-recorded usage only: external traffic is excluded, and provider capacity cannot be inferred from percentage or token changes.`}
                </span>
              ) : null}
            </div>
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}

function PoolEfficiencyFooter({
  pool,
  quotaHistoryByEnvironment,
  now,
  onViewTokensForCycle,
}: {
  readonly pool: LimitPool;
  readonly quotaHistoryByEnvironment: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>;
  readonly now: number;
  readonly onViewTokensForCycle?:
    | ((range: { readonly sinceDay: UsageDay; readonly untilDay: UsageDay }) => void)
    | undefined;
}) {
  const windows = displayLimitWindows(pool).map((window) => ({
    window,
    targets: window.members.flatMap(resolveMemberQuotaTargets),
  }));
  const allTargets = windows.flatMap((entry) => entry.targets);
  const hasAnyStatus = allTargets.some((target) =>
    quotaHistoryByEnvironment.has(target.environmentId),
  );
  if (allTargets.length === 0 || !hasAnyStatus) return null;

  return (
    <div className="flex flex-col gap-2.5 border-t border-border/50 pt-3">
      <QuotaYieldPanels
        targets={allTargets}
        quotaHistoryByEnvironment={quotaHistoryByEnvironment}
      />
      {windows.map(({ window, targets }) => (
        <div key={`${window.kind}:${window.id}`} className="flex flex-col gap-2">
          <WindowTokenEfficiencySection
            window={window}
            targets={targets}
            quotaHistoryByEnvironment={quotaHistoryByEnvironment}
            label={windows.length > 1 ? window.label : undefined}
          />
          <CycleHistoryDisclosure
            targets={targets}
            quotaHistoryByEnvironment={quotaHistoryByEnvironment}
            now={now}
            onViewTokensForCycle={onViewTokensForCycle}
          />
        </div>
      ))}
    </div>
  );
}

function ExternalUsageMessage({ link }: { readonly link: ExternalUsageLink }) {
  return link.url === CHATGPT_USAGE_URL ? (
    <T>
      T3 Code cannot show limits for ChatGPT connections. View your usage in ChatGPT, or use a Codex
      CLI subscription login to see limits here.
    </T>
  ) : (
    (link.message ?? null)
  );
}

function ManageUsageButton({ link }: { readonly link: ExternalUsageLink }) {
  const gt = useGT();
  return (
    <Button
      variant="ghost-muted"
      size="xs"
      onClick={() => void ensureLocalApi().shell.openExternal(link.url)}
    >
      {gt`Manage usage`}
      <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
    </Button>
  );
}

/** A provider that already has limit bars keeps its external usage note behind an info button. */
function ExternalUsageInfo({ link }: { readonly link: ExternalUsageLink }) {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        render={<Button size="icon-micro" variant="ghost-muted" aria-label={link.label} />}
      >
        <InfoIcon className="size-3.5" />
      </PopoverTrigger>
      <PopoverPopup
        side="bottom"
        align="start"
        width="md"
        padding="compact"
        aria-label={link.label}
      >
        <div className="flex flex-col items-start gap-1.5 text-xs">
          <p className="text-foreground">
            <ExternalUsageMessage link={link} />
          </p>
          <p className="break-words text-muted-foreground">{link.accounts.join(", ")}</p>
          <span className="-ms-2">
            <ManageUsageButton link={link} />
          </span>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function QuotaSourceWindowRow({
  window,
  color,
  now,
  quotaTargets,
  quotaHistoryByEnvironment,
  onViewTokensForCycle,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly color: string;
  readonly now: number;
  readonly quotaTargets: readonly QuotaScopeTarget[];
  readonly quotaHistoryByEnvironment: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>;
  readonly onViewTokensForCycle?:
    | ((range: { readonly sinceDay: UsageDay; readonly untilDay: UsageDay }) => void)
    | undefined;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const timeLeft = paceRemainingPercent(window, now);
  const refillIn = formatResetsIn(window, now, m, "refill");
  const mark = timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed);

  return (
    <div className="flex flex-col gap-2.5 rounded-lg border border-border/60 p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <div className="flex items-baseline gap-2">
          <span className="text-sm font-medium text-foreground">{window.label}</span>
          <span className="text-sm font-semibold text-foreground tabular-nums">{displayed}%</span>
          <span className="text-xs text-muted-foreground">
            {showUsed ? (
              <T context="consumed usage percentage">used</T>
            ) : (
              <T context="remaining usage percentage">left</T>
            )}
          </span>
        </div>
        {refillIn ? (
          <span className="text-xs text-muted-foreground tabular-nums">{refillIn}</span>
        ) : null}
      </div>
      <div
        role="meter"
        aria-label={window.label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={remaining}
        aria-valuetext={
          timeLeft === null
            ? undefined
            : gt`${{ remaining }}% left · ${{ timeLeft }}% of the window left`
        }
        className="relative h-2.5 rounded-xs"
        style={{ color }}
      >
        <UsageMeter fill={displayed} mark={mark} track />
      </div>
      <WindowTokenEfficiencySection
        window={window}
        targets={quotaTargets}
        quotaHistoryByEnvironment={quotaHistoryByEnvironment}
      />
      <CycleHistoryDisclosure
        targets={quotaTargets}
        quotaHistoryByEnvironment={quotaHistoryByEnvironment}
        now={now}
        onViewTokensForCycle={onViewTokensForCycle}
      />
    </div>
  );
}

const NO_USAGE: LimitUsage = new Map();

export function UsageLimitsPooled({
  presentations,
  showOmpHistory = true,
  now,
  provider = null,
  usage = NO_USAGE,
  view = DEFAULT_LIMITS_VIEW,
  simple = true,
  quotaHistoryByEnvironment,
  onViewTokensForCycle,
}: {
  readonly presentations: LimitPresentations;
  readonly showOmpHistory?: boolean;
  readonly now: number;
  /** Leaves only this provider when set. */
  readonly provider?: LimitPool["driver"] | null;
  readonly usage?: LimitUsage;
  readonly view?: UsageLimitsView;
  /** What is left in a sentence and meters, without charts. */
  readonly simple?: boolean;
  readonly quotaHistoryByEnvironment?:
    | ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>
    | undefined;
  readonly onViewTokensForCycle?:
    | ((range: { readonly sinceDay: UsageDay; readonly untilDay: UsageDay }) => void)
    | undefined;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();
  const [segmentPopover] = useState(() => PopoverCreateHandle<SegmentPayload>());
  const segmentPopoverActions = useRef<PopoverPrimitive.Root.Actions | null>(null);
  const fallbackHistory = useUsageQuotaHistory(null, {
    includeSnapshots: false,
    comparisonTimeZone: quotaHistoryByEnvironment === undefined ? getClientTimeZone() : undefined,
    includeTokenEfficiency: true,
    enabled: quotaHistoryByEnvironment === undefined,
  });
  const resolvedQuotaHistory = quotaHistoryByEnvironment ?? fallbackHistory.byEnvironment;
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  // The picked provider can leave with its environment.
  const selected = pools.some(({ driver }) => driver === provider) ? provider : null;
  const historyOf = useLimitHistory();
  const isYoung = pools.some(({ accounts }) =>
    accounts.some(({ key, limits }) =>
      limits.windows.some(
        ({ id }) => (historyOf(key, id)[0]?.at ?? now) > now - LIMIT_VIEW_BACK_MS,
      ),
    ),
  );
  const quotaSources = collectDisplayQuotaSources(presentations);
  const notices = collectLimitNotices(presentations, m);
  const externalLinks = collectExternalUsageLinks(presentations, m);
  const importedTargets: QuotaScopeTarget[] = [];

  const sourceEnvironmentByKey = new Map<
    string,
    { readonly environmentId: EnvironmentId; readonly environmentLabel: string }
  >();
  for (const [environmentId, presentation] of presentations) {
    if (showOmpHistory) {
      const seen = new Set<string>();
      for (const cycle of resolvedQuotaHistory.get(environmentId)?.history?.cycles ?? []) {
        const { scopeTargetKey, windowId, driver, windowLabel } = cycle;
        if (!scopeTargetKey.startsWith(`omp:${driver}:`) || !windowId.startsWith("omp:")) continue;
        if (selected !== null && driver !== selected) continue;
        const key = `${scopeTargetKey}:${windowId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        importedTargets.push({
          environmentId,
          driver,
          windowKind: cycle.windowKind,
          windowLabel,
          accountKey: cycle.accountScopeKey,
          environmentLabel: presentation.entry.target.label,
          scopeTargetKey,
          windowId,
          accountLabel: `${driver} · ${scopeTargetKey.split(":")[2]?.slice(0, 8)} · ${windowLabel}`,
        });
      }
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (source.kind === "codexCli") {
        sourceEnvironmentByKey.set(`${environmentId}:${source.id}`, {
          environmentId,
          environmentLabel: presentation.entry.target.label,
        });
      }
    }
  }

  const unplacedLinks = externalLinks.filter(
    (link) => !pools.some((pool) => pool.driver === link.driver),
  );
  const shownPools = pools.filter(({ driver }) => selected === null || driver === selected);
  const asideOf = (pool: LimitPool) =>
    externalLinks
      .filter((link) => link.driver === pool.driver)
      .map((link) => <ExternalUsageInfo key={`${link.driver}:${link.url}`} link={link} />);

  return (
    <div className={cn("flex flex-col", simple ? "gap-6" : "gap-10")}>
      {pools.length === 0 &&
      notices.length === 0 &&
      externalLinks.length === 0 &&
      importedTargets.length === 0 &&
      quotaSources.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No provider on the selected environments reports subscription limits.</T>
        </p>
      ) : null}
      <SegmentPopoverContext value={segmentPopover}>
        {simple ? (
          shownPools.length > 0 ? (
            <div className="flex flex-col">
              {shownPools.map((pool) => (
                <SimpleLimitPool
                  key={pool.driver}
                  pool={pool}
                  usage={usage.get(pool.driver) ?? []}
                  now={now}
                  aside={asideOf(pool)}
                  footer={
                    <PoolEfficiencyFooter
                      pool={pool}
                      quotaHistoryByEnvironment={resolvedQuotaHistory}
                      now={now}
                      onViewTokensForCycle={onViewTokensForCycle}
                    />
                  }
                />
              ))}
            </div>
          ) : null
        ) : pools.length > 0 ? (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-8">
              {shownPools.map((pool) => (
                <UsageLimitPool
                  key={pool.driver}
                  pool={pool}
                  view={view}
                  usage={usage.get(pool.driver) ?? []}
                  now={now}
                  aside={asideOf(pool)}
                  footer={
                    <PoolEfficiencyFooter
                      pool={pool}
                      quotaHistoryByEnvironment={resolvedQuotaHistory}
                      now={now}
                      onViewTokensForCycle={onViewTokensForCycle}
                    />
                  }
                />
              ))}
            </div>
            {isYoung ? (
              <p className="text-xs text-muted-foreground">
                <T>
                  Providers only report what is left now. Faded lines are estimated from your recent
                  activity, until enough readings are recorded here.
                </T>
              </p>
            ) : null}
          </div>
        ) : null}
      </SegmentPopoverContext>
      <CycleHistoryDisclosure
        targets={importedTargets}
        quotaHistoryByEnvironment={resolvedQuotaHistory}
        now={now}
      />
      <Popover handle={segmentPopover} actionsRef={segmentPopoverActions}>
        {({ payload }) =>
          payload ? (
            <ActiveSegmentPopover
              handle={segmentPopover}
              actions={segmentPopoverActions}
              payload={payload}
              pools={pools}
              presentations={presentations}
              now={now}
            />
          ) : null
        }
      </Popover>
      {quotaSources.map((source) =>
        source.kind === "codexCli" ? (
          <section key={source.key} className="flex flex-col gap-3">
            <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
              <ProviderInstanceIcon
                driverKind={PROVIDER_PRESENTATION.codex.driverKind}
                displayName={source.label}
                indicatorBackground="var(--background)"
                className="size-5"
                iconClassName="size-4 text-foreground/80"
              />
              {source.label}
            </h2>
            {source.quotaAccounts?.map((account) => {
              const sourceEnv = sourceEnvironmentByKey.get(source.key);
              const scopeTargetKey =
                account.providerInstanceId !== undefined
                  ? `provider:${account.providerInstanceId}`
                  : `usageLimitSource:${source.id}:${account.id}`;
              const targets = sourceEnv
                ? account.windows.map((window) => ({
                    ...sourceEnv,
                    scopeTargetKey,
                    accountKey: account.id,
                    accountLabel: account.label,
                    driver: PROVIDER_PRESENTATION.codex.driverKind,
                    windowId: window.id,
                    windowKind: window.kind,
                    windowLabel: window.label,
                  }))
                : [];
              return (
                <div key={account.id} className="flex flex-col gap-3">
                  <h3 className="text-sm font-medium">{account.label}</h3>
                  <QuotaYieldPanels
                    targets={targets}
                    quotaHistoryByEnvironment={resolvedQuotaHistory}
                  />
                  {account.windows.map((window, index) => (
                    <QuotaSourceWindowRow
                      key={window.id}
                      window={window}
                      color={PROVIDER_PRESENTATION.codex.color}
                      now={now}
                      quotaTargets={targets[index] ? [targets[index]] : []}
                      quotaHistoryByEnvironment={resolvedQuotaHistory}
                      onViewTokensForCycle={onViewTokensForCycle}
                    />
                  ))}
                </div>
              );
            })}
          </section>
        ) : (
          <section key={source.key} className="space-y-3 rounded-xl border p-4">
            <h2 className="text-sm font-medium">{source.label}</h2>
            {source.quotaAccounts?.map((account) => (
              <div key={account.id} className="space-y-1">
                <h3 className="text-sm font-medium">{account.label}</h3>
                {account.windows.map((window) => {
                  const remaining = remainingPercent(window);
                  const reset = formatResetsIn(window, now, m);
                  const evenPace = paceRemainingPercent(window, now);
                  return (
                    <div
                      key={window.id}
                      className="grid gap-y-1.5 py-1 text-sm text-muted-foreground"
                    >
                      <div className="flex justify-between gap-3">
                        <span>{window.label}</span>
                        <span>
                          {showUsed
                            ? gt`${{ used: usageLimitDisplayPercent(remaining, true) }}% used`
                            : gt`${{ remaining }}% left`}
                          {reset ? ` · ${reset}` : ""}
                        </span>
                      </div>
                      <span aria-hidden className="relative h-2.5 rounded-xs">
                        <UsageMeter
                          fill={usageLimitDisplayPercent(remaining, showUsed)}
                          mark={
                            evenPace === null ? null : usageLimitDisplayPercent(evenPace, showUsed)
                          }
                          track
                        />
                      </span>
                    </div>
                  );
                })}
              </div>
            ))}
          </section>
        ),
      )}
      {unplacedLinks.map((link) => (
        <section
          key={`${link.driver}:${link.url}`}
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-1">
              <h2 className="text-sm font-medium">{link.label}</h2>
              <p className="text-xs break-words text-muted-foreground">
                {link.accounts.join(", ")}
              </p>
              <p className="max-w-xl text-xs text-muted-foreground empty:hidden">
                <ExternalUsageMessage link={link} />
              </p>
            </div>
          </div>
          <ManageUsageButton link={link} />
        </section>
      ))}
      <LimitNotices notices={notices} />
    </div>
  );
}

function LimitNotices({ notices }: { readonly notices: readonly string[] }) {
  if (notices.length === 0) return null;
  return (
    <Alert variant="warning" controlAlignment="first-line">
      <AlertTriangleIcon />
      {notices.map((notice) => (
        <AlertTitle key={notice} className="break-words">
          {notice}
        </AlertTitle>
      ))}
    </Alert>
  );
}
