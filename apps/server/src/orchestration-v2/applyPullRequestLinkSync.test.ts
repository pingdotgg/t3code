import type { ThreadPullRequestLink, ThreadPullRequestSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { applyPullRequestLinkSync } from "./applyPullRequestLinkSync.ts";

const snapshot: ThreadPullRequestSnapshot = {
  state: "open",
  title: "Add items",
  headBranch: "feature",
  baseBranch: "main",
  isDraft: false,
  updatedAt: "2026-12-02T00:00:00.000Z",
  syncedAt: "2026-12-02T12:00:00.000Z",
  closedAt: null,
  mergedAt: null,
};

const link = (
  overrides: Partial<ThreadPullRequestLink> & Pick<ThreadPullRequestLink, "repository" | "url">,
): ThreadPullRequestLink => ({
  host: "git.example.test",
  number: 9,
  source: "agent",
  linkedAt: "2026-12-02T10:00:00.000Z",
  snapshot: null,
  stack: null,
  ...overrides,
});

describe("applyPullRequestLinkSync", () => {
  it("keeps the stored URL when the host does not send one", () => {
    const existing = link({
      repository: "org/repo",
      url: "https://git.example.test/org/repo/pulls/9",
    });
    const [updated] = applyPullRequestLinkSync([existing], existing, {
      snapshot,
      stack: null,
    });
    expect(updated?.url).toBe(existing.url);
    expect(updated?.repository).toBe("org/repo");
    expect(updated?.snapshot).toEqual(snapshot);
  });

  it("stores the forge html_url in place of a URL that dropped the server subpath", () => {
    const existing = link({
      repository: "org/repo",
      url: "https://git.example.test/org/repo/pulls/9",
    });
    const htmlUrl = "https://git.example.test/gitea/org/repo/pulls/9";
    const [updated] = applyPullRequestLinkSync([existing], existing, {
      url: htmlUrl,
      snapshot,
      stack: null,
    });
    expect(updated?.url).toBe(htmlUrl);
    expect(updated?.repository).toBe("gitea/org/repo");
    expect(updated?.number).toBe(9);
    expect(updated?.snapshot).toEqual(snapshot);
  });

  it("folds a missing-subpath link into one already keyed from the html_url", () => {
    const stale = link({
      repository: "org/repo",
      url: "https://git.example.test/org/repo/pulls/9",
    });
    const current = link({
      repository: "gitea/org/repo",
      url: "https://git.example.test/gitea/org/repo/pulls/9",
      source: "manual",
    });
    const htmlUrl = "https://git.example.test/gitea/org/repo/pulls/9";
    const next = applyPullRequestLinkSync([stale, current], stale, {
      url: htmlUrl,
      snapshot,
      stack: null,
    });
    expect(next).toHaveLength(1);
    expect(next[0]?.repository).toBe("gitea/org/repo");
    expect(next[0]?.url).toBe(htmlUrl);
    expect(next[0]?.source).toBe("manual");
    expect(next[0]?.snapshot).toEqual(snapshot);
  });
});
