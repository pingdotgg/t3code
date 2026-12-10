import { type VcsStatusResult } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { pushRemoteChoicesFor, resolveQuickAction } from "./gitActions.ts";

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
  });

  it("asks for a new feature branch even when the current branch has a push remote", () => {
    expect(
      pushRemoteChoicesFor(
        { action: "commit_push", featureBranch: true },
        { ...unclear, pushRemote: "fork" },
      ),
    ).toEqual(choices);
  });
});
