import { useAtomValue } from "@effect/atom-react";
import { AuthProvidersManageScope, AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  USAGE_CONTRACT_VERSION,
  type UsageAccessRequest,
  type UsageOutputSpeed,
  type UsageOutputSpeedInput,
  type UsageOutputSpeedPoint,
  type UsageOutputSpeedSeries,
  type UsageQuotaHistory,
  type UsageQuotaHistoryInput,
  type UsageReportingBucket,
  type UsageReportingKind,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import {
  refreshUsage,
  usageSummaryInput,
  withoutUsageProviders,
} from "@t3tools/client-runtime/state/usage";
import {
  resolveUsageAccess,
  unansweredUsageAccessRequests,
} from "@t3tools/client-runtime/state/usage-access";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, mSource, useLocale, useMessages } from "gt-react";
type M = ReturnType<typeof useMessages>;
import { useState } from "react";

import {
  intersectHealthyEnvironments,
  isComparableEnvironmentHealthy,
  type ComparableEnvironmentInput,
} from "@t3tools/shared/usageCompare";
import {
  isCompatibleUsageContractVersion,
  mergeUsage,
  type EnvironmentUsage,
  type MergedUsage,
} from "@t3tools/shared/usageMerge";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "./session";

export interface EnvironmentUsageStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pinned: boolean;
  readonly isPending: boolean;
  readonly canReadDiagnostics: boolean;
  /** Agents still waiting for a usage access answer that this session may save. */
  readonly accessRequests: readonly UsageAccessRequest[];
  readonly isConnected: boolean;
  readonly error: string | null;
  readonly summary: UsageSummary | null;
}

const usageByWindowAtom = Atom.family((windowKey: string | null) =>
  Atom.make((get): readonly EnvironmentUsageStatus[] => {
    const input = windowKey === null ? null : (JSON.parse(windowKey) as UsageSummaryInput);
    const presentations = get(environmentPresentations.presentationsAtom);

    const statuses: EnvironmentUsageStatus[] = [];
    for (const [environmentId, presentation] of presentations) {
      const isConnected = presentation.connection.phase === "connected";
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const access = resolveUsageAccess(
        {
          connectionPhase: presentation.connection.phase,
          session: AsyncResult.getOrElse(sessionResult, () => null),
          hasSessionError: sessionResult._tag === "Failure",
        },
        mSource,
      );
      if (!access.canReadDiagnostics || input === null) {
        statuses.push({
          environmentId,
          label: presentation.entry.target.label,
          pinned: presentation.entry.pinned === true,
          isConnected,
          ...access,
          accessRequests: [],
          summary: null,
        });
        continue;
      }
      const result = get(
        serverEnvironment.usageSummary({
          environmentId,
          input: usageSummaryInput(
            input,
            get(serverEnvironment.usageModelFilterAtom(environmentId)),
          ),
        }),
      );
      const summary = AsyncResult.getOrElse(result, () => null);
      statuses.push({
        environmentId,
        label: presentation.entry.target.label,
        pinned: presentation.entry.pinned === true,
        isPending: result.waiting,
        canReadDiagnostics: true,
        accessRequests:
          (summary?.accessRequests?.length ?? 0) === 0
            ? []
            : unansweredUsageAccessRequests({
                canAnswer: sessionHasScope(sessionResult, AuthProvidersManageScope),
                summary,
                config: get(serverEnvironment.configValueAtom(environmentId)),
              }),
        isConnected,
        error: result._tag === "Failure" ? msg("This environment could not report usage.") : null,
        summary,
      });
    }
    return statuses;
  }).pipe(Atom.withLabel(`web-usage:window:${windowKey}`)),
);

export interface UsageView {
  readonly merged: MergedUsage<UsageReportingKind>;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly isPending: boolean;
  readonly shown: {
    readonly window: UsageSummaryInput;
    readonly merged: MergedUsage<UsageReportingKind>;
    readonly environments: readonly EnvironmentUsageStatus[];
  } | null;
  readonly isPartial: boolean;
  readonly refresh: (input?: UsageSummaryInput) => Promise<void>;
}

function reportingSources(summary: UsageSummary) {
  return summary.importedSources?.length
    ? [...summary.sources, ...summary.importedSources]
    : summary.sources;
}

export function mergeAnsweredUsage(
  environments: readonly EnvironmentUsageStatus[],
  keepBucket?: (bucket: UsageReportingBucket) => boolean,
): MergedUsage<UsageReportingKind> {
  const answered: EnvironmentUsage<UsageReportingKind>[] = [];
  for (const { environmentId, label, summary } of environments) {
    if (!summary) continue;
    const buckets = summary.importedBuckets?.length
      ? [...summary.buckets, ...summary.importedBuckets]
      : summary.buckets;
    answered.push({
      environmentId,
      label,
      summary: {
        ...summary,
        buckets: keepBucket ? buckets.filter(keepBucket) : buckets,
        sources: reportingSources(summary),
      },
    });
  }
  return mergeUsage(answered, USAGE_CONTRACT_VERSION);
}

const NO_HIDDEN_PROVIDERS: ReadonlySet<UsageReportingKind> = new Set();

function sameSet<T>(a: ReadonlySet<T> | null, b: ReadonlySet<T> | null): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

function deriveSelection(
  marked: readonly EnvironmentUsageStatus[],
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  hiddenProviders: ReadonlySet<UsageReportingKind>,
  locale: string,
  m: M,
) {
  const environments = marked.map((environment) =>
    environment.error === null ? environment : { ...environment, error: m(environment.error) },
  );
  const selectedEnvironments =
    selectedEnvironmentIds === null
      ? environments
      : environments.filter((environment) => selectedEnvironmentIds.has(environment.environmentId));
  return {
    marked,
    locale,
    environments,
    selectedEnvironmentIds,
    hiddenProviders,
    selectedEnvironments,
    merged: mergeAnsweredUsage(withoutUsageProviders(selectedEnvironments, hiddenProviders)),
  };
}

const EMPTY_ENVIRONMENTS_ATOM = Atom.make<readonly EnvironmentUsageStatus[]>(() => []).pipe(
  Atom.withLabel("web-usage:empty-environments"),
);

export interface EnvironmentQuotaHistoryStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly canReadDiagnostics: boolean;
  readonly isPending: boolean;
  readonly isConnected: boolean;
  readonly error: string | null;
  readonly history: UsageQuotaHistory | null;
}

export interface UsageQuotaHistoryView {
  readonly byEnvironment: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>;
  readonly environments: readonly EnvironmentQuotaHistoryStatus[];
  readonly isPending: boolean;
  readonly refresh: () => Promise<void>;
}

const EMPTY_QUOTA_HISTORY_ATOM = Atom.make<readonly EnvironmentQuotaHistoryStatus[]>(() => []).pipe(
  Atom.withLabel("web-usage:empty-quota-history"),
);

const quotaHistoryByFilterAtom = Atom.family((filterKey: string) =>
  Atom.make((get): readonly EnvironmentQuotaHistoryStatus[] => {
    const input = JSON.parse(filterKey) as UsageQuotaHistoryInput;
    const presentations = get(environmentPresentations.presentationsAtom);
    const statuses: EnvironmentQuotaHistoryStatus[] = [];

    for (const [environmentId, presentation] of presentations) {
      const isConnected = presentation.connection.phase === "connected";
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const access = resolveUsageAccess(
        {
          connectionPhase: presentation.connection.phase,
          session: AsyncResult.getOrElse(sessionResult, () => null),
          hasSessionError: sessionResult._tag === "Failure",
        },
        mSource,
      );
      if (!access.canReadDiagnostics) {
        statuses.push({
          environmentId,
          label: presentation.entry.target.label,
          canReadDiagnostics: false,
          isPending: access.isPending,
          isConnected,
          error: access.error,
          history: null,
        });
        continue;
      }
      const result = get(serverEnvironment.usageQuotaHistory({ environmentId, input }));
      const history = AsyncResult.getOrElse(result, () => null);
      statuses.push({
        environmentId,
        label: presentation.entry.target.label,
        canReadDiagnostics: true,
        isPending: result.waiting,
        isConnected,
        error:
          result._tag === "Failure"
            ? msg("This environment could not report quota history.")
            : null,
        history,
      });
    }

    return statuses;
  }).pipe(Atom.withLabel(`web-usage:quota-history:${filterKey}`)),
);

export interface EnvironmentOutputSpeedStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly canReadDiagnostics: boolean;
  readonly isPending: boolean;
  readonly isConnected: boolean;
  readonly error: string | null;
  readonly data: UsageOutputSpeed | null;
}

export interface UsageOutputSpeedView {
  readonly environments: readonly EnvironmentOutputSpeedStatus[];
  readonly merged: UsageOutputSpeed | null;
  readonly isPending: boolean;
  readonly hasError: boolean;
}

const EMPTY_OUTPUT_SPEED_ATOM = Atom.make<readonly EnvironmentOutputSpeedStatus[]>(() => []).pipe(
  Atom.withLabel("web-usage:empty-output-speed"),
);

const outputSpeedByFilterAtom = Atom.family((filterKey: string) =>
  Atom.make((get): readonly EnvironmentOutputSpeedStatus[] => {
    const input = JSON.parse(filterKey) as UsageOutputSpeedInput;
    const presentations = get(environmentPresentations.presentationsAtom);
    const statuses: EnvironmentOutputSpeedStatus[] = [];

    for (const [environmentId, presentation] of presentations) {
      const isConnected = presentation.connection.phase === "connected";
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const access = resolveUsageAccess(
        {
          connectionPhase: presentation.connection.phase,
          session: AsyncResult.getOrElse(sessionResult, () => null),
          hasSessionError: sessionResult._tag === "Failure",
        },
        mSource,
      );
      if (!access.canReadDiagnostics) {
        statuses.push({
          environmentId,
          label: presentation.entry.target.label,
          canReadDiagnostics: false,
          isPending: access.isPending,
          isConnected,
          error: access.error,
          data: null,
        });
        continue;
      }
      const result = get(serverEnvironment.usageOutputSpeed({ environmentId, input }));
      const data = AsyncResult.getOrElse(result, () => null);
      statuses.push({
        environmentId,
        label: presentation.entry.target.label,
        canReadDiagnostics: true,
        isPending: result.waiting,
        isConnected,
        error:
          result._tag === "Failure" ? msg("This environment could not report output speed.") : null,
        data,
      });
    }

    return statuses;
  }).pipe(Atom.withLabel(`web-usage:output-speed:${filterKey}`)),
);

function round1Speed(value: number): number {
  return Math.round(value * 10) / 10;
}

function mergeOutputSpeedSeries(
  items: readonly Pick<
    UsageOutputSpeed,
    | "tokPerSec"
    | "previousTokPerSec"
    | "sampleCount"
    | "previousSampleCount"
    | "totalOutputTokens"
    | "totalDurationMs"
    | "points"
  >[],
): Omit<UsageOutputSpeedSeries, "provider"> {
  let curOut = 0;
  let curDur = 0;
  let curSamples = 0;
  let prevSamples = 0;
  let prevWeightedSum = 0;
  const bucketMap = new Map<
    number,
    { startMs: number; endMs: number; outputTokens: number; durationMs: number; samples: number }
  >();
  for (const item of items) {
    curOut += item.totalOutputTokens;
    curDur += item.totalDurationMs;
    curSamples += item.sampleCount;
    if (item.previousTokPerSec !== null && item.previousSampleCount > 0) {
      prevWeightedSum += item.previousTokPerSec * item.previousSampleCount;
      prevSamples += item.previousSampleCount;
    }
    for (const pt of item.points) {
      const existing = bucketMap.get(pt.bucketIndex);
      if (existing) {
        existing.outputTokens += pt.outputTokens;
        existing.durationMs += pt.durationMs;
        existing.samples += pt.samples;
      } else {
        bucketMap.set(pt.bucketIndex, {
          startMs: pt.startMs,
          endMs: pt.endMs,
          outputTokens: pt.outputTokens,
          durationMs: pt.durationMs,
          samples: pt.samples,
        });
      }
    }
  }
  const cur = curOut > 0 && curDur > 0 ? curOut / (curDur / 1000) : null;
  const prev = prevSamples > 0 ? prevWeightedSum / prevSamples : null;
  const pct = cur !== null && prev !== null && prev > 0 ? ((cur - prev) / prev) * 100 : null;
  const points: UsageOutputSpeedPoint[] = [...bucketMap.entries()]
    .sort(([a], [b]) => a - b)
    .flatMap(([bucketIndex, b]) =>
      b.outputTokens > 0 && b.durationMs > 0
        ? [
            {
              bucketIndex,
              startMs: b.startMs,
              endMs: b.endMs,
              tokPerSec: round1Speed(b.outputTokens / (b.durationMs / 1000)),
              outputTokens: b.outputTokens,
              durationMs: b.durationMs,
              samples: b.samples,
            },
          ]
        : [],
    );
  return {
    tokPerSec: cur === null ? null : round1Speed(cur),
    previousTokPerSec: prev === null ? null : round1Speed(prev),
    percentChange: pct === null ? null : round1Speed(pct),
    sampleCount: curSamples,
    previousSampleCount: prevSamples,
    totalOutputTokens: curOut,
    totalDurationMs: curDur,
    points,
  };
}

function mergeOutputSpeedReports(reports: readonly UsageOutputSpeed[]): UsageOutputSpeed | null {
  if (reports.length === 0) return null;
  if (reports.length === 1) return reports[0]!;
  const first = reports[0]!;
  const byProvMap = new Map<string, UsageOutputSpeedSeries[]>();
  for (const report of reports) {
    for (const entry of report.byProvider) {
      const list = byProvMap.get(entry.provider);
      if (list) list.push(entry);
      else byProvMap.set(entry.provider, [entry]);
    }
  }
  const byProvider: UsageOutputSpeedSeries[] = [...byProvMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([provider, list]) => ({ provider, ...mergeOutputSpeedSeries(list) }));
  return {
    engine: reports.every((r) => r.engine === "blood") ? "blood" : "fallback",
    sinceMs: first.sinceMs,
    untilMs: first.untilMs,
    prevSinceMs: first.prevSinceMs,
    bucketCount: first.bucketCount,
    ...mergeOutputSpeedSeries(reports),
    byProvider,
  };
}

export function useUsageOutputSpeed(
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
  input: UsageOutputSpeedInput,
  enabled = true,
): UsageOutputSpeedView {
  const filterKey = JSON.stringify(input);
  const all = useAtomValue(enabled ? outputSpeedByFilterAtom(filterKey) : EMPTY_OUTPUT_SPEED_ATOM);
  const environments =
    selectedEnvironmentIds === null
      ? all
      : all.filter((entry) => selectedEnvironmentIds.has(entry.environmentId));
  const reports = environments
    .map((entry) => entry.data)
    .filter((data): data is UsageOutputSpeed => data !== null);
  const merged = mergeOutputSpeedReports(reports);
  const isPending =
    enabled &&
    reports.length === 0 &&
    environments.some((entry) => entry.isPending && entry.error === null);
  const hasError =
    enabled &&
    reports.length === 0 &&
    environments.length > 0 &&
    environments.every((entry) => entry.error !== null);
  return { environments, merged, isPending, hasError };
}

export function useUsageQuotaHistory(
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
  options: UsageQuotaHistoryInput & { readonly enabled?: boolean | undefined } = {},
): UsageQuotaHistoryView {
  const { enabled = true, ...request } = options;
  const filterKey = JSON.stringify({
    ...request,
    includeSnapshots: request.includeSnapshots ?? false,
  });
  const m = useMessages();
  const marked = useAtomValue(
    enabled ? quotaHistoryByFilterAtom(filterKey) : EMPTY_QUOTA_HISTORY_ATOM,
  );
  const environments = marked.map((env) =>
    env.error === null ? env : { ...env, error: m(env.error) },
  );
  const selected =
    selectedEnvironmentIds === null
      ? environments
      : environments.filter((env) => selectedEnvironmentIds.has(env.environmentId));
  const byEnvironment = new Map(selected.map((env) => [env.environmentId, env] as const));
  const isPending = selected.some(
    (env) => env.history === null && env.isPending && env.error === null,
  );
  const refresh = async () => {
    const input = JSON.parse(filterKey) as UsageQuotaHistoryInput;
    for (const env of selected) {
      if (
        env.canReadDiagnostics &&
        readEnvironmentScope(env.environmentId, AuthDiagnosticsReadScope)
      ) {
        appAtomRegistry.refresh(
          serverEnvironment.usageQuotaHistory({ environmentId: env.environmentId, input }),
        );
      }
    }
  };

  return {
    byEnvironment,
    environments: selected,
    isPending,
    refresh,
  };
}

function serializeWindowKey(input: UsageSummaryInput): string {
  return JSON.stringify({
    sinceDay: input.sinceDay,
    untilDay: input.untilDay,
    timeZone: input.timeZone,
    resolution: input.resolution,
    sinceTime: input.sinceTime,
    untilTime: input.untilTime,
  });
}

export function useUsage(
  input: UsageSummaryInput,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
  hiddenProviders: ReadonlySet<UsageReportingKind> = NO_HIDDEN_PROVIDERS,
  enabled: boolean | "environments-only" = true,
): UsageView {
  const windowKey = serializeWindowKey(input);
  const atom = enabled
    ? usageByWindowAtom(enabled === "environments-only" ? null : windowKey)
    : EMPTY_ENVIRONMENTS_ATOM;
  const marked = useAtomValue(atom);
  const m = useMessages();
  const locale = useLocale();
  // Identity-based render sync needs a derivation retained by inputs across renders.
  const [derived, setDerived] = useState(() =>
    deriveSelection(marked, selectedEnvironmentIds, hiddenProviders, locale, m),
  );
  let current = derived;
  if (
    derived.marked !== marked ||
    derived.locale !== locale ||
    !sameSet(derived.selectedEnvironmentIds, selectedEnvironmentIds) ||
    !sameSet(derived.hiddenProviders, hiddenProviders)
  ) {
    current = deriveSelection(marked, selectedEnvironmentIds, hiddenProviders, locale, m);
    setDerived(current);
  }
  const { environments, selectedEnvironments, merged } = current;

  const refresh = (nextInput?: UsageSummaryInput) =>
    refreshUsage({
      registry: appAtomRegistry,
      server: serverEnvironment,
      presentations: environmentPresentations,
      environmentIds: selectedEnvironments
        .filter(
          (environment) =>
            environment.canReadDiagnostics &&
            readEnvironmentScope(environment.environmentId, AuthDiagnosticsReadScope),
        )
        .map(({ environmentId }) => environmentId),
      input: nextInput ?? (JSON.parse(windowKey) as UsageSummaryInput),
    });

  const answeredCount = selectedEnvironments.filter(
    (environment) => environment.summary !== null,
  ).length;
  const stillReporting = selectedEnvironments.filter(
    (environment) => environment.summary === null && environment.error === null,
  ).length;
  const isPending = enabled === true && answeredCount === 0 && stillReporting > 0;

  const [lastAnswered, setLastAnswered] = useState<
    | (NonNullable<UsageView["shown"]> & {
        readonly selection: typeof selectedEnvironmentIds;
        readonly hidden: typeof hiddenProviders;
      })
    | null
  >(null);
  if (
    enabled &&
    answeredCount > 0 &&
    (lastAnswered?.merged !== merged ||
      lastAnswered.window !== input ||
      !sameSet(lastAnswered.selection, selectedEnvironmentIds) ||
      !sameSet(lastAnswered.hidden, hiddenProviders))
  ) {
    setLastAnswered({
      window: input,
      merged,
      environments: selectedEnvironments,
      selection: selectedEnvironmentIds,
      hidden: hiddenProviders,
    });
  }
  const kept =
    lastAnswered !== null &&
    sameSet(lastAnswered.selection, selectedEnvironmentIds) &&
    sameSet(lastAnswered.hidden, hiddenProviders)
      ? lastAnswered
      : null;
  const fresh = { window: input, merged, environments: selectedEnvironments };
  const shown = !enabled ? null : isPending ? kept : fresh;

  return {
    merged,
    environments,
    selectedEnvironments,
    isPending,
    shown,
    isPartial: answeredCount > 0 && stillReporting > 0,
    refresh,
  };
}

export interface ExcludedComparisonEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly unavailableIn: "current" | "baseline" | "both";
  readonly isPending: boolean;
  readonly reason: string | null;
}

export interface UsageComparisonShown {
  readonly pairKey: string;
  readonly windowA: UsageSummaryInput;
  readonly windowB: UsageSummaryInput;
  readonly mergedA: MergedUsage<UsageReportingKind>;
  readonly mergedB: MergedUsage<UsageReportingKind>;
  readonly environmentsA: readonly EnvironmentUsageStatus[];
  readonly environmentsB: readonly EnvironmentUsageStatus[];
  readonly comparableIds: ReadonlySet<EnvironmentId>;
  readonly excludedEnvironments: readonly ExcludedComparisonEnvironment[];
  readonly baselineUnavailable: boolean;
  readonly baselineReady: boolean;
}

export interface UsageComparisonView {
  readonly pairKey: string;
  readonly windowA: UsageSummaryInput;
  readonly windowB: UsageSummaryInput;
  readonly environmentsA: readonly EnvironmentUsageStatus[];
  readonly environmentsB: readonly EnvironmentUsageStatus[];
  readonly selectedA: readonly EnvironmentUsageStatus[];
  readonly selectedB: readonly EnvironmentUsageStatus[];
  readonly comparableIds: ReadonlySet<EnvironmentId>;
  readonly excludedEnvironments: readonly ExcludedComparisonEnvironment[];
  readonly mergedA: MergedUsage<UsageReportingKind>;
  readonly mergedB: MergedUsage<UsageReportingKind>;
  readonly isPendingA: boolean;
  readonly isPendingB: boolean;
  readonly isPartialA: boolean;
  readonly isPartialB: boolean;
  readonly showingKept: boolean;
  readonly shown: UsageComparisonShown | null;
  readonly refresh: (
    nextWindowA?: UsageSummaryInput,
    nextWindowB?: UsageSummaryInput,
  ) => Promise<void>;
}

interface ComparableEnvEntry extends ComparableEnvironmentInput {
  readonly raw: EnvironmentUsageStatus;
}

function toComparableEntry(env: EnvironmentUsageStatus): ComparableEnvEntry {
  return {
    environmentId: env.environmentId,
    healthy: env.canReadDiagnostics && env.error === null && env.summary !== null,
    loading: env.summary === null && env.isPending && env.error === null,
    error: env.error,
    summary: env.summary && { ...env.summary, sources: reportingSources(env.summary) },
    raw: env,
  };
}

function exclusionReason(
  envA: EnvironmentUsageStatus | undefined,
  envB: EnvironmentUsageStatus | undefined,
  m: M,
): string | null {
  if (envA?.error) return m(envA.error);
  if (envB?.error) return m(envB.error);
  for (const env of [envA, envB]) {
    if (!env?.summary) continue;
    if (!isCompatibleUsageContractVersion(env.summary.contractVersion, USAGE_CONTRACT_VERSION)) {
      return m(msg("Server version is incompatible with usage comparison."));
    }
    const sources = reportingSources(env.summary);
    if (sources.length > 0 && sources.every((source) => source.status === "failed")) {
      return (
        sources.find((source) => source.message !== null)?.message ??
        m(msg("All usage sources failed in this window."))
      );
    }
  }
  return null;
}

function deriveComparisonSelection(
  environmentsA: readonly EnvironmentUsageStatus[],
  environmentsB: readonly EnvironmentUsageStatus[],
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  hiddenProviders: ReadonlySet<UsageReportingKind>,
  locale: string,
  m: M,
) {
  const selectedA =
    selectedEnvironmentIds === null
      ? environmentsA
      : environmentsA.filter((environment) =>
          selectedEnvironmentIds.has(environment.environmentId),
        );
  const selectedB =
    selectedEnvironmentIds === null
      ? environmentsB
      : environmentsB.filter((environment) =>
          selectedEnvironmentIds.has(environment.environmentId),
        );

  const intersection = intersectHealthyEnvironments(
    selectedA.map(toComparableEntry),
    selectedB.map(toComparableEntry),
  );
  const comparableIds = intersection.comparableIdSet;
  const mapA = new Map(selectedA.map((env) => [env.environmentId, env] as const));
  const mapB = new Map(selectedB.map((env) => [env.environmentId, env] as const));
  const excludedEnvironments: ExcludedComparisonEnvironment[] = intersection.excludedIds.map(
    (environmentId) => {
      const envA = mapA.get(environmentId);
      const envB = mapB.get(environmentId);
      const healthyA =
        envA !== undefined && isComparableEnvironmentHealthy(toComparableEntry(envA));
      const healthyB =
        envB !== undefined && isComparableEnvironmentHealthy(toComparableEntry(envB));
      const pendingA =
        envA !== undefined && envA.summary === null && envA.isPending && envA.error === null;
      const pendingB =
        envB !== undefined && envB.summary === null && envB.isPending && envB.error === null;
      return {
        environmentId,
        label: envA?.label ?? envB?.label ?? String(environmentId),
        unavailableIn: !healthyA && !healthyB ? "both" : !healthyA ? "current" : "baseline",
        isPending: pendingA || pendingB,
        reason: exclusionReason(envA, envB, m),
      };
    },
  );

  const selectedMergedA = mergeAnsweredUsage(withoutUsageProviders(selectedA, hiddenProviders));
  const comparableMergedA =
    comparableIds.size > 0
      ? mergeAnsweredUsage(
          withoutUsageProviders(
            intersection.comparableA.map((entry) => entry.raw),
            hiddenProviders,
          ),
        )
      : selectedMergedA;
  const comparableMergedB =
    comparableIds.size > 0
      ? mergeAnsweredUsage(
          withoutUsageProviders(
            intersection.comparableB.map((entry) => entry.raw),
            hiddenProviders,
          ),
        )
      : mergeUsage([], USAGE_CONTRACT_VERSION);

  return {
    locale,
    environmentsA,
    environmentsB,
    selectedEnvironmentIds,
    hiddenProviders,
    selectedA,
    selectedB,
    comparableIds,
    excludedEnvironments,
    selectedMergedA,
    mergedA: comparableMergedA,
    mergedB: comparableMergedB,
  };
}

export function useUsageComparison(
  windowA: UsageSummaryInput,
  windowB: UsageSummaryInput,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
  hiddenProviders: ReadonlySet<UsageReportingKind> = NO_HIDDEN_PROVIDERS,
  options?: { readonly enabled?: boolean },
): UsageComparisonView {
  const enabled = options?.enabled ?? true;
  const windowAKey = serializeWindowKey(windowA);
  const windowBKey = serializeWindowKey(windowB);
  const selectionKey =
    selectedEnvironmentIds === null ? null : [...selectedEnvironmentIds].toSorted();
  const hiddenKey = [...hiddenProviders].toSorted();
  const pairKey = JSON.stringify([windowAKey, windowBKey, selectionKey, hiddenKey]);

  const environmentsA = useAtomValue(
    enabled ? usageByWindowAtom(windowAKey) : EMPTY_ENVIRONMENTS_ATOM,
  );
  const environmentsB = useAtomValue(
    enabled ? usageByWindowAtom(windowBKey) : EMPTY_ENVIRONMENTS_ATOM,
  );

  const m = useMessages();
  const locale = useLocale();
  const [derived, setDerived] = useState(() =>
    deriveComparisonSelection(
      environmentsA,
      environmentsB,
      selectedEnvironmentIds,
      hiddenProviders,
      locale,
      m,
    ),
  );
  let current = derived;
  if (
    derived.locale !== locale ||
    derived.environmentsA !== environmentsA ||
    derived.environmentsB !== environmentsB ||
    !sameSet(derived.selectedEnvironmentIds, selectedEnvironmentIds) ||
    !sameSet(derived.hiddenProviders, hiddenProviders)
  ) {
    current = deriveComparisonSelection(
      environmentsA,
      environmentsB,
      selectedEnvironmentIds,
      hiddenProviders,
      locale,
      m,
    );
    setDerived(current);
  }

  const {
    selectedA,
    selectedB,
    comparableIds,
    excludedEnvironments,
    selectedMergedA,
    mergedA,
    mergedB,
  } = current;

  const answeredCountA = selectedA.filter((environment) => environment.summary !== null).length;
  const stillReportingA = selectedA.filter(
    (environment) => environment.summary === null && environment.error === null,
  ).length;
  const isPendingA = enabled && answeredCountA === 0 && stillReportingA > 0;
  const isPartialA = enabled && answeredCountA > 0 && stillReportingA > 0;

  const answeredCountB = selectedB.filter((environment) => environment.summary !== null).length;
  const stillReportingB = selectedB.filter(
    (environment) => environment.summary === null && environment.error === null,
  ).length;
  const isPendingB = enabled && answeredCountB === 0 && stillReportingB > 0;
  const isPartialB = enabled && answeredCountB > 0 && stillReportingB > 0;

  const baselineUnavailable = comparableIds.size === 0;

  const [lastPaired, setLastPaired] = useState<
    | (UsageComparisonShown & {
        readonly selection: ReadonlySet<EnvironmentId> | null;
        readonly hidden: ReadonlySet<UsageReportingKind>;
      })
    | null
  >(null);

  if (
    enabled &&
    !isPendingA &&
    !isPendingB &&
    (answeredCountA > 0 || answeredCountB > 0) &&
    (lastPaired?.pairKey !== pairKey ||
      lastPaired.mergedA !== mergedA ||
      lastPaired.mergedB !== mergedB ||
      lastPaired.baselineUnavailable !== baselineUnavailable ||
      !sameSet(lastPaired.selection, selectedEnvironmentIds) ||
      !sameSet(lastPaired.hidden, hiddenProviders))
  ) {
    setLastPaired({
      pairKey,
      windowA,
      windowB,
      mergedA,
      mergedB,
      environmentsA: selectedA,
      environmentsB: selectedB,
      comparableIds,
      excludedEnvironments,
      baselineUnavailable,
      baselineReady: true,
      selection: selectedEnvironmentIds,
      hidden: hiddenProviders,
    });
  }

  const kept =
    lastPaired !== null &&
    sameSet(lastPaired.selection, selectedEnvironmentIds) &&
    sameSet(lastPaired.hidden, hiddenProviders)
      ? lastPaired
      : null;

  let shown: UsageComparisonShown | null = null;
  let showingKept = false;
  if (enabled) {
    if (isPendingA) {
      shown = kept;
      showingKept = kept !== null;
    } else if (isPendingB) {
      // Never pair settled A(current) with stale B(old); render A with loading baseline skeleton.
      shown = {
        pairKey,
        windowA,
        windowB,
        mergedA: selectedMergedA,
        mergedB: mergeUsage([], USAGE_CONTRACT_VERSION),
        environmentsA: selectedA,
        environmentsB: selectedB,
        comparableIds: new Set<EnvironmentId>(),
        excludedEnvironments: [],
        baselineUnavailable: false,
        baselineReady: false,
      };
    } else {
      shown = {
        pairKey,
        windowA,
        windowB,
        mergedA,
        mergedB,
        environmentsA: selectedA,
        environmentsB: selectedB,
        comparableIds,
        excludedEnvironments,
        baselineUnavailable,
        baselineReady: true,
      };
    }
  }

  const refresh = async (nextWindowA?: UsageSummaryInput, nextWindowB?: UsageSummaryInput) => {
    const eligibleEnvironmentIds = selectedA
      .filter(
        (environment) =>
          environment.canReadDiagnostics &&
          readEnvironmentScope(environment.environmentId, AuthDiagnosticsReadScope),
      )
      .map(({ environmentId }) => environmentId);
    const inputA = nextWindowA ?? (JSON.parse(windowAKey) as UsageSummaryInput);
    const inputB = nextWindowB ?? (JSON.parse(windowBKey) as UsageSummaryInput);
    await Promise.all([
      refreshUsage({
        registry: appAtomRegistry,
        server: serverEnvironment,
        presentations: environmentPresentations,
        environmentIds: eligibleEnvironmentIds,
        input: inputA,
      }),
      refreshUsage({
        registry: appAtomRegistry,
        server: serverEnvironment,
        presentations: environmentPresentations,
        environmentIds: eligibleEnvironmentIds,
        input: inputB,
      }),
    ]);
  };

  return {
    pairKey,
    windowA,
    windowB,
    environmentsA,
    environmentsB,
    selectedA,
    selectedB,
    comparableIds,
    excludedEnvironments,
    mergedA,
    mergedB,
    isPendingA,
    isPendingB,
    isPartialA,
    isPartialB,
    showingKept,
    shown,
    refresh,
  };
}
