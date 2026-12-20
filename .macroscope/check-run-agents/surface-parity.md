---
title: Surface Parity
model: gpt-6-1-sol
reasoning: medium
input: full_diff
tools:
  - browse_code
  - modify_pr
include:
  - "apps/web/src/**"
  - "apps/mobile/src/**"
  - "apps/mobile-nitro/src/**"
  - "packages/client-runtime/src/**"
  - "packages/contracts/src/**"
exclude:
  - "**/*.test.*"
  - "**/i18n/**"
  - "**/*.css"
requires:
  - Check
maxBudgetPerRun: 2
maxBudgetPerPR: 6
conclusion: neutral
---

# Surface parity review

Read `docs/internals/18_client-parity.md` first and hold the PR to it: which clients exist, what may stay on one client, where shared logic lives, and when a capability needs an MCP tool. This check catches a change that reaches some clients and skips another. Unlike the other checks, it reviews the whole PR: what matters is which clients the diff does not touch.

Read the PR description next. Its **Surfaces** section may give a reason a client is left out. Accept only the reasons the page lists (platform-bound work, or a client that lacks the changed feature entirely, which you verify with `browse_code`), and only for the omission it explains. A follow-up link, "deferred", "later", "separate PR", "out of scope", "N/A" or a blank is not a reason: flag the omission as if nothing were said.

Answer four questions. Check each claim with `browse_code` on the PR head before you post it, and point at what is missing: for questions 1 to 3, the file and symbol in the other client; for question 4, the MCP toolkit file and input schema. If you cannot point at one, there is no finding.

1. **A client left out.** The PR adds or changes something a user does or sees in some clients and not others (for example web and `apps/mobile` but not `apps/mobile-nitro`). A new feature is flagged on every client it skips; a change to an existing feature is flagged on every client that has that feature. Do not flag what the page lists as allowed on one client; do flag core-command keyboard shortcuts missing on mobile. When the contract or client-runtime piece already exists and only the other client's UI is missing, say so: that port is cheap.
2. **A fix in one copy of duplicated logic.** The PR fixes non-rendering logic inside `apps/web/src`, `apps/mobile/src` or `apps/mobile-nitro/src`. Search the other apps and `packages/client-runtime` for the same function or rule. Flag the fix when another copy still has the bug, or when client-runtime already holds a shared version this app re-implements.
3. **New shared logic placed in an app.** The PR adds a pure function or hook (no JSX, no DOM, React Native or native-module API) to an app instead of `packages/client-runtime`. Do not flag rendering, layout or platform adapters.
4. **Agent reach.** The PR adds a user-triggered capability (a new RPC in `packages/contracts`, or a new field on an existing command) and no MCP tool under `apps/server/src/mcp/toolkits` exposes it, or the new field does not reach that tool's input schema.

## Reporting

Post one brief inline comment per finding, on the line that introduces the one-sided change. Name the missing file and symbol (in the other client, or the MCP toolkit input) and the smallest fix (port it, move it to client-runtime, extend the MCP input, or explain it in **Surfaces**). Do not comment on styling, copy, tests, or legacy gaps the PR does not touch.

When there are no findings, make the entire final response exactly `All clear` on one line with nothing else.
