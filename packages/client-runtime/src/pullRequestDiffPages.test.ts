import type { PullRequestDiffResult } from "@t3tools/contracts/pullRequest";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  advancePullRequestDiffRevalidation,
  applyPullRequestDiffPage,
  bumpPullRequestDiffRefresh,
  didPullRequestDiffRevisionMove,
  markPullRequestDiffContinuationRefreshed,
  needsPullRequestDiffContinuationRefresh,
  nextPullRequestDiffRevalidationCursor,
  pullRequestDiffRefreshAtom,
  pullRequestDiffScopeKey,
  resetPullRequestDiffPagination,
  startPullRequestDiffRevalidation,
} from "./pullRequestDiffPages.ts";

function page(
  path: string,
  nextCursor: string | null = null,
  extra?: Partial<PullRequestDiffResult>,
): PullRequestDiffResult {
  return {
    patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`,
    truncated: nextCursor !== null,
    nextCursor,
    ...extra,
  };
}

describe("pullRequestDiffPages", () => {
  it("retains unchanged pages including omittedFileStats and drops later pages on change", () => {
    const p1 = page("a.ts", "2", {
      withheldFilesReadable: true,
      omittedFileStats: [{ path: "big.ts", additions: 100, deletions: 20 }],
    });
    const p2 = page("b.ts", "3");
    const p3 = page("c.ts", null);
    let state = resetPullRequestDiffPagination("scope", "sha-1");
    state = applyPullRequestDiffPage(state, {
      key: "scope",
      headSha: "sha-1",
      cursor: null,
      result: p1,
    });
    state = applyPullRequestDiffPage(state, {
      key: "scope",
      headSha: "sha-1",
      cursor: "2",
      result: p2,
    });
    state = applyPullRequestDiffPage(state, {
      key: "scope",
      headSha: "sha-1",
      cursor: "3",
      result: p3,
    });
    const loaded = state.pages;
    expect(
      applyPullRequestDiffPage(state, {
        key: "scope",
        headSha: "sha-1",
        cursor: null,
        result: { ...p1 },
      }).pages,
    ).toBe(loaded);
    expect(
      applyPullRequestDiffPage(state, {
        key: "scope",
        headSha: "sha-1",
        cursor: null,
        result: {
          ...p1,
          omittedFileStats: [{ path: "big.ts", additions: 101, deletions: 20 }],
        },
      }).pages,
    ).toHaveLength(1);
    expect(
      applyPullRequestDiffPage(state, {
        key: "scope",
        headSha: "sha-1",
        cursor: null,
        result: { ...p1, withheldFilesReadable: false },
      }).pages,
    ).toHaveLength(1);

    const updatedP2 = page("b-updated.ts", "3");
    const revalidating = advancePullRequestDiffRevalidation(
      applyPullRequestDiffPage(startPullRequestDiffRevalidation(state, "scope", "sha-1"), {
        key: "scope",
        headSha: "sha-1",
        cursor: null,
        result: { ...p1 },
      }),
    );
    const afterP2Change = applyPullRequestDiffPage(revalidating, {
      key: "scope",
      headSha: "sha-1",
      cursor: "2",
      result: updatedP2,
    }).pages;
    expect(afterP2Change.map((entry) => entry.cursor)).toEqual([null, "2"]);
    expect(afterP2Change[1]?.result).toBe(updatedP2);
  });

  it("walks loaded continuation pages sequentially on background refresh when earlier pages are unchanged", () => {
    const p1 = page("a.ts", "2");
    const p2 = page("b.ts", "3");
    const p3Before = page("c.ts", null);
    const p3After = page("c-updated.ts", null);

    let state = resetPullRequestDiffPagination("scope", "sha-1");
    state = applyPullRequestDiffPage(state, {
      key: "scope",
      headSha: "sha-1",
      cursor: null,
      result: p1,
    });
    state = applyPullRequestDiffPage(state, {
      key: "scope",
      headSha: "sha-1",
      cursor: "2",
      result: p2,
    });
    state = applyPullRequestDiffPage(state, {
      key: "scope",
      headSha: "sha-1",
      cursor: "3",
      result: p3Before,
    });

    state = startPullRequestDiffRevalidation(state, "scope", "sha-1");
    expect(state.cursor).toBeNull();
    expect(state.pages).toHaveLength(3);
    expect(state.staleContinuations).toBe(true);
    expect(state.revalidatingCurrent).toBe(true);
    expect(state.revalidatingCursors).toEqual(["2", "3"]);
    expect(nextPullRequestDiffRevalidationCursor(state)).toBeNull();
    // Advancing while the current page or a first-page refresh is still in flight preserves queued cursors.
    expect(advancePullRequestDiffRevalidation(state)).toBe(state);
    const pendingRefreshState = {
      ...state,
      revalidatingCurrent: false,
      pendingFirstPageRefresh: true,
    };
    expect(advancePullRequestDiffRevalidation(pendingRefreshState)).toBe(pendingRefreshState);

    state = applyPullRequestDiffPage(state, {
      key: "scope",
      headSha: "sha-1",
      cursor: null,
      result: { ...p1 },
    });
    expect(state.revalidatingCurrent).toBe(false);
    expect(nextPullRequestDiffRevalidationCursor(state)).toBe("2");

    state = advancePullRequestDiffRevalidation(state);
    expect(state.cursor).toBe("2");
    expect(state.revalidatingCurrent).toBe(true);
    expect(state.revalidatingCursors).toEqual(["3"]);

    state = applyPullRequestDiffPage(state, {
      key: "scope",
      headSha: "sha-1",
      cursor: "2",
      result: { ...p2 },
    });
    expect(nextPullRequestDiffRevalidationCursor(state)).toBe("3");

    state = advancePullRequestDiffRevalidation(state);
    expect(state.cursor).toBe("3");
    expect(state.revalidatingCurrent).toBe(true);
    expect(state.revalidatingCursors).toEqual([]);

    state = applyPullRequestDiffPage(state, {
      key: "scope",
      headSha: "sha-1",
      cursor: "3",
      result: p3After,
    });
    expect(state.revalidatingCurrent).toBe(false);
    expect(state.pages.map((entry) => entry.result)).toEqual([p1, p2, p3After]);
    expect(nextPullRequestDiffRevalidationCursor(state)).toBeNull();
  });

  it("drops later pages and stops revalidation when page 1 changes while keeping staleContinuations set", () => {
    const p1Before = page("a.ts", "2");
    const p2Before = page("b.ts", null);
    const p1After = page("a-updated.ts", "2");

    let state = resetPullRequestDiffPagination("scope", "sha-1");
    state = applyPullRequestDiffPage(state, {
      key: "scope",
      headSha: "sha-1",
      cursor: null,
      result: p1Before,
    });
    state = applyPullRequestDiffPage(state, {
      key: "scope",
      headSha: "sha-1",
      cursor: "2",
      result: p2Before,
    });

    state = startPullRequestDiffRevalidation(state, "scope", "sha-1");
    state = applyPullRequestDiffPage(state, {
      key: "scope",
      headSha: "sha-1",
      cursor: null,
      result: p1After,
    });

    expect(state.pages).toEqual([{ cursor: null, result: p1After }]);
    expect(state.revalidatingCursors).toEqual([]);
    expect(state.revalidatingCurrent).toBe(false);
    expect(state.staleContinuations).toBe(true);
  });

  it("restarts from page 1 when a continuation page changes outside sequential revalidation", () => {
    const p1 = page("a.ts", "2");
    const p2Before = page("b.ts", null);
    const p2After = page("b-after-reconnect.ts", null);

    let state = resetPullRequestDiffPagination("scope", "sha-1");
    state = applyPullRequestDiffPage(state, {
      key: "scope",
      headSha: "sha-1",
      cursor: null,
      result: p1,
    });
    state = applyPullRequestDiffPage(state, {
      key: "scope",
      headSha: "sha-1",
      cursor: "2",
      result: p2Before,
    });

    state = applyPullRequestDiffPage(state, {
      key: "scope",
      headSha: "sha-1",
      cursor: "2",
      result: p2After,
    });
    expect(state.cursor).toBeNull();
    expect(state.pages).toEqual([{ cursor: null, result: p1 }]);
    expect(state.staleContinuations).toBe(true);
    expect(state.revalidatingCurrent).toBe(true);
    expect(state.pendingFirstPageRefresh).toBe(true);
  });

  it("detects revision movement on continuation cursors for mobile diff hooks", () => {
    const p1 = page("a.ts", "2");
    const p2 = page("b.ts", null);
    const pages = [
      { cursor: null, result: p1 },
      { cursor: "2", result: p2 },
    ];

    expect(didPullRequestDiffRevisionMove(pages, null, page("a-new.ts", "2"), null)).toBe(false);
    expect(didPullRequestDiffRevisionMove(pages, "2", { ...p1 }, { ...p2 })).toBe(false);
    expect(didPullRequestDiffRevisionMove(pages, "2", page("a-new.ts", "2"), { ...p2 })).toBe(true);
    expect(didPullRequestDiffRevisionMove(pages, "2", { ...p1 }, page("b-new.ts", null))).toBe(
      true,
    );
  });

  it("shares refresh generations and refreshed continuation cursors across screens", () => {
    const registry = AtomRegistry.make();
    try {
      const scope = pullRequestDiffScopeKey({
        environmentId: "env-1",
        projectId: "proj-1",
        host: "GitHub.com",
        repository: "acme/repo",
        number: 42,
      });
      expect(
        pullRequestDiffScopeKey({
          environmentId: "env-1",
          projectId: "proj-1",
          host: " github.com ",
          repository: "acme/repo",
          number: 42,
        }),
      ).toBe(scope);

      const atom = pullRequestDiffRefreshAtom(scope);
      expect(needsPullRequestDiffContinuationRefresh(registry.get(atom), false, "2")).toBe(false);

      expect(bumpPullRequestDiffRefresh(registry, scope)).toBe(1);
      expect(needsPullRequestDiffContinuationRefresh(registry.get(atom), false, "2")).toBe(true);

      markPullRequestDiffContinuationRefreshed(registry, scope, "2");
      expect(needsPullRequestDiffContinuationRefresh(registry.get(atom), false, "2")).toBe(false);
      expect(needsPullRequestDiffContinuationRefresh(registry.get(atom), false, "3")).toBe(true);

      // A subsequent refresh invalidates previously refreshed continuation cursors again.
      expect(bumpPullRequestDiffRefresh(registry, scope)).toBe(2);
      expect(needsPullRequestDiffContinuationRefresh(registry.get(atom), false, "2")).toBe(true);
    } finally {
      registry.dispose();
    }
  });
});
