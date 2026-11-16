import { EnvironmentId, ProviderInstanceId, RunId, type VcsRef } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { dedupeRemoteBranchesWithLocalMatches } from "@t3tools/shared/git";
import {
  buildBranchPickerItems,
  resolveNewRefBase,
  resolveWorkspacePickerItems,
  isWorktreeChangeBlocked,
  resolveBranchTriggerLabel,
  resolveBranchSelectionTarget,
  resolveDraftEnvModeAfterBranchChange,
  resolveEnvironmentSelectionAfterBranchChange,
  resolveBranchToolbarValue,
  resolveConfirmedSelectedRef,
  resolveLocalCheckoutBranchMismatch,
  sanitizeNewRefName,
  shouldIncludeBranchPickerItem,
  isBranchHoldCurrent,
} from "./BranchToolbar.logic";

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
    ["the claimed worktree lists it but not as current", [{ ...listed, worktreePath: null }], null],
    ["the claimed worktree is detached while rebasing it", [listed], "/worktree-b"],
  ] as const)("%s", (_label, refs, expected) => {
    expect(resolveConfirmedSelectedRef(listed, refs === null ? null : { refs }).worktreePath).toBe(
      expected,
    );
  });
});

describe("explicit worktree branch", () => {
  it("shows an explicit worktree branch with its origin base", () => {
    expect(
      resolveBranchTriggerLabel({
        activeWorktreePath: null,
        effectiveEnvMode: "worktree",
        resolvedActiveBranch: "development",
        resolvedActiveBranchIsRemote: false,
        startFromOrigin: true,
        worktreeBranch: "jm/indiv/juh/ehrungen",
      }),
    ).toBe("jm/indiv/juh/ehrungen from development (remote)");
  });
});

describe("worktree branch reuse label", () => {
  it("shows an available branch directly when the worktree will reuse it", () => {
    expect(
      resolveBranchTriggerLabel({
        activeWorktreePath: null,
        effectiveEnvMode: "worktree",
        resolvedActiveBranch: "jm/bugfix/existing",
        resolvedActiveBranchIsRemote: false,
        startFromOrigin: false,
        reuseSelectedBranch: true,
      }),
    ).toBe("jm/bugfix/existing");
  });
});

describe("buildBranchPickerItems", () => {
  it("offers the pasted new ref before existing refs that only match by substring", () => {
    const query = "jm/indiv/verwaltung/mitarbeiterstatistik-fix-date-cutoff";
    const createBranchItemValue = `__create_new_branch__:${query}`;
    const matchingRef = `serverinsta${query}`;
    const items = buildBranchPickerItems({
      branchNames: [matchingRef],
      createBranchItemValue,
      hasExactBranchMatch: false,
      checkoutPullRequestItemValue: null,
    }).filter((itemValue) =>
      shouldIncludeBranchPickerItem({
        itemValue,
        normalizedQuery: query,
        createBranchItemValue,
        checkoutPullRequestItemValue: null,
      }),
    );
    expect(items).toEqual([createBranchItemValue, matchingRef]);
    expect(sanitizeNewRefName(query)).toBe(query);
  });

  it("keeps exact existing refs selectable without offering duplicate creation", () => {
    expect(
      buildBranchPickerItems({
        branchNames: ["feature/current"],
        createBranchItemValue: "__create_new_branch__:feature/current",
        hasExactBranchMatch: true,
        checkoutPullRequestItemValue: null,
      }),
    ).toEqual(["feature/current"]);
  });

  it("keeps pull-request checkout first and only lists refs when choosing a base", () => {
    expect(
      buildBranchPickerItems({
        branchNames: ["feature/123"],
        createBranchItemValue: "__create_new_branch__:123",
        hasExactBranchMatch: false,
        checkoutPullRequestItemValue: "__checkout_pull_request__:123",
      }),
    ).toEqual(["__checkout_pull_request__:123", "__create_new_branch__:123", "feature/123"]);
    expect(
      buildBranchPickerItems({
        branchNames: ["main", "feature/current"],
        createBranchItemValue: null,
        hasExactBranchMatch: false,
        checkoutPullRequestItemValue: null,
      }),
    ).toEqual(["main", "feature/current"]);
  });
});

describe("resolveNewRefBase", () => {
  it("defaults to the repository default instead of the checked-out feature branch", () => {
    expect(
      resolveNewRefBase(
        [
          { name: "feature/current", isDefault: false },
          { name: "main", isDefault: true },
        ],
        "feature/current",
      ),
    ).toBe("main");
  });

  it("uses a remote-only default ref and honors nonstandard defaults", () => {
    expect(
      resolveNewRefBase(
        [
          { name: "main", isDefault: false },
          { name: "origin/trunk", isDefault: true },
        ],
        "feature/current",
      ),
    ).toBe("origin/trunk");
  });

  it("prefers main or master when the repository has no default-ref metadata", () => {
    expect(
      resolveNewRefBase(
        [
          { name: "master", isDefault: false },
          { name: "main", isDefault: false },
        ],
        "feature/current",
      ),
    ).toBe("main");
    expect(resolveNewRefBase([{ name: "master", isDefault: false }], "feature/current")).toBe(
      "master",
    );
  });

  it("falls back to the current checkout, including detached HEAD", () => {
    expect(resolveNewRefBase([], "trunk")).toBe("trunk");
    expect(resolveNewRefBase([], null)).toBe("HEAD");
  });
});

describe("resolveWorkspacePickerItems", () => {
  const worktrees = [{ path: "/repo" }, { path: "/worktrees/b" }, { path: "/worktrees/a" }];

  it("puts the selected folder first, then creation, then other folders", () => {
    const items = resolveWorkspacePickerItems({
      activeWorktreePath: "/worktrees/b",
      projectCwd: "/repo",
      effectiveEnvMode: "local",
      worktrees,
    });
    expect(items.map((item) => item.value)).toEqual([
      "worktree:/worktrees/b",
      "worktree",
      "worktree:/repo",
      "worktree:/worktrees/a",
    ]);
    expect(items[0]?.label).toBe("b");
    expect(items[1]?.label).toBe("New worktree");
  });

  it("shows new worktree once when creation is selected", () => {
    expect(
      resolveWorkspacePickerItems({
        activeWorktreePath: null,
        projectCwd: "/repo",
        effectiveEnvMode: "worktree",
        worktrees,
      }).map((item) => item.value),
    ).toEqual(["worktree", "worktree:/repo", "worktree:/worktrees/a", "worktree:/worktrees/b"]);
  });

  it("names the project checkout and keeps a selected folder absent from discovery", () => {
    expect(
      resolveWorkspacePickerItems({
        activeWorktreePath: null,
        projectCwd: "/repo",
        effectiveEnvMode: "local",
        worktrees,
      })[0],
    ).toEqual({ value: "worktree:/repo", path: "/repo", label: "repo" });
    expect(
      resolveWorkspacePickerItems({
        activeWorktreePath: "/worktrees/missing",
        projectCwd: "/repo",
        effectiveEnvMode: "local",
        worktrees: [],
      }).map((item) => item.value),
    ).toEqual(["worktree:/worktrees/missing", "worktree"]);
  });
});
