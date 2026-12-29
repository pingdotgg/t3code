import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  USAGE_CONTRACT_VERSION,
  type UsageAccessRequest,
  type UsageBucket,
  type UsageProviderKind,
  type UsageSummary,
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
  /** Often offline and not answering while another machine can, see `leftOutEnvironmentIds`. */
  readonly isLeftOut?: boolean;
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
