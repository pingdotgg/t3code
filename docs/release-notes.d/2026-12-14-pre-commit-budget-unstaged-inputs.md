## 2026-12-14 — The commit hook's context budget check tests what is being committed

- Maintainers: a commit that changes the agent-context budget's text, its recorded values or its test now runs `AgentContextBudget.test.ts`, and the hook refuses the commit and names the files when any of them has edits left unstaged. The test reads the working tree, so before this it could pass on edits the commit did not hold, and the landing failed minutes later.
- The hook's tests run the real hook through `git commit` on Windows too.
