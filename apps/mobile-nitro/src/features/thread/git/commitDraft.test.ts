import { describe, expect, it } from "@effect/vitest";

import {
  excludeListedFiles,
  pendingCreatedBranchForDraft,
  reconcileCommitSelectionBranch,
  type RetainedCommitDraft,
  settleRetainedCommitDraft,
} from "./commitDraft.ts";

describe("commitDraft", () => {
  const key = "env-1\u0000/repo";

  it("keeps a file excluded earlier out of the commit when it is not listed for Deselect all", () => {
    expect([...excludeListedFiles(new Set(["secret.env"]), [{ path: "a.ts" }])]).toEqual([
      "secret.env",
      "a.ts",
    ]);
  });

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
});
