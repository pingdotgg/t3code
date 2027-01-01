import { describe, expect, it } from "vite-plus/test";

import { normalizeBitbucketPullRequestRecord } from "./bitbucketPullRequests.ts";

const side = (branch: string, fullName?: string) => ({
  branch: { name: branch },
  ...(fullName === undefined ? {} : { repository: { full_name: fullName } }),
});
const record = (source: string | undefined, destination: string | undefined) =>
  normalizeBitbucketPullRequestRecord({
    id: 42,
    title: "Change",
    links: { html: { href: "https://bitbucket.org/new/repo/pull-requests/42" } },
    source: side("feature", source),
    destination: side("main", destination),
  });

describe("normalizeBitbucketPullRequestRecord", () => {
  // Branch lookup accepts a checkout's own pull request under a stale remote name only when the
  // host says the head is in the same repository.
  it("says whether the head is in the same repository only when both are named", () => {
    expect(record("new/repo", "new/repo").isCrossRepository).toBe(false);
    expect(record("fork/repo", "new/repo").isCrossRepository).toBe(true);
    expect(record("new/repo", undefined)).not.toHaveProperty("isCrossRepository");
    expect(record(undefined, "new/repo")).not.toHaveProperty("isCrossRepository");
  });
});
