import { SourceControlProviderKind } from "@t3tools/contracts";
import {
  ProjectId,
  ThreadId,
  type PullRequestSummary,
  type ThreadPullRequestLink,
  type VcsStatusResult,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "@effect/vitest";

import {
  resolveDisplayedThreadPr,
  resolveDisplayedThreadPrProvider,
} from "./ThreadStatusIndicators";
import { newestPullRequestSummary } from "../state/pullRequests";
import { sharedCheckoutPullRequestKeys } from "../sharedCheckoutPullRequests";

function status(overrides: Partial<VcsStatusResult> = {}): VcsStatusResult {
  return {
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: "feature/current",
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    pr: {
      number: 42,
      title: "PR branch",
      url: "https://github.com/pingdotgg/t3code/pull/42",
      baseRef: "main",
      headRef: "feature/current",
      state: "open",
    },
    ...overrides,
  };
}

function mergedFeaturePr(): NonNullable<VcsStatusResult["pr"]> {
  return {
    number: 42,
    title: "Feature PR",
    url: "https://github.com/pingdotgg/t3code/pull/42",
    baseRef: "main",
    headRef: "feature/current",
    state: "merged",
  };
}

function pullRequestSummary(
  state: PullRequestSummary["state"],
  updatedAt: string,
): PullRequestSummary {
  return {
    provider: SourceControlProviderKind.make("github"),
    projectId: ProjectId.make("project-1"),
    repository: "pingdotgg/t3code",
    number: 42,
    title: "Feature PR",
    url: "https://github.com/pingdotgg/t3code/pull/42",
    state,
    headBranch: "feature/current",
    baseBranch: "main",
    updatedAt,
  };
}

describe("shared pull request state", () => {
  it("never lets a stale open response regress a merged observation", () => {
    const merged = pullRequestSummary("merged", "2026-09-03T01:01:00.000Z");
    const staleOpen = pullRequestSummary("open", "2026-09-03T01:00:00.000Z");

    expect(newestPullRequestSummary(merged, staleOpen)).toBe(merged);
  });

  it("accepts a newer open state after a closed pull request is reopened", () => {
    const closed = pullRequestSummary("closed", "2026-09-03T01:00:00.000Z");
    const reopened = pullRequestSummary("open", "2026-09-03T01:01:00.000Z");

    expect(newestPullRequestSummary(closed, reopened)).toBe(reopened);
  });
});

describe("resolveDisplayedThreadPr", () => {
  const featureBranch = "feature/current";
  const mergedPr = mergedFeaturePr();
  const linkedPullRequest = {
    projectId: ProjectId.make("project-1"),
    repository: "pingdotgg/t3code",
    number: 42,
    url: "https://github.com/pingdotgg/t3code/pull/42",
  };
  const provider = {
    kind: SourceControlProviderKind.make("github"),
    name: "GitHub",
    baseUrl: "https://github.com",
  };

  it("shows a linked pull request when the checkout has a different branch", () => {
    const input = {
      threadBranch: "feature/other",
      gitStatus: status({ refName: "feature/other", pr: null }),
      linkedPullRequest,
      linkedPullRequestStatus: { pr: mergedPr, sourceControlProvider: provider },
    };

    expect(resolveDisplayedThreadPr(input)).toEqual(mergedPr);
    expect(resolveDisplayedThreadPrProvider(input)).toEqual(provider);
  });

  it.each(["open", "merged", "closed"] as const)(
    "only shows an unlinked branch PR while open (state=%s)",
    (state) => {
      const branchPr = { ...mergedPr, state };
      const input = {
        threadBranch: featureBranch,
        gitStatus: status({ pr: branchPr, sourceControlProvider: provider }),
      };

      expect(resolveDisplayedThreadPr(input)).toEqual(state === "open" ? branchPr : null);
      expect(resolveDisplayedThreadPrProvider(input)).toEqual(
        state === "open" ? provider : undefined,
      );
    },
  );

  it("hides a shared-checkout branch PR only from threads that did not link it", () => {
    const branchPr = { ...mergedPr, state: "open" as const };
    const link: ThreadPullRequestLink = {
      host: "github.com",
      repository: "pingdotgg/t3code",
      number: branchPr.number,
      url: branchPr.url,
      source: "agent",
      linkedAt: "2026-09-03T00:00:00.000Z",
      snapshot: null,
      stack: null,
    };
    const shell = (overrides: {
      worktreePath?: string | null;
      archivedAt?: DateTime.Utc | null;
      relationshipToParent?: "subagent" | null;
      pullRequests?: ReadonlyArray<ThreadPullRequestLink>;
    }) => ({
      projectId: linkedPullRequest.projectId,
      worktreePath: overrides.worktreePath ?? null,
      archivedAt: overrides.archivedAt ?? null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: overrides.relationshipToParent ?? null,
        rootThreadId: ThreadId.make("thread"),
      },
      pullRequests: overrides.pullRequests ?? [],
    });
    const keysOf = (threads: ReadonlyArray<ReturnType<typeof shell>>) =>
      sharedCheckoutPullRequestKeys(threads, linkedPullRequest.projectId);
    const displayed = (
      keys: ReadonlySet<string>,
      pullRequests: ReadonlyArray<ThreadPullRequestLink> = [],
    ) =>
      resolveDisplayedThreadPr({
        threadBranch: featureBranch,
        gitStatus: status({ pr: branchPr, sourceControlProvider: provider }),
        pullRequests,
        sharedCheckoutPullRequestKeys: keys,
      });

    // Opened outside the app and linked by nobody: every thread on the branch still shows it.
    expect(displayed(keysOf([shell({}), shell({})]))).toEqual(branchPr);
    const owned = keysOf([shell({ pullRequests: [link] }), shell({})]);
    expect(displayed(owned)).toBeNull();
    expect(displayed(owned, [link])).toEqual(branchPr);
    // Only unarchived threads of this project that work in its own checkout own a pull request.
    for (const other of [
      shell({ pullRequests: [link], worktreePath: "/worktrees/a" }),
      shell({ pullRequests: [link], archivedAt: DateTime.makeUnsafe("2026-09-04T00:00:00.000Z") }),
      shell({ pullRequests: [link], relationshipToParent: "subagent" }),
      { ...shell({ pullRequests: [link] }), projectId: ProjectId.make("project-2") },
      shell({ pullRequests: [{ ...link, source: "stack-dismissed" as const }] }),
    ]) {
      expect(displayed(keysOf([other]))).toEqual(branchPr);
    }
  });

  it("hides the open branch PR once it is unlinked from the thread", () => {
    const branchPr = { ...mergedPr, state: "open" as const };
    const dismissed = {
      host: "github.com",
      repository: "pingdotgg/t3code",
      number: branchPr.number,
      url: branchPr.url,
      source: "stack-dismissed" as const,
      linkedAt: "2026-09-03T00:00:00.000Z",
      snapshot: null,
      stack: null,
    };
    expect(
      resolveDisplayedThreadPr({
        threadBranch: featureBranch,
        gitStatus: status({ pr: branchPr }),
        pullRequests: [dismissed],
      }),
    ).toBeNull();
  });

  it("never attaches a PR reported by main to the feature thread", () => {
    const mainPr = {
      number: 99,
      title: "Unrelated main PR",
      url: "https://github.com/pingdotgg/t3code/pull/99",
      baseRef: "develop",
      headRef: "main",
      state: "merged" as const,
    };
    expect(
      resolveDisplayedThreadPr({
        threadBranch: featureBranch,
        gitStatus: status({ refName: "main", pr: mainPr }),
      }),
    ).toBeNull();
  });
});
