import { assert, describe, it } from "@effect/vitest";

import { ProjectId } from "./baseSchemas.ts";
import { resolveThreadWorkKind } from "./threadWorkKind.ts";

describe("resolveThreadWorkKind", () => {
  it("treats scratch and non-git workspaces without an attached codebase as general", () => {
    assert.equal(resolveThreadWorkKind({ isScratch: true }), "general");
    assert.equal(resolveThreadWorkKind({ isScratch: true, isGitRepo: true }), "general");
    assert.equal(resolveThreadWorkKind({ isCompany: true, isGitRepo: false }), "general");
    assert.equal(resolveThreadWorkKind({ isGitRepo: false }), "general");
  });

  it("treats standalone git repos and tracked-repo projects as coding", () => {
    assert.equal(resolveThreadWorkKind({ isGitRepo: true }), "coding");
    assert.equal(resolveThreadWorkKind({ tracksGitRepositories: true }), "coding");
    assert.equal(resolveThreadWorkKind({ worktreePath: "/repo/.worktrees/a" }), "coding");
  });

  it("treats threads with an attached codebase or a git-backed company as hybrid", () => {
    assert.equal(
      resolveThreadWorkKind({
        isCompany: true,
        isGitRepo: false,
        attachedCodebaseProjectId: ProjectId.make("repo-1"),
      }),
      "hybrid",
    );
    assert.equal(
      resolveThreadWorkKind({
        isScratch: true,
        attachedCodebaseProjectId: ProjectId.make("repo-1"),
      }),
      "hybrid",
    );
    assert.equal(resolveThreadWorkKind({ isCompany: true, isGitRepo: true }), "hybrid");
  });
});
