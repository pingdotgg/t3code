import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageProviderKind, UsageSource, UsageSummary } from "@t3tools/contracts/usage";
import { formatUsageContractMismatch, usageSourceMessages } from "@t3tools/shared/usageFormatCopy";
import type { MergedUsage } from "@t3tools/shared/usageMerge";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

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
    readonly isLeftOut?: boolean;
  })[],
  { records, contractMismatches }: Pick<MergedUsage, "records" | "contractMismatches">,
  {
    selectedEnvironmentIds,
    hiddenProviders,
  }: {
    /** Null for the default, every environment. */
    readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
    readonly hiddenProviders?: ReadonlySet<UsageProviderKind>;
  },
  resolve: M = mSource,
) {
  const mismatches = new Map(contractMismatches.map((entry) => [entry.environmentId, entry]));
  const sources: UsageSource[] = [];
  const offline = new Set<string>();
  const missing: string[] = [];
  for (const environment of environments) {
    const { environmentId, label, isConnected, isPending, error, summary } = environment;
    const mismatch = mismatches.get(environmentId);
    if (mismatch) missing.push(formatUsageContractMismatch(label, mismatch, resolve));
    else if (summary !== null) sources.push(...summary.sources);
    else if (environment.isLeftOut && selectedEnvironmentIds === null) continue;
    else if (error !== null) missing.push(resolve(msg`${{ environment: label }}: ${{ error }}`));
    else if (!isConnected && isPending)
      missing.push(resolve(msg`Connecting to ${{ target: label }}…`));
    else if (!isConnected) offline.add(label);
    else if (records === 0) missing.push(resolve(msg`Updating ${{ environment: label }}…`));
  }
  if (offline.size > 0) {
    missing.push(
      resolve(msg`Not shown while offline: ${{ environments: [...offline].join(", ") }}`),
    );
  }
  const visible = hiddenProviders?.size
    ? sources.filter((source) => !hiddenProviders.has(source.fingerprint.provider))
    : sources;
  const messages = [...new Set([...missing, ...usageSourceMessages(visible, resolve)])];
  return {
    messages,
    unavailable: records === 0 && missing.length > 0 ? messages.join("\n") : null,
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
  }: {
    readonly refreshing?: boolean;
    readonly providerLabel: (provider: UsageProviderKind) => string;
  },
  resolve: M = mSource,
) {
  const progress = environments.map((environment) => ({
    label: environment.label,
    ...usageEnvironmentProgress(environment, refreshing),
  }));
  const waiting = progress.filter(({ phase }) => phase === "loading" || phase === "stale");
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
