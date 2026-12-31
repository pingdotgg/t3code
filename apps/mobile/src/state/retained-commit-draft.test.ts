import { describe, expect, it } from "vite-plus/test";

import {
  clearRetainedCommitDraft,
  shouldClearRetainedCommitDraft,
  type RetainedCommitDraft,
} from "./retained-commit-draft";

describe("retained commit draft cleanup", () => {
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

  it("clears a draft when the result reports a created commit", () => {
    expect(
      shouldClearRetainedCommitDraft({
        action: "commit_push",
        phase: null,
        commitCreated: true,
      }),
    ).toBe(true);
  });

  it("removes only the consumed checkout draft", () => {
    const draft = {
      refName: "main",
      excluded: new Set<string>(),
      commitMessage: "old",
      createdBranch: undefined,
    } satisfies RetainedCommitDraft;
    const entries = new Map([
      ["env\u0000/repo", draft],
      ["env\u0000/other", draft],
    ]);
    const newer = { ...draft, commitMessage: "new" };
    expect(
      clearRetainedCommitDraft(new Map([["env\u0000/repo", newer]]), "env\u0000/repo", draft),
    ).toEqual(new Map([["env\u0000/repo", newer]]));
    const cleared = clearRetainedCommitDraft(entries, "env\u0000/repo", draft);
    expect(cleared.has("env\u0000/repo")).toBe(false);
    expect(cleared.has("env\u0000/other")).toBe(true);
  });
});
