import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageProviderKind, UsageSource, UsageSummary } from "@t3tools/contracts/usage";
import { formatUsageContractMismatch, usageSourceMessages } from "@t3tools/shared/usageFormatCopy";
import type { MergedUsage } from "@t3tools/shared/usageMerge";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { projectEnvironmentConnectionSummary } from "./presentation.ts";
import { leftOutEnvironmentIds } from "./workspace.ts";

interface UsageProgressEnvironment {
  readonly label: string;
  readonly isConnected: boolean;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly summary: UsageSummary | null;
}

export function usageEnvironmentProgress(
  environment: UsageProgressEnvironment,
  refreshing = false,
) {
  const { summary } = environment;
  if (!environment.isConnected || environment.error !== null) return { phase: "inactive" } as const;
  if (summary === null) return { phase: "loading" } as const;
  if (refreshing) return { phase: "stale" } as const;
  if (!environment.isPending) return { phase: "ready" } as const;
  const providers = [
    ...new Set(
      summary.sources.flatMap((source) => (source.refreshing ? [source.fingerprint.provider] : [])),
    ),
  ];
  return providers.length > 0
    ? ({ phase: "partway", providers } as const)
    : ({ phase: "stale" } as const);
}

/** An empty subtotal can't establish zero usage while a selected report is missing or excluded. */
export function usageCoverage(
  environments: readonly (UsageProgressEnvironment & {
    readonly environmentId: EnvironmentId;
    readonly presentation: EnvironmentPresentation;
  })[],
  { records, contractMismatches }: Pick<MergedUsage, "records" | "contractMismatches">,
  {
    selectedEnvironmentIds,
    hiddenProviders,
    isPending: scanning = false,
    progressLabel,
  }: {
    /** Null for the default, every environment. */
    readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
    readonly hiddenProviders?: ReadonlySet<UsageProviderKind>;
    readonly isPending?: boolean;
    readonly progressLabel?: string | null;
  },
  resolve: M = mSource,
) {
  const mismatches = new Map(contractMismatches.map((entry) => [entry.environmentId, entry]));
  const leftOut =
    selectedEnvironmentIds === null && environments.some(({ summary }) => summary === null)
      ? leftOutEnvironmentIds(
          environments.map(({ environmentId, presentation }) =>
            projectEnvironmentConnectionSummary(environmentId, presentation),
          ),
        )
      : null;
  const sources: UsageSource[] = [];
  const offline = new Set<string>();
  const missing: string[] = [];
  const waiting: string[] = [];
  for (const environment of environments) {
    const { environmentId, label, isConnected, isPending, error, summary, presentation } =
      environment;
    const mismatch = mismatches.get(environmentId);
    if (mismatch) missing.push(formatUsageContractMismatch(label, mismatch, resolve));
    else if (summary !== null) sources.push(...summary.sources);
    else if (leftOut !== null && (!presentation.entry.enabled || leftOut.has(environmentId)))
      continue;
    else if (error !== null) missing.push(resolve(msg`${{ environment: label }}: ${{ error }}`));
    else if (!isConnected && isPending)
      waiting.push(resolve(msg`Connecting to ${{ target: label }}…`));
    else if (!isConnected) offline.add(label);
    else if (records === 0) waiting.push(resolve(msg`Updating ${{ environment: label }}…`));
  }
  if (offline.size > 0) {
    missing.push(
      resolve(msg`Not shown while offline: ${{ environments: [...offline].join(", ") }}`),
    );
  }
  // Keep the initial scan uncluttered unless a machine has already failed.
  if (scanning && missing.length === 0) return { messages: [], unavailable: null };
  const unavailable = records === 0 && (missing.length > 0 || waiting.length > 0);
  // The chart normally carries this label, but an unavailable subtotal replaces the chart.
  if (unavailable && progressLabel) waiting.push(progressLabel);
  const visible = hiddenProviders?.size
    ? sources.filter((source) => !hiddenProviders.has(source.fingerprint.provider))
    : sources;
  const messages = [...new Set([...missing, ...waiting, ...usageSourceMessages(visible, resolve)])];
  return {
    messages,
    unavailable: unavailable ? messages.join("\n") : null,
  };
}

export function updatingProvidersLabel(
  providers: readonly UsageProviderKind[],
  providerLabel: (provider: UsageProviderKind) => string,
  resolve: M = mSource,
) {
  return providers.length === 1
    ? resolve(msg`Updating ${{ provider: providerLabel(providers[0]!) }}…`)
    : resolve(msg`Updating ${{ count: providers.length }} providers…`);
}

export function usageProgress(
  environments: readonly UsageProgressEnvironment[],
  {
    refreshing = false,
    providerLabel,
    records,
  }: {
    readonly refreshing?: boolean;
    readonly providerLabel: (provider: UsageProviderKind) => string;
    readonly records?: number;
  },
  resolve: M = mSource,
) {
  const progress = environments.map((environment) => ({
    label: environment.label,
    ...usageEnvironmentProgress(environment, refreshing),
  }));
  // At zero records, coverage already names every machine still awaiting its first report.
  const waiting = progress.filter(
    ({ phase }) => phase === "stale" || (phase === "loading" && records !== 0),
  );
  const providers = [
    ...new Set(progress.flatMap((entry) => (entry.phase === "partway" ? entry.providers : []))),
  ];
  const answered = progress.some(({ phase }) => phase === "partway" || phase === "ready");
  return {
    dimmed: !answered && progress.some(({ phase }) => phase === "stale"),
    label:
      waiting.length === 0
        ? providers.length === 0
          ? null
          : updatingProvidersLabel(providers, providerLabel, resolve)
        : environments.length === 1
          ? resolve(msg("Updating…"))
          : waiting.length === 1
            ? resolve(msg`Updating ${{ environment: waiting[0]!.label }}…`)
            : resolve(msg`Updating ${{ count: waiting.length }} environments…`),
  };
}

export function usageLoadingState(
  environments: readonly UsageProgressEnvironment[],
  refreshing = false,
) {
  const providers = new Set<UsageProviderKind>();
  let everyProvider = false;
  for (const environment of environments) {
    const progress = usageEnvironmentProgress(environment, refreshing);
    if (progress.phase === "loading" || progress.phase === "stale") everyProvider = true;
    if (progress.phase === "partway")
      for (const provider of progress.providers) providers.add(provider);
  }
  return { partial: everyProvider || providers.size > 0, everyProvider, providers };
}
