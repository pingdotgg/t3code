import type { PullRequestSummary, ThreadPullRequestLink } from "@t3tools/contracts";
import { comparePullRequestSummaries } from "@t3tools/client-runtime/state/pull-requests";
export function overlayWorkstreamPr(
  link: ThreadPullRequestLink,
  summary: PullRequestSummary | null,
): ThreadPullRequestLink {
  if (
    !summary ||
    (link.snapshot &&
      comparePullRequestSummaries(
        {
          state: link.snapshot.state,
          updatedAt: link.snapshot.updatedAt ?? "1970-01-01T00:00:00Z",
          observedAt: Date.parse(link.snapshot.syncedAt),
        },
        summary,
      ) < 0)
  )
    return link;
  return {
    ...link,
    snapshot: {
      ...link.snapshot,
      ...summary,
      isDraft: summary.isDraft ?? link.snapshot?.isDraft ?? false,
      syncedAt: new Date(summary.observedAt ?? Date.parse(summary.updatedAt)).toISOString(),
    },
  };
}
