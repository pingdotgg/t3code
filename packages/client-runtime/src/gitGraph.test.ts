import type { ReviewCommitGraphCommit, ReviewCommitGraphRef } from "@t3tools/contracts/review";
import { describe, expect, it } from "vite-plus/test";

import {
  appendCommitGraphPage,
  applyGitGraphPageResult,
  gitGraphRefBadgeColors,
  layoutGitGraph,
  orderCommitRefs,
  partitionCommitRefs,
  resolveGitGraphPageView,
} from "./gitGraph.ts";

const c = (
  sha: string,
  parents: readonly string[] = [],
  refs: readonly ReviewCommitGraphRef[] = [],
): ReviewCommitGraphCommit => ({
  sha,
  parents: [...parents],
  subject: sha,
  author: "Test",
  committedAt: "2026-01-01T00:00:00Z",
  refs: [...refs],
});

describe("layoutGitGraph", () => {
  it("lays out linear history in lane 0 with primary color 0", () => {
    const layout = layoutGitGraph([c("c", ["b"]), c("b", ["a"]), c("a")]);
    expect(layout.maxLanes).toBe(1);
    expect(
      layout.rows.map((row) => ({
        sha: row.kind === "commit" ? row.commit.sha : "uncommitted",
        lane: row.lane,
        colorIndex: row.colorIndex,
        incoming: row.incoming.map((edge) => edge.fromLane),
        passing: row.passing.map((lane) => lane.lane),
        outgoing: row.outgoing.map((edge) => edge.toLane),
        hasOffWindowParents: row.hasOffWindowParents,
      })),
    ).toEqual([
      {
        sha: "c",
        lane: 0,
        colorIndex: 0,
        incoming: [],
        passing: [],
        outgoing: [0],
        hasOffWindowParents: false,
      },
      {
        sha: "b",
        lane: 0,
        colorIndex: 0,
        incoming: [0],
        passing: [],
        outgoing: [0],
        hasOffWindowParents: false,
      },
      {
        sha: "a",
        lane: 0,
        colorIndex: 0,
        incoming: [0],
        passing: [],
        outgoing: [],
        hasOffWindowParents: false,
      },
    ]);
  });

  it("keeps the first-parent spine on lane 0 and converges side branches at the parent dot", () => {
    const layout = layoutGitGraph([
      c("m2", ["m1", "side2"], [{ name: "main", kind: "branch", isCurrent: true }]),
      c("side2", ["root"]),
      c("m1", ["root"]),
      c("root"),
    ]);
    expect(layout.maxLanes).toBe(2);
    expect(
      layout.rows.map((row) => [
        row.kind === "commit" ? row.commit.sha : "uncommitted",
        row.lane,
        row.colorIndex,
      ]),
    ).toEqual([
      ["m2", 0, 0],
      ["side2", 1, 1],
      ["m1", 0, 0],
      ["root", 0, 0],
    ]);
    expect(layout.rows[1]!.outgoing).toEqual([{ toLane: 1, colorIndex: 1 }]);
    expect(layout.rows[2]!.passing).toEqual([{ lane: 1, colorIndex: 1 }]);
    expect(layout.rows[3]!.incoming).toEqual([
      { fromLane: 0, colorIndex: 0 },
      { fromLane: 1, colorIndex: 1 },
    ]);
  });

  it("assigns distinct lineage colors when sequential branches reuse the same lane", () => {
    const layout = layoutGitGraph([
      c("m2", ["m1", "b2"], [{ name: "main", kind: "branch", isCurrent: true }]),
      c("b2", ["m1"]),
      c("m1", ["base", "b1"]),
      c("b1", ["base"]),
      c("base"),
    ]);
    expect(layout.maxLanes).toBe(2);
    expect(layout.rows[1]!.lane).toBe(1);
    expect(layout.rows[3]!.lane).toBe(1);
    expect(layout.rows[1]!.colorIndex).not.toBe(0);
    expect(layout.rows[3]!.colorIndex).not.toBe(0);
    expect(layout.rows[1]!.colorIndex).not.toBe(layout.rows[3]!.colorIndex);
  });

  it("does not attach uncommitted changes or primary spine to an unrelated branch when HEAD is off-window", () => {
    const layout = layoutGitGraph(
      [c("other2", ["other1"], [{ name: "feat/other", kind: "branch" }]), c("other1")],
      {
        headSha: "older-head-not-loaded",
        uncommitted: { fileCount: 2, stagedCount: 1, unstagedCount: 1, untrackedCount: 0 },
      },
    );
    expect(layout.rows[0]!.kind).toBe("uncommitted");
    expect(layout.rows[0]!.outgoing).toEqual([]);
    expect(layout.rows[0]!.hasOffWindowParents).toBe(true);
    expect(layout.rows[1]!.colorIndex).not.toBe(0);
    expect(layout.rows[1]!.incoming).toEqual([]);
  });

  it("ignores already-drawn parents so out-of-order commits never leak unclosed lanes", () => {
    const layout = layoutGitGraph([c("parent"), c("child-after-parent", ["parent"])], {
      headSha: "parent",
    });
    expect(layout.rows[1]!.outgoing).toEqual([]);
    expect(layout.rows[1]!.hasOffWindowParents).toBe(true);
  });

  it("caps active lanes to maxVisibleLanes even for pathological fan-out graphs", () => {
    const commits = Array.from({ length: 40 }, (_, index) => c(`b${index}`, ["root"]));
    commits.push(c("root"));
    const layout = layoutGitGraph(commits, { headSha: "root", maxVisibleLanes: 6 });
    expect(layout.maxLanes).toBeLessThanOrEqual(6);
    for (const row of layout.rows) {
      expect(row.lane).toBeLessThan(6);
      expect(row.passing.length).toBeLessThanOrEqual(6);
      // Overflow never leaves an unrelated passing rail drawn through the commit's own lane.
      expect(row.passing.some((p) => p.lane === row.lane)).toBe(false);
    }
  });

  it("does not promote a merge's second parent to the HEAD spine when the first parent is off-window", () => {
    const layout = layoutGitGraph([c("merge", ["off-window-p1", "p2"]), c("p2")], {
      headSha: "merge",
    });
    expect(layout.rows[0]!.hasOffWindowParents).toBe(true);
    expect(layout.rows[0]!.outgoing).toHaveLength(1);
    expect(layout.rows[0]!.outgoing[0]!.toLane).toBe(1);
    expect(layout.rows[0]!.outgoing[0]!.colorIndex).not.toBe(0);
  });

  it("prepends a synthetic uncommitted changes row connected with a dashed stem to HEAD", () => {
    const layout = layoutGitGraph(
      [
        c("diverged", ["main"], [{ name: "feat/wip", kind: "branch" }]),
        c("main", ["root"], [{ name: "main", kind: "branch", isCurrent: true }]),
        c("root"),
      ],
      {
        headSha: "main",
        uncommitted: { fileCount: 3, stagedCount: 1, unstagedCount: 1, untrackedCount: 1 },
      },
    );
    expect(layout.maxLanes).toBe(2);
    expect(layout.rows[0]!.kind).toBe("uncommitted");
    expect(layout.rows[0]!.lane).toBe(0);
    expect(layout.rows[0]!.outgoing).toEqual([{ toLane: 0, colorIndex: -1, dashed: true }]);
    expect(layout.rows[1]!.lane).toBe(1);
    expect(layout.rows[1]!.passing).toEqual([{ lane: 0, colorIndex: -1, dashed: true }]);
    expect(layout.rows[2]!.lane).toBe(0);
    expect(layout.rows[2]!.incoming).toEqual([
      { fromLane: 0, colorIndex: -1, dashed: true },
      { fromLane: 1, colorIndex: 1 },
    ]);
  });
});

describe("ref badge helpers and shared pagination state", () => {
  it("orders refs, collapses synced local+remote pairs, and colors branches by lane while keeping tags distinct", () => {
    const refs: ReviewCommitGraphRef[] = [
      { name: "origin/main", kind: "remote" },
      { name: "upstream/other", kind: "remote" },
      { name: "v1.0.0", kind: "tag" },
      { name: "feat/x", kind: "branch" },
      { name: "main", kind: "branch", isCurrent: true },
    ];
    expect(orderCommitRefs(refs).map((ref) => ref.name)).toEqual([
      "main",
      "feat/x",
      "v1.0.0",
      "origin/main",
      "upstream/other",
    ]);
    const partitioned = partitionCommitRefs(refs, 2);
    expect(partitioned.visible).toEqual([
      { ref: { name: "main", kind: "branch", isCurrent: true }, syncedRemotes: ["origin"] },
      { ref: { name: "feat/x", kind: "branch" }, syncedRemotes: [] },
    ]);
    expect(partitioned.overflow.map((badge) => badge.ref.name)).toEqual([
      "v1.0.0",
      "upstream/other",
    ]);
    expect(gitGraphRefBadgeColors({ name: "feat/x", kind: "branch" }, 2)).not.toEqual(
      gitGraphRefBadgeColors({ name: "main", kind: "branch", isCurrent: true }, 0),
    );
    expect(gitGraphRefBadgeColors({ name: "v1.0.0", kind: "tag" }, 2)).toEqual(
      gitGraphRefBadgeColors({ name: "v1.0.0", kind: "tag" }, 0),
    );
  });

  it("deduplicates overlapping commits and handles stale snapshots cleanly", () => {
    const page0 = {
      isRepo: true,
      headSha: "c3",
      commits: [c("c3"), c("c2")],
      truncated: true,
      snapshotToken: "tok-1",
    };
    expect(
      appendCommitGraphPage(page0.commits, [c("c2"), c("c1")]).map((item) => item.sha),
    ).toEqual(["c3", "c2", "c1"]);

    const nextState = applyGitGraphPageResult({
      scopeKey: "env:cwd:all",
      expectedSnapshotToken: "tok-1",
      baseCommits: page0.commits,
      nextPage: {
        isRepo: true,
        headSha: "c3",
        commits: [c("c1")],
        truncated: false,
        snapshotToken: "tok-1",
      },
    });
    expect(
      resolveGitGraphPageView(page0, nextState, "env:cwd:all").commits.map((x) => x.sha),
    ).toEqual(["c3", "c2", "c1"]);
    // When page0 refreshes with the same snapshot token but updated refs (e.g. branch switch on
    // the same HEAD commit), fresh page-0 metadata replaces stale commits while keeping older pages.
    const refreshedPage0 = {
      ...page0,
      commits: [c("c3", [], [{ name: "new-branch", kind: "branch", isCurrent: true }]), c("c2")],
    };
    const mergedRefresh = resolveGitGraphPageView(refreshedPage0, nextState, "env:cwd:all");
    expect(mergedRefresh.commits.map((x) => x.sha)).toEqual(["c3", "c2", "c1"]);
    expect(mergedRefresh.commits[0]!.refs).toEqual([
      { name: "new-branch", kind: "branch", isCurrent: true },
    ]);
    // Authoritative non-repo response discards previously accumulated commits.
    expect(
      resolveGitGraphPageView(
        { isRepo: false, headSha: null, commits: [], truncated: false },
        nextState,
        "env:cwd:all",
      ),
    ).toEqual({
      commits: [],
      hasMore: false,
      snapshotToken: undefined,
      loadMoreError: null,
      snapshotStale: false,
    });
    // When page0 refreshes with a new snapshot token, stale accumulated pages are discarded.
    expect(
      resolveGitGraphPageView(
        { ...page0, snapshotToken: "tok-2" },
        nextState,
        "env:cwd:all",
      ).commits.map((x) => x.sha),
    ).toEqual(["c3", "c2"]);

    const staleState = applyGitGraphPageResult({
      scopeKey: "env:cwd:all",
      expectedSnapshotToken: "tok-1",
      baseCommits: page0.commits,
      nextPage: {
        isRepo: true,
        headSha: "c4",
        commits: [],
        truncated: false,
        snapshotToken: "tok-2",
        snapshotStale: true,
      },
    });
    expect(staleState.snapshotStale).toBe(true);
    expect(resolveGitGraphPageView(page0, staleState, "env:cwd:all").hasMore).toBe(false);
  });
});
