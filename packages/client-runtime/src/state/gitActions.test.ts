import { type VcsStatusResult } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { buildMenuItems, requiresForcePushConfirmation, resolveQuickAction } from "./gitActions.ts";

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

describe("git action copy", () => {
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

  it("enables the Push menu item for clean rewritten history", () => {
    expect(buildMenuItems(divergedStatus, false).find((item) => item.id === "push")).toMatchObject({
      disabled: false,
      dialogAction: "push",
    });
    expect(requiresForcePushConfirmation(divergedStatus)).toBe(true);
  });
});
