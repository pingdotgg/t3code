import type { PullRequestChangeBreakdown } from "@dume/contracts/pullRequest";
import { summarizeChangedFiles } from "@dume/shared/changedFileKind";
import type { ProviderFileStats } from "@dume/source-control-core/server/PullRequestProvider";

export function toChangeBreakdown(stats: ProviderFileStats): PullRequestChangeBreakdown {
  if (stats.truncated) return null;
  return summarizeChangedFiles(stats.files);
}
