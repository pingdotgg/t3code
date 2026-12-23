import { describe, expect, it } from "vite-plus/test";

import {
  fillNewTaskWorkspaceBranch,
  filterNewTaskBranches,
  resolveNewTaskBranchWorktreePath,
  resolveNewTaskDraftWorkspace,
  resolveNewTaskWorkspaceSelection,
} from "./new-task-context-presentation";

describe("resolveNewTaskWorkspaceSelection", () => {
  const selection = { mode: "worktree", branch: null, worktreePath: null } as const;

  it("falls back to the current checkout when a non-git project defaults to worktree", () => {
    expect(resolveNewTaskWorkspaceSelection({ selection, isGitRepo: false })).toEqual({
      mode: "local",
      branch: null,
      worktreePath: null,
    });
  });
});

describe("resolveNewTaskDraftWorkspace", () => {
  const input = {
    selection: undefined,
    canChooseWorkspace: true,
    defaultMode: "auto",
    defaultModeSettled: true,
    offersAuto: true,
    isGitRepo: true,
    branches: [{ name: "main", current: true, isDefault: true }],
    projectCwd: "/repo",
  } as const;
  const auto = { mode: "local", autoWorktree: true, branch: null, worktreePath: null } as const;

  it("starts Auto in the checkout, and in a new worktree where the provider lacks it", () => {
    const worktree = { mode: "worktree", branch: "main", worktreePath: null };
    expect(resolveNewTaskDraftWorkspace(input)).toEqual(auto);
    expect(resolveNewTaskDraftWorkspace({ ...input, offersAuto: false })).toEqual(worktree);
    expect(resolveNewTaskDraftWorkspace({ ...input, selection: auto, offersAuto: false })).toEqual(
      worktree,
    );
  });

  it("starts a plain folder in place", () => {
    expect(resolveNewTaskDraftWorkspace({ ...input, isGitRepo: false })).toEqual({
      mode: "local",
      branch: null,
      worktreePath: null,
    });
  });
});

describe("resolveNewTaskBranchWorktreePath", () => {
  it("does not reuse an existing worktree while creating a new one", () => {
    expect(
      resolveNewTaskBranchWorktreePath({
        workspaceMode: "worktree",
        projectCwd: "/repo",
        branchWorktreePath: "/repo/.t3/worktrees/feature",
      }),
    ).toBeNull();
  });
});

describe("fillNewTaskWorkspaceBranch", () => {
  const branches = [
    { name: "origin/main", current: false, isDefault: true, isRemote: true },
    { name: "feature", current: true, isDefault: false, worktreePath: "/repo-feature" },
  ];
  const base = {
    branches,
    projectCwd: "/repo",
    worktreeDefaultSettled: true,
  };

  it("bases a new worktree on the default branch, even when only the remote has it", () => {
    expect(
      fillNewTaskWorkspaceBranch({
        ...base,
        selection: { mode: "worktree", branch: null, worktreePath: null },
      }),
    ).toEqual({ mode: "worktree", branch: "origin/main", worktreePath: null });
  });

  it("follows the current checkout only for a local selection the user just chose", () => {
    const selection = { mode: "local", branch: null, worktreePath: null } as const;
    expect(fillNewTaskWorkspaceBranch({ ...base, selection })).toBe(selection);
    expect(
      fillNewTaskWorkspaceBranch({
        ...base,
        selection: { ...selection, followsCurrentCheckout: true },
      }),
    ).toEqual({
      mode: "local",
      branch: "feature",
      worktreePath: "/repo-feature",
      followsCurrentCheckout: true,
    });
  });

  it("keeps an explicit branch", () => {
    const selection = { mode: "worktree", branch: "release", worktreePath: null } as const;
    expect(fillNewTaskWorkspaceBranch({ ...base, selection })).toBe(selection);
  });
});

describe("filterNewTaskBranches", () => {
  it("finds a Greek branch when the uppercase query prefix ends in sigma", () => {
    for (const query of ["feature/ΟΣ", "feature/οσ"]) {
      expect(filterNewTaskBranches([{ name: "feature/ΟΣΑ" }], query)).toEqual([
        { name: "feature/ΟΣΑ" },
      ]);
    }
  });
});
