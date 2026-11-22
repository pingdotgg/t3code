import type { VcsStatusResult } from "@t3tools/contracts/git";
import { describe, expect, it } from "vite-plus/test";
import {
  buildMenuItems,
  getGitActionDisabledReason,
  pushRemoteChoicesFor,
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
  });

  it("disables push and PR actions when tracking a local branch with no remote", () => {
    const localTracking = status({ hasPrimaryRemote: false, hasUpstream: true, aheadCount: 1 });
    const items = buildMenuItems(localTracking, false, false);
    const pushItem = items.find((item) => item.id === "push");
    const prItem = items.find((item) => item.id === "pr");
    expect(pushItem?.disabled).toBe(true);
    expect(prItem?.disabled).toBe(true);
    expect(
      getGitActionDisabledReason({
        item: pushItem!,
        gitStatus: localTracking,
        isBusy: false,
        hasOriginRemote: false,
      }),
    ).toBe('Add an "origin" remote before pushing.');
    expect(
      resolveQuickAction({ ...localTracking, hasWorkingTreeChanges: true }, false, false, false),
    ).toMatchObject({ kind: "run_action", action: "commit", disabled: false });
    expect(resolveQuickAction(localTracking, false, false, false)).toMatchObject({
      kind: "show_hint",
      disabled: true,
    });
    expect(
      resolveQuickAction(
        { ...localTracking, aheadCount: 0, aheadOfDefaultCount: 1 },
        false,
        false,
        false,
      ),
    ).toMatchObject({ kind: "show_hint", disabled: true });
  });
});

describe("pushRemoteChoicesFor", () => {
  const choices = ["fork", "upstream"];
  const unclear = { pushRemoteChoices: choices };

  it("asks before a push when the remote is unclear", () => {
    expect(pushRemoteChoicesFor({ action: "commit_push_pr" }, unclear)).toEqual(choices);
    expect(pushRemoteChoicesFor({ action: "commit" }, unclear)).toBeNull();
    expect(pushRemoteChoicesFor({ action: "push", pushRemote: "fork" }, unclear)).toBeNull();
    expect(pushRemoteChoicesFor({ action: "push" }, {})).toBeNull();
    expect(pushRemoteChoicesFor({ action: "push" }, { ...unclear, pushRemote: "fork" })).toBeNull();
    expect(
      pushRemoteChoicesFor(
        { action: "commit_push", featureBranch: true },
        { ...unclear, pushRemote: "fork" },
      ),
    ).toEqual(choices);
  });
});
