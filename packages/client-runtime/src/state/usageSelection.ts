import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  USAGE_CONTRACT_VERSION,
  type UsageAccessRequest,
  type UsageBucket,
  type UsageProviderKind,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { withoutUsageProviders } from "./usage.ts";
import { mergeUsage, type EnvironmentUsage, type MergedUsage } from "@t3tools/shared/usageMerge";

/** One environment's answer for a usage window, as a usage page lists it. */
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

/** Adds up the environments that answered; `keepBucket` narrows each answer first. */
export function mergeAnsweredUsage(
  environments: readonly EnvironmentUsageStatus[],
  keepBucket?: (bucket: UsageBucket) => boolean,
): MergedUsage {
  const answered: EnvironmentUsage[] = environments.flatMap(({ environmentId, label, summary }) =>
    summary === null
      ? []
      : [
          {
            environmentId,
            label,
            summary:
              keepBucket === undefined
                ? summary
                : { ...summary, buckets: summary.buckets.filter(keepBucket) },
          },
        ],
  );
  return mergeUsage(answered, USAGE_CONTRACT_VERSION);
}

const NO_HIDDEN_PROVIDERS: ReadonlySet<UsageProviderKind> = new Set();

/** The selected environments (all for `null`) and their merged usage without hidden providers. */
export function selectEnvironmentUsage(
  environments: readonly EnvironmentUsageStatus[],
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  hiddenProviders: ReadonlySet<UsageProviderKind> = NO_HIDDEN_PROVIDERS,
) {
  const selectedEnvironments =
    selectedEnvironmentIds === null
      ? environments
      : environments.filter((environment) => selectedEnvironmentIds.has(environment.environmentId));
  return {
    environments,
    selectedEnvironmentIds,
    hiddenProviders,
    selectedEnvironments,
    merged: mergeAnsweredUsage(withoutUsageProviders(selectedEnvironments, hiddenProviders)),
  };
}

export function sameReadonlySet<T>(a: ReadonlySet<T> | null, b: ReadonlySet<T> | null): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

export interface UsageDisplaySnapshot<
  E extends Pick<EnvironmentUsageStatus, "summary" | "error"> = EnvironmentUsageStatus,
> {
  readonly window: UsageSummaryInput;
  readonly merged: MergedUsage;
  readonly environments: readonly E[];
}

export interface RetainedUsageSnapshot<
  E extends Pick<EnvironmentUsageStatus, "summary" | "error"> = EnvironmentUsageStatus,
> extends UsageDisplaySnapshot<E> {
  readonly selection: ReadonlySet<EnvironmentId> | null;
  readonly hidden: ReadonlySet<UsageProviderKind>;
}

/**
 * Retains the last answered usage snapshot across window rollovers while the new window is still
 * pending, dropping it immediately when environment selection or hidden providers change.
 */
export function selectNextRetainedUsage<
  E extends Pick<EnvironmentUsageStatus, "summary" | "error">,
>(input: {
  readonly previous: RetainedUsageSnapshot<E> | null;
  readonly window: UsageSummaryInput;
  readonly merged: MergedUsage;
  readonly selectedEnvironments: readonly E[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
}): {
  readonly isPending: boolean;
  readonly isPartial: boolean;
  readonly nextRetained: RetainedUsageSnapshot<E> | null;
  readonly shown: UsageDisplaySnapshot<E> | null;
} {
  const {
    previous,
    window,
    merged,
    selectedEnvironments,
    selectedEnvironmentIds,
    hiddenProviders,
  } = input;
  let answeredCount = 0;
  let stillReporting = 0;
  for (const environment of selectedEnvironments) {
    if (environment.summary !== null) {
      answeredCount += 1;
    } else if (environment.error === null) {
      stillReporting += 1;
    }
  }
  const isPending = answeredCount === 0 && stillReporting > 0;
  const isPartial = answeredCount > 0 && stillReporting > 0;
  const sameFilters =
    previous !== null &&
    sameReadonlySet(previous.selection, selectedEnvironmentIds) &&
    sameReadonlySet(previous.hidden, hiddenProviders);

  let nextRetained = previous;
  if (
    answeredCount > 0 &&
    (!sameFilters ||
      previous === null ||
      previous.merged !== merged ||
      previous.window !== window ||
      previous.environments !== selectedEnvironments)
  ) {
    nextRetained = {
      window,
      merged,
      environments: selectedEnvironments,
      selection: selectedEnvironmentIds,
      hidden: hiddenProviders,
    };
  }

  const kept = sameFilters ? previous : null;
  const fresh: UsageDisplaySnapshot<E> = {
    window,
    merged,
    environments: selectedEnvironments,
  };
  return {
    isPending,
    isPartial,
    nextRetained,
    shown: isPending ? kept : fresh,
  };
}
