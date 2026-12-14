import { describe, expect, it } from "vite-plus/test";

import { threadMatchesGroupRule } from "./threadGroupRule.ts";

describe("threadMatchesGroupRule", () => {
  it("matches a branch glob or a worktree's path or folder name, ignoring case", () => {
    const thread = { branch: "T3/Fix-Login", worktreePath: "/home/user/.t3/worktrees/app/auth-wt" };
    expect(threadMatchesGroupRule({ branches: ["t3/fix-*"] }, thread)).toBe(true);
    expect(threadMatchesGroupRule({ worktrees: ["auth-*"] }, thread)).toBe(true);
    expect(threadMatchesGroupRule({ worktrees: ["/home/user/*"] }, thread)).toBe(true);
    expect(threadMatchesGroupRule({ branches: ["fix-*"], worktrees: ["app"] }, thread)).toBe(false);
    expect(threadMatchesGroupRule({}, thread)).toBe(false);
  });
});
