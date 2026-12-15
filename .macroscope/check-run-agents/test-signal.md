---
title: Test Signal
model: gpt-6-1-terra
reasoning: medium
input: incremental
tools:
  - browse_code
  - modify_pr
# An explicit include overrides ignore.md, which skips test files for every other check.
include:
  - "**/*.test.*"
exclude:
  - ".repos/**"
requires:
  - Check
maxBudgetPerRun: 1
maxBudgetPerPR: 5
conclusion: neutral
---

# Test signal review

Review only the tests this pull request adds or grows. Tests it moves, renames, or deletes are not findings. Read `docs/internals/15_testing.md` (`## What to test`) first and hold new tests to it.

A new test earns permanent CI cost only when **both** hold:

1. It catches a realistic regression that TypeScript, schemas, lint, and existing tests miss.
2. Normal users would hit it and we would drop work to hotfix it — **or** it guards a high-consequence area (security/permissions/secrets, data loss/corruption, stuck/lost runs, protocol correctness, migrations, git/worktree safety, or a documented perf/budget guard) or a new server module's core behavior.

Flag and ask to delete, trim, fold, or move down a layer:

- **Exotic edges**: rare Unicode/encodings, symlink swaps, multi-way races with harmless fallbacks.
- **UI polish & copy**: UI labels/copy text, spacing/layout, ordering, fold/truncation thresholds, scroll-hide, or focus tweaks—especially in `*.browser.test.*`.
- **One-off fixes & tooling**: typo/null guards, dev/CI scripts, type-guaranteed checks, mock-call mirrors, smoke runs.
- **Bloat & duplication**: new standalone test files for a single bug fix (especially new `*.browser.test.*` files), pure logic inside a browser test, bloated `.each` matrices where multiple added rows hit the same branch, the same case repeated across layers/call sites/clients, or a new `it` where an existing table fits.

Leave `All clear` for focused tests of a new server module's core behavior, failure/retry propagation paths, a single non-exotic row added to an existing table, or distinct branches of a high-consequence area (orchestration, persistence, auth/permissions, git/worktree, provider protocol, migrations) that do not duplicate existing coverage. Do not treat server error-propagation checks as UI copy, and do not nitpick folding separate tests that cover genuinely different outcomes.

Post each finding as a brief inline comment on the new test with one concrete fix. Ask only for fewer or smaller tests, never for more coverage.

When there are no findings, make the entire final response exactly `All clear` on one line with nothing else.
