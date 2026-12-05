import type { PullRequestChangeBreakdown } from "@l3tools/contracts";
import { summarizeChangedFiles } from "@l3tools/shared/changedFileKind";
import type { ProviderFileStats } from "@l3tools/source-control-core/server/PullRequestProvider";

export function toChangeBreakdown(stats: ProviderFileStats): PullRequestChangeBreakdown {
  if (stats.truncated) return null;
  return summarizeChangedFiles(stats.files);
}
