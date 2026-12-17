import { makeThreadPullRequests } from "@t3tools/source-control-core/shared/threadPullRequests";

import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

export { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";

export const {
  normalizeThreadPullRequestKey,
  legacyThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestKeyOf,
  resolveThreadPullRequestChains,
  threadPullRequestsOf,
  applyThreadPullRequestLinkUpdate,
} = makeThreadPullRequests(sourceControlDefinitions);

// Status sync can lag behind a PR opened on this branch.
export const newlyOpenedBranchPullRequest = (
  links: ReturnType<typeof threadPullRequestsOf>,
  branch: string | null,
) =>
  links.findLast(
    (link) =>
      link.source === "created" && (link.snapshot === null || link.snapshot.headBranch === branch),
  );
