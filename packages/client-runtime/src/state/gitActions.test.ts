import { sourceControlClients } from "../sourceControlClients.ts";
import {
  SourceControlProviderKind,
  type GitStackStatusResult,
  type VcsStatusResult,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  getForcePushBranches,
  getGitActionDisabledReason,
  resolveDefaultBranchActionDialogCopy,
  buildMenuItems,
  requiresForcePushConfirmation,
  resolveQuickAction,
} from "./gitActions.ts";

function status(overrides: Partial<VcsStatusResult> = {}): VcsStatusResult {
  return {
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: "feature/test",
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
    ...overrides,
  };
}

const gitLab = {
  sourceControlProvider: {
    kind: SourceControlProviderKind.make("gitlab"),
    name: "GitLab",
    baseUrl: "https://gitlab.com",
  },
};
const openPr = {
  number: 1,
  title: "Change",
  url: "https://github.com/acme/app/pull/1",
  baseRef: "main",
  headRef: "feature/test",
  state: "open" as const,
};

describe("git action copy", () => {
  it.each([false, true])(
    "treats a locked status as unavailable with cached changes %s",
    (hasWorkingTreeChanges) => {
      const localStatusError = "Git index is locked. Retrying status automatically.";
      const locked = status({ localStatusError, hasWorkingTreeChanges });
      const commit = buildMenuItems(locked, false).find((item) => item.id === "commit")!;
      expect(commit.disabled).toBe(true);
      expect(
        getGitActionDisabledReason({
          item: commit,
          gitStatus: locked,
          isBusy: false,
          hasOriginRemote: true,
        }),
      ).toBe(localStatusError);
      expect(resolveQuickAction(locked, false)).toMatchObject({
        disabled: true,
        hint: localStatusError,
      });
    },
  );

  it("offers creating a PR after the feature branch has been fully pushed", () => {
    const pushed = status({ aheadCount: 0, behindCount: 0, aheadOfDefaultCount: 1 });
    expect(resolveQuickAction(pushed, false)).toMatchObject({
      disabled: false,
      kind: "run_action",
      action: "create_pr",
    });
    expect(resolveQuickAction({ ...pushed, isDefaultRef: true }, false, true).disabled).toBe(true);
  });

  it.each([
    { tracking: "with an upstream", hasUpstream: true },
    { tracking: "without an upstream", hasUpstream: false },
  ])("pushes existing commits from a clean default branch $tracking", ({ hasUpstream }) => {
    const cleanDefaultBranch = status({
      refName: "main",
      isDefaultRef: true,
      hasUpstream,
      aheadCount: 1,
    });
    expect(resolveQuickAction(cleanDefaultBranch, false, true)).toMatchObject({
      disabled: false,
      kind: "run_action",
      action: "push",
    });
    const emptyDefault = buildMenuItems(
      status({ refName: "development", isDefaultRef: true, aheadCount: 0, aheadOfDefaultCount: 0 }),
      false,
    );
    for (const id of ["branch", "push", "pr"]) {
      expect(emptyDefault.find((item) => item.id === id)?.disabled).toBe(true);
    }
    const outgoingDefault = buildMenuItems(
      status({ refName: "main", isDefaultRef: true, aheadCount: 4, aheadOfDefaultCount: 0 }),
      false,
    );
    for (const id of ["branch", "push", "pr"]) {
      expect(outgoingDefault.find((item) => item.id === id)?.disabled).toBe(false);
    }
    expect(outgoingDefault.find((item) => item.id === "commit")?.disabled).toBe(true);
    expect(outgoingDefault.find((item) => item.id === "push")?.featureBranch).toBe(true);
    for (const refName of [null, "main"]) {
      const items = buildMenuItems(
        status({
          ...gitLab,
          refName,
          isDefaultRef: refName === "main",
          hasWorkingTreeChanges: true,
        }),
        false,
      );
      expect(items[0]).toMatchObject({ id: "branch", disabled: false, action: "create_branch" });
      expect(items.find((item) => item.id === "push")).toMatchObject({
        disabled: false,
        featureBranch: true,
      });
      expect(items.find((item) => item.id === "pr")).toMatchObject({
        disabled: false,
        featureBranch: true,
      });
    }
  });

  it("keeps MR creation on a feature branch when main-ref commits and pushes are direct", () => {
    const items = buildMenuItems(
      status({ refName: "main", isDefaultRef: true, hasWorkingTreeChanges: true }),
      false,
      true,
      null,
      false,
    );
    expect(items.find((item) => item.id === "commit")?.featureBranch).toBe(false);
    expect(items.find((item) => item.id === "push")?.featureBranch).toBe(false);
    expect(items.find((item) => item.id === "pr")?.featureBranch).toBe(true);
  });

  it.each([
    { behind: 0, dirty: false, current: 1, restack: false },
    { behind: 2, dirty: false, current: 2, restack: true },
    { behind: 2, dirty: false, current: 2, restack: false },
    { behind: 2, dirty: false, current: 1, restack: true },
    { behind: 0, dirty: true, current: 1, restack: true },
    { behind: 0, dirty: true, current: 2, restack: false },
  ])(
    "uses parent ancestry and pending commits for stack publishing copy: %j",
    ({ behind, dirty, current, restack }) => {
      const names = ["first", "second", "third"];
      const stack: GitStackStatusResult = {
        managed: true,
        base: "main",
        baseIsDefault: true,
        remote: "origin",
        operation: null,
        layers: names.map((branch, index) => ({
          branch,
          parent: names[index - 1] ?? "main",
          headSha: branch,
          current: index === current,
          needsRestack: index === 2 && behind > 0 && restack,
          behindCount: index === 2 ? behind : 0,
          hasChanges: false,
          worktreePath: null,
          pullRequest: null,
        })),
      };
      const gitStatus = status({
        ...gitLab,
        refName: names[current]!,
        hasWorkingTreeChanges: dirty,
        aheadCount: 1,
        behindCount: behind,
      });
      const items = buildMenuItems(gitStatus, false, true, stack);
      expect(items.some((item) => item.id === "branch")).toBe(dirty && current === 2);
      if (dirty && current === 2) {
        expect(
          buildMenuItems(gitStatus, true, true, stack).find((item) => item.id === "branch")
            ?.disabled,
        ).toBe(true);
        expect(
          buildMenuItems(gitStatus, false, true, { ...stack, managed: false }).some(
            (item) => item.id === "branch",
          ),
        ).toBe(true);
      }
      expect(items.find((item) => item.id === "push")?.label).toBe(
        restack
          ? dirty
            ? "Commit, restack & push"
            : "Restack & push"
          : dirty
            ? "Commit & push"
            : "Push",
      );
      expect(items.find((item) => item.id === "pr")?.label).toBe(
        restack
          ? dirty
            ? "Commit, restack, push & create MR"
            : "Restack, push & create MR"
          : dirty
            ? "Commit, push & create MR"
            : "Push & create MR",
      );
      const withCurrentReview = { ...gitStatus, aheadCount: 0, pr: openPr };
      expect(resolveQuickAction(withCurrentReview, false, false, true, stack)).toMatchObject({
        disabled: false,
        kind: "run_action",
        action: dirty ? "commit_push_pr" : "create_pr",
      });
      expect(
        buildMenuItems(withCurrentReview, false, true, stack).find((item) => item.id === "pr"),
      ).toMatchObject({
        kind: "open_dialog",
        disabled: false,
        action: "commit_push_pr",
      });
      const completeStack = {
        ...stack,
        layers: stack.layers.map((layer) => ({
          ...layer,
          pullRequest: { number: 1, url: openPr.url, state: "open" as const },
        })),
      };
      expect(
        buildMenuItems(withCurrentReview, false, true, completeStack).find(
          (item) => item.id === "pr",
        )?.kind,
      ).toBe("open_pr");
      const mergedParents = {
        ...completeStack,
        layers: completeStack.layers.map((layer, index) =>
          index < current
            ? { ...layer, pullRequest: { ...layer.pullRequest, state: "merged" as const } }
            : layer,
        ),
      };
      expect(
        buildMenuItems(withCurrentReview, false, true, mergedParents).find(
          (item) => item.id === "pr",
        ),
      ).toMatchObject({ kind: "open_pr", label: "View MR", disabled: false });
      const closedParents = {
        ...mergedParents,
        layers: mergedParents.layers.map((layer, index) =>
          index < current
            ? { ...layer, pullRequest: { ...layer.pullRequest, state: "closed" as const } }
            : layer,
        ),
      };
      expect(
        buildMenuItems(withCurrentReview, false, true, closedParents).find(
          (item) => item.id === "pr",
        ),
      ).toMatchObject({ kind: "open_dialog", action: "commit_push_pr", disabled: false });
      const onlyUpperMissing = {
        ...completeStack,
        layers: completeStack.layers.map((layer, index) =>
          index > current ? { ...layer, pullRequest: null } : layer,
        ),
      };
      expect(
        buildMenuItems(withCurrentReview, false, true, onlyUpperMissing).find(
          (item) => item.id === "pr",
        )?.kind,
      ).toBe("open_pr");
      const quick = resolveQuickAction(gitStatus, false, false, true, stack);
      expect(quick.label.toLowerCase().includes("restack")).toBe(restack);
      if (behind > 0) {
        const clean = { ...gitStatus, aheadCount: 0, pr: openPr };
        expect(
          buildMenuItems(clean, false, true, stack).find((item) => item.id === "push")?.disabled,
        ).toBe(!restack);
        expect(
          buildMenuItems(clean, false, true, stack).find((item) => item.id === "pr")?.disabled,
        ).toBe(false);
        expect(
          buildMenuItems(clean, false, true, { ...stack, managed: false }).find(
            (item) => item.id === "pr",
          )?.disabled,
        ).toBe(true);
        expect(resolveQuickAction(clean, false, false, true, stack)).toMatchObject({
          label: restack ? "Restack, push & create MR" : "Push & create MR",
          action: "create_pr",
          disabled: false,
        });
      }
    },
  );

  it("names the host's change request in the default-branch dialog", () => {
    const input = { action: "commit_push_pr", branchName: "main", includesCommit: true } as const;
    expect(
      resolveDefaultBranchActionDialogCopy({
        ...input,
        terminology: sourceControlClients.get("github").changeRequest,
      }).title,
    ).toBe("Commit, push & create PR from default branch?");
    expect(
      resolveDefaultBranchActionDialogCopy({
        ...input,
        terminology: sourceControlClients.get("gitlab").changeRequest,
      }).continueLabel,
    ).toBe("Commit, push & create MR");
  });
});

const divergedStatus: VcsStatusResult = {
  isRepo: true,
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: "feature/rebased",
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: true,
  aheadCount: 2,
  behindCount: 1,
  pr: null,
};

describe("diverged git actions", () => {
  it("opens force-push confirmation as the primary action", () => {
    expect(resolveQuickAction(divergedStatus, false)).toEqual({
      label: "Push",
      disabled: false,
      kind: "open_push_dialog",
    });
  });

  it.each([false, true])(
    "enables Push for rewritten history with pending changes: %s",
    (hasWorkingTreeChanges) => {
      const current = { ...divergedStatus, hasWorkingTreeChanges };
      expect(buildMenuItems(current, false).find((item) => item.id === "push")).toMatchObject({
        disabled: false,
        dialogAction: "push",
      });
      expect(requiresForcePushConfirmation(current)).toBe(true);
      const behindOnly = { ...current, aheadCount: 0 };
      expect(buildMenuItems(behindOnly, false).find((item) => item.id === "push")?.disabled).toBe(
        true,
      );
      expect(requiresForcePushConfirmation(behindOnly)).toBe(false);
    },
  );
});

it("lists rewritten stack branches only through the branch being published", () => {
  const names = ["first", "unchanged", "unpublished", "ahead", "behind", "current", "upper"];
  const upstreams = [
    { aheadCount: 4, behindCount: 3 },
    { aheadCount: 0, behindCount: 0 },
    undefined,
    { aheadCount: 1, behindCount: 0 },
    { aheadCount: 0, behindCount: 1 },
    { aheadCount: 7, behindCount: 6 },
    { aheadCount: 8, behindCount: 7 },
  ];
  const stack: GitStackStatusResult = {
    managed: true,
    base: "main",
    baseIsDefault: true,
    remote: "origin",
    operation: null,
    layers: names.map((branch, index) => ({
      branch,
      parent: names[index - 1] ?? "main",
      headSha: branch,
      needsRestack: false,
      hasChanges: false,
      current: branch === "current",
      worktreePath: null,
      pullRequest: null,
      ...(upstreams[index] ? { upstream: upstreams[index] } : {}),
    })),
  };
  const current = status({ refName: "current", aheadCount: 7, behindCount: 6 });
  expect(getForcePushBranches(current, stack)).toEqual([
    { branch: "first", aheadCount: 4, behindCount: 3 },
    { branch: "current", aheadCount: 7, behindCount: 6 },
  ]);
  expect(getForcePushBranches(current, null)).toEqual([
    { branch: "current", aheadCount: 7, behindCount: 6 },
  ]);
});
