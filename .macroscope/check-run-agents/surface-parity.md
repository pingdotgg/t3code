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

T3 Code ships one product on web (also wrapped by desktop) and mobile: `apps/mobile` (React Native, shipping today) and `apps/mobile-nitro` (Nitro UI, the future mobile client that will supersede `apps/mobile`, so new mobile work belongs there too). Shared client logic belongs in `packages/client-runtime`. This check catches a change that lands on one client and silently skips another. Unlike the other checks, it reviews the whole PR: what matters is which clients the diff does not touch.

Read the PR description first. When its **Surfaces** section gives a concrete reason a client is left out ("Electron window management", "browser panel only", "follow-up #123"), accept it for the omission it explains and nothing else: a reason for skipping one change does not excuse another change missing from the same client. A blank or "N/A" with no reason is not a reason.

Answer four questions. Check each claim with `browse_code` on the PR head before you post it, and point at what is missing: for questions 1 to 3, the file and symbol in the other client; for question 4, the MCP toolkit file and input schema. If you cannot point at one, there is no finding.

## 1. A client left out

The PR adds or changes something a user does or sees (a setting, thread or project action, PR/issue feature, composer or model-picker behavior, notification option) in some clients and not others, for example web and `apps/mobile` but not `apps/mobile-nitro`.

- Flag it when the other client already has the surrounding feature (the same settings page, menu, sheet or list) and lacks this addition. Name where it would go.
- Do not flag platform-bound work: Electron windows and pop-outs, the browser panel, desktop install and update flows, drag and drop, hover; or haptics, widgets, Live Activities, camera, swipe gestures and native navigation on mobile.
- Keyboard shortcuts are not automatically platform-bound. A shortcut for a core command (send, new thread, switch threads, stop, model or effort) belongs on mobile too, because iPad with a hardware keyboard is supported. Shortcuts for desktop-only features (windows, browser panel, terminal pop-outs) are fine on web alone.
- When the contract or client-runtime piece already exists and only the other client's UI is missing, say so: that port is cheap.

## 2. A fix in one copy of duplicated logic

The PR fixes a bug in non-rendering logic (derivation, sorting, filtering, parsing, formatting, gating, drafts, model selection, PR or git status) inside `apps/web/src`, `apps/mobile/src` or `apps/mobile-nitro/src`.

- Search the other clients and `packages/client-runtime` for the same function or rule. If another copy has the same bug on the PR head, flag the fix and point at that copy.
- If client-runtime already holds a shared version that this client re-implements, ask the PR to use the shared one instead of patching the copy.

## 3. New shared logic placed in an app

The PR adds a new pure function or hook (no JSX, no DOM, React Native or native-module API) to one app that another client will need for the same feature. Ask for it in `packages/client-runtime` instead. Do not flag rendering, layout or platform adapters.

## 4. Agent reach

The PR adds a user-triggered capability (a new RPC in `packages/contracts`, or a new field on an existing command) that an agent could reasonably want. Check whether an MCP tool under `apps/server/src/mcp/toolkits` exposes it, or whether the new field reaches that tool's input schema. Flag a capability whose only caller is the WebSocket handler. Client-only preferences and playback need no tool.

## Reporting

Post one brief inline comment per finding, on the line that introduces the one-sided change. Name the missing file and symbol (in the other client, or the MCP toolkit input) and the smallest fix (port it, move it to client-runtime, extend the MCP input, or explain it in **Surfaces**). Do not comment on styling, copy, tests, or legacy gaps the PR does not touch.

When there are no findings, make the entire final response exactly `All clear` on one line with nothing else.
