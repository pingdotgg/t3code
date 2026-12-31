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

Read the PR description next. Its **Surfaces** section may give a reason a client is left out. Accept only the reasons the page lists, and only for the omission it names: platform-bound work, or, for a change to an existing feature (never a new one), a client that lacks that feature entirely, which you verify with `browse_code`. A missing **Surfaces** section, a blank, "N/A", a follow-up or stacked-PR link, "deferred", "later", "separate PR", "out of scope", or a reason that names no client and feature is not a reason: flag the omission as if nothing were said.

Answer four questions. Verify every finding with `browse_code` on the PR head before you post it:

1. **A client left out.** The PR adds or changes something a user does or sees in some clients and not others (for example web and `apps/mobile` but not `apps/mobile-nitro`). A new feature is flagged on every client it skips: confirm the skipped client has no counterpart and name where it belongs. A change to an existing feature is flagged on every client that has that feature: name the counterpart file and symbol. Do not flag what the page lists as allowed on one client; do flag core-command keyboard shortcuts missing on either mobile client. When the contract or client-runtime piece already exists, say the missing piece is only UI.
2. **A fix in one copy of duplicated logic.** The PR fixes non-rendering logic inside `apps/web/src`, `apps/mobile/src` or `apps/mobile-nitro/src`. Search the other apps and `packages/client-runtime` for the same function or rule. Flag the fix when another copy still has the bug (name it), or when client-runtime already holds a shared version this app re-implements (name it). If neither exists, there is no finding.
3. **New shared logic placed in an app.** The PR adds pure non-rendering logic (no React, JSX, DOM, React Native or native-module API) to an app instead of `packages/client-runtime`, including derivation written inline in a hook or component. Do not flag the React hook or component itself, rendering, layout or platform adapters: `client-runtime` has no React.
4. **Agent reach.** The PR adds a user-triggered capability (a new RPC in `packages/contracts`, or a new field on an existing command) and no MCP tool under `apps/server/src/mcp/toolkits` exposes it, or the new field does not reach that tool's input schema. Name the toolkit file, or confirm none exists. Skip client-only preferences and playback unless they trigger a command or change shared state.

## Reporting

Post one brief inline comment per finding, on the line that introduces the one-sided change. Cite what you verified (the skipped client and path, the unpatched copy, or the MCP toolkit) and the smallest fix: port it, move it to client-runtime, or add or extend the MCP tool. Surfaces text settles a finding only when it names a reason the page lists for that omission. Do not comment on styling, copy, tests, or legacy gaps the PR does not touch.

When there are no findings, make the entire final response exactly `All clear` on one line with nothing else.
