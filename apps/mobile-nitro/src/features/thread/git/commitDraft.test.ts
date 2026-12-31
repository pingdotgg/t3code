import { describe, expect, it } from "@effect/vitest";

import {
  pendingCreatedBranchForDraft,
  reconcileCommitSelectionBranch,
  clearRetainedCommitDraft,
  shouldClearRetainedCommitDraft,
  type RetainedCommitDraft,
  settleRetainedCommitDraft,
} from "./commitDraft.ts";

describe("commitDraft", () => {
  const key = "env-1\u0000/repo";

  it("preserves excluded files when a failed feature-branch commit leaves the new branch checked out", () => {
    const excluded = new Set(["later.ts"]);
    const submitted: RetainedCommitDraft = {
      refName: "main",
      commitMessage: "feat: partial commit",
      excluded,
      createdBranch: null,
    };
    const inFlight = new Map<string, RetainedCommitDraft>([[key, submitted]]);

    // While the feature-branch commit is still running, status switching to the new branch waits.
    const inFlightPending = pendingCreatedBranchForDraft({
      retained: inFlight.get(key),
      consumedTransfer: undefined,
      selectionBranch: "main",
    });
    expect(inFlightPending).toBeNull();
    expect(
      reconcileCommitSelectionBranch({
        selectionBranch: "main",
        statusRefName: "feature/retry",
        isAwaitingBranchFiles: false,
        pendingCreatedBranch: inFlightPending,
      }),
    ).toBeNull();

    // After action_failed reports createdBranch, the retained draft keeps message and exclusions.
    const settled = settleRetainedCommitDraft(inFlight, key, submitted, {
      commitCreated: false,
      checkedOutBranch: "feature/retry",
      priorCreatedBranch: undefined,
    });
    const retained = settled.get(key);
    expect(retained).toEqual({
      refName: "main",
      commitMessage: "feat: partial commit",
      excluded,
      createdBranch: "feature/retry",
    });

    // Reopening while full status is still awaiting the new branch waits without clearing.
    const pendingCreatedBranch = pendingCreatedBranchForDraft({
      retained,
      consumedTransfer: undefined,
      selectionBranch: "main",
    });
    expect(pendingCreatedBranch).toBe("feature/retry");
    expect(
      reconcileCommitSelectionBranch({
        selectionBranch: "main",
        statusRefName: "feature/retry",
        isAwaitingBranchFiles: true,
        pendingCreatedBranch,
      }),
    ).toBeNull();

    // Once status settles on createdBranch, selectionBranch transfers and exclusions stay intact.
    expect(
      reconcileCommitSelectionBranch({
        selectionBranch: "main",
        statusRefName: "feature/retry",
        isAwaitingBranchFiles: false,
        pendingCreatedBranch,
      }),
    ).toEqual({
      nextBranch: "feature/retry",
      clearExcluded: false,
    });

    // Switching to an unrelated branch still clears exclusions.
    expect(
      reconcileCommitSelectionBranch({
        selectionBranch: "main",
        statusRefName: "other-branch",
        isAwaitingBranchFiles: false,
        pendingCreatedBranch,
      }),
    ).toEqual({
      nextBranch: "other-branch",
      clearExcluded: true,
    });

    // Once consumed, a subsequent branch switch clears exclusions.
    expect(
      pendingCreatedBranchForDraft({
        retained,
        consumedTransfer: retained,
        selectionBranch: "main",
      }),
    ).toBeUndefined();
  });

  it("clears the retained draft on commit success and ignores superseded submissions", () => {
    const first: RetainedCommitDraft = {
      refName: "main",
      commitMessage: "first",
      excluded: new Set(["a.ts"]),
      createdBranch: null,
    };
    const second: RetainedCommitDraft = {
      refName: "main",
      commitMessage: "second",
      excluded: new Set(["b.ts"]),
      createdBranch: undefined,
    };

    const withSecond = new Map<string, RetainedCommitDraft>([[key, second]]);
    expect(
      settleRetainedCommitDraft(withSecond, key, first, {
        commitCreated: true,
        checkedOutBranch: undefined,
        priorCreatedBranch: undefined,
      }),
    ).toBe(withSecond);

    const cleared = settleRetainedCommitDraft(withSecond, key, second, {
      commitCreated: true,
      checkedOutBranch: undefined,
      priorCreatedBranch: undefined,
    });
    expect(cleared.has(key)).toBe(false);
  });

  it.each([
    { action: "commit_push", phase: "push" },
    { action: "commit_push_pr", phase: "pr" },
  ])("clears a draft when $action fails after $phase", (input) => {
    expect(shouldClearRetainedCommitDraft({ ...input, commitCreated: false })).toBe(true);
  });

  it("keeps a draft when the commit phase fails", () => {
    expect(
      shouldClearRetainedCommitDraft({ action: "commit", phase: "commit", commitCreated: false }),
    ).toBe(false);
  });

  it("removes only the consumed checkout draft", () => {
    const draft: RetainedCommitDraft = {
      refName: "main",
      excluded: new Set(),
      commitMessage: "old",
      createdBranch: undefined,
    };
    const entries = new Map([
      [key, draft],
      ["env-1\u0000/other", draft],
    ]);
    const newer = { ...draft, commitMessage: "new" };
    expect(clearRetainedCommitDraft(new Map([[key, newer]]), key, draft)).toEqual(
      new Map([[key, newer]]),
    );
    const cleared = clearRetainedCommitDraft(entries, key, draft);
    expect(cleared.has(key)).toBe(false);
    expect(cleared.has("env-1\u0000/other")).toBe(true);
  });
});
