import type { PullRequestChangeBreakdown } from "@t2code/contracts/pullRequest";
import { summarizeChangedFiles } from "@t2code/shared/changedFileKind";
import type { ProviderFileStats } from "@t2code/source-control-core/server/PullRequestProvider";

export function toChangeBreakdown(stats: ProviderFileStats): PullRequestChangeBreakdown {
  if (stats.truncated) return null;
  return summarizeChangedFiles(stats.files);
}
