import { EnvironmentId, ProviderInstanceId, RunId, type VcsRef } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { dedupeRemoteBranchesWithLocalMatches } from "@t3tools/shared/git";
import {
  CONTEXT_STRIP_BRANCH_LABEL_BUDGET_PX,
  CONTEXT_STRIP_OTHER_LABEL_BUDGET_PX,
  isWorktreeChangeBlocked,
  recallCheckoutRefIsRemote,
  recallDefaultWorktreeBase,
  rememberCheckoutRefIsRemote,
  rememberDefaultWorktreeBase,
  resetSessionBranchToolbarMemoryForTests,
  resolveBranchSelectionTarget,
  resolveContextStripLabelDemand,
  resolveContextStripLabelsCompact,
  resolveDraftEnvModeAfterBranchChange,
  resolveEnvironmentSelectionAfterBranchChange,
  resolveBranchToolbarValue,
  resolveConfirmedSelectedRef,
  resolveLocalCheckoutBranchMismatch,
  resolveLocalDefaultWorktreeBase,
  resolvePreviousWorktreeAvailability,
  sanitizeNewRefName,
  shouldIncludeBranchPickerItem,
  shouldPreserveWorktreeBaseBranch,
  shouldShowComposerContextStrip,
  shouldShowComposerContextTrailing,
  isBranchHoldCurrent,
} from "./BranchToolbar.logic";
import { GitCommandError } from "@t3tools/contracts";
import { toBranchActionErrorMessage } from "./BranchToolbar.logic";
import { mSource } from "gt-react";

it.each([
  { branch: null, allowed: false, lookupPending: true, lookupHasData: false, preserve: false },
  { branch: "main", allowed: true, lookupPending: true, lookupHasData: true, preserve: true },
  {
    branch: "feature/task",
    allowed: false,
    lookupPending: true,
    lookupHasData: false,
    preserve: true,
  },
  {
    branch: "feature/task",
    allowed: false,
    lookupPending: true,
    lookupHasData: true,
    preserve: false,
  },
  {
    branch: "feature/task",
    allowed: false,
    lookupPending: false,
    lookupHasData: false,
    preserve: false,
  },
])("preserves a worktree base only while allowed or awaiting its first lookup: %j", (input) => {
  expect(shouldPreserveWorktreeBaseBranch(input)).toBe(input.preserve);
});

describe("toBranchActionErrorMessage", () => {
  it("shows a Git failure's detail without the operation and cwd", () => {
    const error = new GitCommandError({
      operation: "GitVcsDriver.switchRef.checkout",
      command: "git",
      cwd: "/tmp/repo",
      detail: "Commit, stash, or discard them, then switch again.",
    });

    expect(toBranchActionErrorMessage(error, mSource)).toBe(
      "Commit, stash, or discard them, then switch again.",
    );
    expect(toBranchActionErrorMessage(new Error("boom"), mSource)).toBe("boom");
  });
});

describe("resolveDraftEnvModeAfterBranchChange", () => {
  it("switches to local mode when returning from an existing worktree to the main worktree", () => {
    expect(
      resolveDraftEnvModeAfterBranchChange({
        nextWorktreePath: null,
        currentWorktreePath: "/repo/.t3/worktrees/feature-a",
        effectiveEnvMode: "worktree",
      }),
    ).toBe("local");
  });

  it("uses worktree mode when selecting a ref already attached to a worktree", () => {
    expect(
      resolveDraftEnvModeAfterBranchChange({
        nextWorktreePath: "/repo/.t3/worktrees/feature-a",
        currentWorktreePath: null,
        effectiveEnvMode: "local",
      }),
    ).toBe("worktree");
  });
});

describe("resolveEnvironmentSelectionAfterBranchChange", () => {
  it.each([
    ["a remote base keeps Auto balance", false, true, undefined, "auto"],
    ["a remote base keeps a hand-picked machine", false, true, "manual", "manual"],
    ["the default base fill keeps Auto balance", true, false, "auto", "auto"],
    ["a local branch pins its machine", false, false, "auto", "manual"],
  ] as const)("%s", (_label, automatic, remoteBase, current, expected) => {
    expect(resolveEnvironmentSelectionAfterBranchChange({ automatic, remoteBase, current })).toBe(
      expected,
    );
  });
});

describe("resolveBranchToolbarValue", () => {
  it.each([
    ["the checkout's branch", "local", null, "feature", "feature"],
    ["the thread's branch until status loads", "local", null, undefined, "main"],
    ["the new worktree's base, not the checkout's", "worktree", null, null, "main"],
  ] as const)("shows %s", (_label, envMode, activeWorktreePath, currentGitBranch, expected) => {
    expect(
      resolveBranchToolbarValue({
        envMode,
        activeWorktreePath,
        activeThreadBranch: "main",
        currentGitBranch,
      }),
    ).toBe(expected);
  });
});

describe("resolveLocalCheckoutBranchMismatch", () => {
  it("detects when a local thread is associated with a different branch than the checkout", () => {
    expect(
      resolveLocalCheckoutBranchMismatch({
        effectiveEnvMode: "local",
        activeWorktreePath: null,
        activeThreadBranch: "feature/thread",
        currentGitBranch: "feature/current",
      }),
    ).toEqual({
      threadBranch: "feature/thread",
      currentBranch: "feature/current",
    });
  });
});

describe("dedupeRemoteBranchesWithLocalMatches", () => {
  it.each([
    ["feature/demo", "origin/feature/demo", true],
    ["feature/demo", "feature/demo", false],
  ])("filters origin ref %s / %s (hidden: %s)", (localName, remoteName, hidden) => {
    const input: VcsRef[] = [
      {
        name: localName,
        current: false,
        isDefault: false,
        worktreePath: null,
      },
      {
        name: remoteName,
        isRemote: true,
        remoteName: "origin",
        current: false,
        isDefault: false,
        worktreePath: null,
      },
      {
        name: "origin/feature/remote-only",
        isRemote: true,
        remoteName: "origin",
        current: false,
        isDefault: false,
        worktreePath: null,
      },
    ];

    const result = dedupeRemoteBranchesWithLocalMatches(input);
    const expected = hidden ? [input[0], input[2]] : input;
    expect(result).toEqual(expected);
    for (const [index, ref] of result.entries()) {
      expect(ref).toBe(expected[index]);
    }
  });
});

describe("resolveBranchSelectionTarget", () => {
  it("reuses an existing secondary worktree for the selected ref", () => {
    expect(
      resolveBranchSelectionTarget({
        activeProjectCwd: "/repo/nested-checkout/packages/app",
        activeProjectCheckoutRoot: "/repo/nested-checkout",
        activeWorktreePath: null,
        refName: { isDefault: true, worktreePath: "/repo" },
      }),
    ).toEqual({
      checkoutCwd: "/repo",
      nextWorktreePath: "/repo",
      reuseExistingWorktree: true,
      staysInActiveCheckout: false,
    });
    expect(
      resolveBranchSelectionTarget({
        activeProjectCwd: "/repo",
        activeWorktreePath: "/repo/.t3/worktrees/feature-a",
        refName: {
          isDefault: false,
          worktreePath: "/repo/.t3/worktrees/feature-b",
        },
      }),
    ).toEqual({
      checkoutCwd: "/repo/.t3/worktrees/feature-b",
      nextWorktreePath: "/repo/.t3/worktrees/feature-b",
      reuseExistingWorktree: true,
      staysInActiveCheckout: false,
    });
  });

  it("switches back to the main repo when the ref already lives there", () => {
    // A subdirectory project's own checkout is reported at the repository root.
    // The checkout root is undefined until the project's status loads.
    for (const [activeProjectCwd, activeWorktreePath, activeProjectCheckoutRoot] of [
      ["/repo", "/repo/.t3/worktrees/feature-a", "/repo"],
      ["/repo/packages/app", "/repo/.t3/worktrees/feature-a", "/repo"],
      ["/repo/packages/app", null, "/repo"],
      ["/repo/packages/app", "/repo/.t3/worktrees/feature-a", undefined],
      ["/repo/packages/app", null, undefined],
    ] as const) {
      expect(
        resolveBranchSelectionTarget({
          activeProjectCwd,
          activeProjectCheckoutRoot,
          activeWorktreePath,
          refName: {
            isDefault: true,
            worktreePath: "/repo",
          },
        }),
      ).toEqual({
        checkoutCwd: "/repo",
        nextWorktreePath: null,
        reuseExistingWorktree: true,
        // A ref listed in the thread's own checkout may be stale, so it is checked out, not assumed.
        staysInActiveCheckout: activeWorktreePath === null,
      });
    }
  });

  it("keeps checkout in the current worktree for non-default refs", () => {
    expect(
      resolveBranchSelectionTarget({
        activeProjectCwd: "/repo",
        activeWorktreePath: "/repo/.t3/worktrees/feature-a",
        refName: {
          isDefault: false,
          worktreePath: null,
        },
      }),
    ).toEqual({
      checkoutCwd: "/repo/.t3/worktrees/feature-a",
      nextWorktreePath: "/repo/.t3/worktrees/feature-a",
      reuseExistingWorktree: false,
      staysInActiveCheckout: true,
    });
  });
});

describe("isWorktreeChangeBlocked", () => {
  const runtime = (status: "preparing" | "running" | "completed") => ({
    status,
    activeRunId: status === "completed" ? null : RunId.make("run"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: null,
    lastError: null,
  });

  it.each([
    ["preparing", "/repo/wt-a", null, true],
    ["running", "/repo/wt-a", "/repo/wt-b", true],
    ["running", "/repo/wt-a", "/repo/wt-a", false],
    ["completed", "/repo/wt-a", null, false],
  ] as const)(
    "a %s turn moving %s -> %s is blocked: %s",
    (status, currentWorktreePath, nextWorktreePath, blocked) => {
      expect(
        isWorktreeChangeBlocked({
          runtime: runtime(status),
          currentWorktreePath,
          nextWorktreePath,
        }),
      ).toBe(blocked);
    },
  );
});

describe("shouldIncludeBranchPickerItem", () => {
  it("matches a Greek branch when the lowercased query ends in final sigma", () => {
    for (const normalizedQuery of ["feature/ΟΣ".toLowerCase(), "feature/οσ"]) {
      expect(
        shouldIncludeBranchPickerItem({
          itemValue: "feature/ΟΣΑ",
          normalizedQuery,
          createBranchItemValue: null,
          checkoutPullRequestItemValue: null,
        }),
      ).toBe(true);
    }
  });
});

describe("isBranchHoldCurrent", () => {
  const environmentId = EnvironmentId.make("env-a");
  const hold = {
    branch: "feature",
    environmentId,
    checkouts: [{ cwd: "/repo", replaces: "main" }],
  };
  const current = { canonicalBranch: "main", environmentId, cwd: "/repo" };

  it("keeps showing the checked-out branch while status still reports the old one", () => {
    expect(isBranchHoldCurrent(hold, current)).toBe(true);
  });

  it("lets go once status moves, even to a different branch than the checkout", () => {
    for (const canonicalBranch of ["feature", "other", null]) {
      expect(isBranchHoldCurrent(hold, { ...current, canonicalBranch })).toBe(false);
    }
  });
});

describe("sanitizeNewRefName", () => {
  it("collapses a run of whitespace into a single dash", () => {
    expect(sanitizeNewRefName("new   branch")).toBe("new-branch");
  });
});

describe("shouldShowComposerContextStrip", () => {
  it("hides the duplicate strip in active threads only when the inline details panel covers its controls, while keeping draft strips visible", () => {
    const base = {
      persistInActiveThreads: true,
      hasActiveProject: true,
      isGitRepo: true,
      showEnvironmentIndicator: false,
    };
    expect(
      shouldShowComposerContextStrip({
        ...base,
        isDraftHeroState: false,
        inlineDetailsPanelCoversControls: false,
      }),
    ).toBe(true);
    expect(
      shouldShowComposerContextStrip({
        ...base,
        isDraftHeroState: false,
        inlineDetailsPanelCoversControls: true,
      }),
    ).toBe(false);
    expect(
      shouldShowComposerContextStrip({
        ...base,
        isDraftHeroState: true,
        inlineDetailsPanelCoversControls: true,
      }),
    ).toBe(true);
  });

  it("shows trailing usage and permissions only together with the context strip", () => {
    expect(
      shouldShowComposerContextTrailing({
        showContextStrip: true,
        composerMounted: true,
        isReadOnlySideChat: false,
      }),
    ).toBe(true);
    expect(
      shouldShowComposerContextTrailing({
        showContextStrip: false,
        composerMounted: true,
        isReadOnlySideChat: false,
      }),
    ).toBe(false);
    expect(
      shouldShowComposerContextTrailing({
        showContextStrip: true,
        composerMounted: false,
        isReadOnlySideChat: false,
      }),
    ).toBe(false);
    expect(
      shouldShowComposerContextTrailing({
        showContextStrip: true,
        composerMounted: true,
        isReadOnlySideChat: true,
      }),
    ).toBe(false);
  });
});

describe("resolveContextStripLabelDemand", () => {
  it("caps leading labels to their readable budget so wide strips truncate before collapsing", () => {
    expect(
      resolveContextStripLabelDemand({
        textWidth: 240,
        maxWidth: 240,
        kind: "branch",
      }),
    ).toBe(CONTEXT_STRIP_BRANCH_LABEL_BUDGET_PX);
    expect(
      resolveContextStripLabelDemand({
        textWidth: 180,
        maxWidth: 240,
        kind: "other",
      }),
    ).toBe(CONTEXT_STRIP_OTHER_LABEL_BUDGET_PX);
    expect(
      resolveContextStripLabelDemand({
        textWidth: 36,
        maxWidth: 240,
        kind: "other",
      }),
    ).toBe(36);
  });

  it("reserves full bounded width for non-shrinking trailing labels", () => {
    expect(
      resolveContextStripLabelDemand({
        textWidth: 110,
        maxWidth: 240,
        kind: "trailing",
      }),
    ).toBe(110);
    expect(
      resolveContextStripLabelDemand({
        textWidth: 300,
        maxWidth: 240,
        kind: "trailing",
      }),
    ).toBe(240);
  });

  it("applies hysteresis when expanding back out of compact mode", () => {
    expect(
      resolveContextStripLabelsCompact({
        compact: false,
        neededWidth: 520,
        availableWidth: 674,
      }),
    ).toBe(false);
    expect(
      resolveContextStripLabelsCompact({
        compact: true,
        neededWidth: 665,
        availableWidth: 674,
      }),
    ).toBe(true);
    expect(
      resolveContextStripLabelsCompact({
        compact: true,
        neededWidth: 658,
        availableWidth: 674,
      }),
    ).toBe(false);
  });
});

describe("resolveConfirmedSelectedRef", () => {
  const listed: VcsRef = {
    name: "previous",
    isRemote: false,
    current: false,
    isDefault: false,
    worktreePath: "/worktree-b",
  };

  it.each([
    [
      "the claimed worktree still has it checked out",
      [{ ...listed, current: true }],
      "/worktree-b",
    ],
    ["the claimed worktree lists it but not as current", [listed], null],
  ] as const)("%s", (_label, refs, expected) => {
    expect(resolveConfirmedSelectedRef(listed, refs === null ? null : { refs }).worktreePath).toBe(
      expected,
    );
  });
});

describe("resolvePreviousWorktreeAvailability", () => {
  const view = (
    status: "pending" | "success" | "failure",
    kind: "file" | "directory" | "other" | null,
  ) => ({ status, kind });

  it.each([
    ["a linked worktree keeps .git as a file", "file", "available"],
    ["a main checkout keeps .git as a directory", "directory", "available"],
  ] as const)("%s", (_label, gitKind, expected) => {
    expect(
      resolvePreviousWorktreeAvailability({
        directory: view("success", "directory"),
        gitEntry: view("success", gitKind),
      }),
    ).toBe(expected);
  });

  it("is unavailable when the checkout or its git metadata is missing", () => {
    expect(
      resolvePreviousWorktreeAvailability({
        directory: view("failure", null),
        gitEntry: view("success", "file"),
      }),
    ).toBe("unavailable");
    expect(
      resolvePreviousWorktreeAvailability({
        directory: view("success", "directory"),
        gitEntry: view("success", null),
      }),
    ).toBe("unavailable");
    expect(
      resolvePreviousWorktreeAvailability({
        directory: view("success", "file"),
        gitEntry: view("success", "file"),
      }),
    ).toBe("unavailable");
    expect(
      resolvePreviousWorktreeAvailability({
        directory: view("success", "directory"),
        gitEntry: view("failure", null),
      }),
    ).toBe("unavailable");
  });

  it("waits while either lookup is pending", () => {
    expect(
      resolvePreviousWorktreeAvailability({
        directory: view("pending", null),
        gitEntry: view("pending", null),
      }),
    ).toBe("checking");
    expect(
      resolvePreviousWorktreeAvailability({
        directory: view("success", "directory"),
        gitEntry: view("pending", null),
      }),
    ).toBe("checking");
  });
});

describe("resolveLocalDefaultWorktreeBase", () => {
  const ref = (name: string, opts: { isDefault?: boolean; current?: boolean } = {}): VcsRef => ({
    name,
    isRemote: false,
    isDefault: opts.isDefault ?? false,
    current: opts.current ?? false,
    worktreePath: null,
  });

  it("stays pending while local refs have not loaded yet", () => {
    expect(resolveLocalDefaultWorktreeBase({ data: null, mainBranchOnly: false })).toEqual({
      status: "pending",
    });
  });

  it("resolves immediately when a local default branch exists", () => {
    const main = ref("main", { isDefault: true });
    expect(
      resolveLocalDefaultWorktreeBase({
        data: { refs: [ref("feature", { current: true }), main], hasPrimaryRemote: true },
        mainBranchOnly: false,
      }),
    ).toEqual({ status: "resolved", ref: main });
  });

  it("falls back to full remote refs when a primary remote exists but no local default branch matches", () => {
    expect(
      resolveLocalDefaultWorktreeBase({
        data: { refs: [ref("feature", { current: true })], hasPrimaryRemote: true },
        mainBranchOnly: false,
      }),
    ).toEqual({ status: "needs-remote-fallback" });
    expect(
      resolveLocalDefaultWorktreeBase({
        data: { refs: [ref("develop", { isDefault: true })], hasPrimaryRemote: true },
        mainBranchOnly: true,
      }),
    ).toEqual({ status: "needs-remote-fallback" });
  });

  it("uses the current local branch when there is no primary remote", () => {
    const current = ref("feature", { current: true });
    expect(
      resolveLocalDefaultWorktreeBase({
        data: { refs: [current], hasPrimaryRemote: false },
        mainBranchOnly: false,
      }),
    ).toEqual({ status: "resolved", ref: current });
  });
});

describe("session default worktree base memory", () => {
  it("remembers default worktree base and remote status per checkout and prefers remembered base in worktree mode", () => {
    resetSessionBranchToolbarMemoryForTests();
    const envId = EnvironmentId.make("env-1");

    expect(recallDefaultWorktreeBase(envId, "/repo", false)).toBeUndefined();
    expect(recallCheckoutRefIsRemote(envId, "/repo", "main")).toBeUndefined();

    rememberDefaultWorktreeBase(envId, "/repo", false, { branch: "main", isRemote: false });
    expect(recallDefaultWorktreeBase(envId, "/repo", false)).toEqual({
      branch: "main",
      isRemote: false,
    });
    expect(recallDefaultWorktreeBase(envId, "/repo", true)).toBeUndefined();
    expect(recallCheckoutRefIsRemote(envId, "/repo", "main")).toBe(false);

    rememberCheckoutRefIsRemote(envId, "/repo", "origin/release", true);
    expect(recallCheckoutRefIsRemote(envId, "/repo", "origin/release")).toBe(true);

    expect(
      resolveBranchToolbarValue({
        envMode: "worktree",
        activeWorktreePath: null,
        activeThreadBranch: null,
        currentGitBranch: "feature/other",
        rememberedWorktreeBaseBranch: "main",
      }),
    ).toBe("main");
    expect(
      resolveBranchToolbarValue({
        envMode: "worktree",
        activeWorktreePath: null,
        activeThreadBranch: "release",
        currentGitBranch: "feature/other",
        rememberedWorktreeBaseBranch: "main",
      }),
    ).toBe("release");
    resetSessionBranchToolbarMemoryForTests();
  });
});
