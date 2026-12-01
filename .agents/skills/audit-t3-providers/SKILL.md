---
name: audit-t3-providers
description: Check recent upstream T3 Code provider changes for bugs or improvements that apply to Conn’s Rust server. Use for provider checkups and for implementing selected findings when requested.
---

# Audit T3 provider changes for Conn

Conn Server has its own release history. Use upstream changes to find scenarios worth testing. Recommend a change when Conn users, the engine, or a supported provider would observe a meaningful difference.

## Establish the review window

Fetch `origin` and inspect the server and its checkpoint in `apps/conn-server/docs/upkeep.md` at `origin/main`. Use a separate Conn worktree for fixes and runtime proof.

Read the full upstream and Conn SHAs from the checkpoint. From the server directory, prepare upstream's current main in its own temporary checkout:

```sh
CONN_T3_CHECKOUT="$(tools/t3-checkout.sh --rev tip)" && export CONN_T3_CHECKOUT
git -C "$CONN_T3_CHECKOUT" rev-parse HEAD
```

Use `--rev checkpoint` or `--rev <full upstream SHA>` to inspect another commit. Add `--install` for runtime comparisons, or run `vp i --frozen-lockfile` inside the existing upstream checkout. An existing checkout must be clean, have the official upstream as `origin`, and contain the selected commit in its fetched `origin/main` history. Fetch and inspect upstream read-only. Verify the baseline with `git -C "$CONN_T3_CHECKOUT" merge-base --is-ancestor BASE HEAD`. Read the commit range inside that checkout. Record both upstream SHAs and the Conn SHA under review.

For runtime proof, run the affected comparator from `tools/audit.sh`. Install the server's SDK helper with `(cd helpers/sdk-host && npm ci)` for Claude. Run `tools/audit.sh --from BASE --to TIP` in Conn Server for all comparisons and the change report. The external tree owns its own dependencies and any temporary adapter tests. Remove the disposable checkout after the audit.

## Find changes that reach Conn

Core full-scope audit coverage is Codex, Claude, Grok, and Antigravity, plus `conn-engine`, `conn-contract`, `conn-mcp`, and `conn-provider-support`, unless the request or current Conn capability list gives a different scope.

Before deep-diving older upstream commits, pre-scan intermediate Conn changes since the last checkpoint (`git log --oneline <conn-checkpoint>..origin/main -- apps/conn-server/`) and open Conn PRs. Many upstream fixes or native equivalents may already have landed in Conn, so pre-scanning avoids re-investigating already-ported behavior.

For large upstream windows, use `apps/conn-server/tools/upkeep/followed-files.txt` as the primary pathspec filter (`git log --oneline BASE..TIP -- <pathspecs>`), since it maps each Conn Server crate to the upstream paths it tracks (filter per `[part]`, or omit `:(exclude)` lines if combining parts into one command so one section’s exclusion does not hide another’s files). Because upstream adds new files that are not yet in `followed-files.txt`, always pair that filter with a newly-added-file check (`git diff --diff-filter=A --name-only BASE TIP -- apps/server packages`) and scan commit subjects for cross-cutting changes. Provider changes can land in orchestration, MCP, permissions, session recovery, shared contracts, usage reporting, SDK dependencies, or replay fixtures. Inspect the upstream patch and regression test together. Extract the triggering input, event order, expected result, and any CLI or SDK version boundary.

Read `apps/conn-server/docs/scope.md`, `apps/conn-server/AGENTS.md`, and the relevant crate README. Follow the scenario through the actual Conn implementation:

| Boundary                                                                       | Starting point under `apps/conn-server/`                                                           |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| Codex app-server requests, acknowledgements, and compaction                    | `crates/conn-provider-codex`                                                                       |
| Claude SDK callbacks, policy decisions, and background work                    | `helpers/sdk-host` and `crates/conn-provider-claude`                                               |
| Grok and Antigravity requests, approvals, and native sessions                  | `crates/conn-provider-acp`, including each provider’s overrides                                    |
| Shared provider host files, child processes, attachments, and MCP elicitations | `crates/conn-provider-support` (`host_files.rs`, `process.rs`, `attachments.rs`, `elicitation.rs`) |
| Bundled model catalog, capabilities, and effort/fast-mode metadata             | `crates/conn-server/src/model_manifest/bundled.json`                                               |
| Persisted turn state, handoffs, client events, and tool exposure               | `crates/conn-engine`, `crates/conn-contract`, and `crates/conn-mcp`                                |

**Adjacent-area scope boundaries:** Treat **document extractors**, **skill discovery**, **text generation**, and **model catalog refreshes (`bundled.json`)** as explicit adjacent areas next to core provider protocol/engine behavior. Inspect them when upstream touches them and the request allows, or explicitly record any skipped adjacent area in **Unexamined areas** (using consistent names: `document extractors`, `skill discovery`, `text generation`, `bundled.json`) so follow-up audits know exactly what was deferred.

Distinguish fixes merged into Conn, work awaiting merge, and behavior verified on an installed server. Preserve Conn’s Orbit-owned authentication and routing when assessing upstream account or credential changes.

## Test the decision

Distinguish between **source-only checkups** and **replay verification**:

- **Source-only checkup:** Inspecting upstream commits and pinned Conn code without executing the Rust harnesses is valid for triage and checkup reports, provided every source-only finding is explicitly labeled as source-only along with what runtime evidence is missing.
- **Replay verification:** Required before claiming runtime-verified behavior or implementing a fix. Use an isolated worktree of the recorded Conn revision and the crate’s existing replay or conformance harness. Feed the upstream scenario through the Rust entry point with synthetic traffic, and observe the decision or output at the boundary that matters: an outbound native request, a prompt shown to the user, an engine row after reopen, or the next turn’s context. A green pre-existing suite is weak evidence if it never exercises the triggering case.

For example, an SDK callback reaching Conn proves only that the callback is wired. Follow the Rust reply to see whether Conn asks the user or sends an immediate allowance. For a CLI version change, replay both sides of the version boundary and record which binary was actually exercised. Reaching a native handshake proves less than completing an authenticated turn.

## Report or implement

For a checkup, lead with which changes Conn needs and why. For each recommendation, give the user-visible effect, the exact observed result, and links to the upstream change and pinned Conn code. Label source-only findings and missing runtime evidence. Briefly identify important cases Conn already handles or deliberately delegates to Orbit. An empty review window or zero applicable changes is a valid result.

Close the report with the **upstream SHA reviewed through**, plus the Conn SHA evaluated and any unexamined areas or pending replays. Carry unresolved cases into the next audit. The upstream SHA is a search checkpoint, independent of which fixes have merged.

**Advancing the `apps/conn-server/docs/upkeep.md` checkpoint:**

- Move the checkpoint only after a full-scope audit covering Codex, Claude, Grok, and Antigravity, plus `conn-engine`, `conn-contract`, `conn-mcp`, and `conn-provider-support`. A narrower audit reports its range and leaves the checkpoint alone.
- A full-scope **source-only** audit **may** advance the `apps/conn-server/docs/upkeep.md` search checkpoint only when all core areas above were inspected, the **Report** line notes that the audit was source-only, and every pending replay, unverified finding, and skipped adjacent area (`document extractors`, `skill discovery`, `text generation`, `bundled.json`) is explicitly recorded under **Unexamined areas** so the next audit carries them forward.
- Keep the exact HTML markers and field names from `apps/conn-server/docs/upkeep.md` (with full 40-character SHAs). Commit the checkpoint update with the fix PR, or in a small PR of its own when nothing needed fixing:

```markdown
<!-- provider-audit-checkpoint:start -->

- **Upstream reviewed through:** `<full-40-char-t3-sha>`
- **Conn tested against:** `<full-40-char-conn-sha>`
- **Date:** YYYY-MM-DD
- **Report:** <PR or report link; note "(source-only)" if no replays were run>
- **Unexamined areas:** <pending replays, skipped adjacent areas (document extractors, skill discovery, text generation, bundled.json), or "none">

<!-- provider-audit-checkpoint:end -->
```

When asked to implement, put the failing case in the owning Rust crate, fix the behavior through its normal entry point, and rerun the regression and affected conformance checks. Preserve older supported runtimes and stored data. Follow the server’s checks for shared contract or fixture changes. In the PR, link the source change and show what the same scenario did before and after the fix. PRs and issues go to `nckrtl/conn` only; pass `--repo nckrtl/conn` to every `gh` command. Never push to `pingdotgg/t3code`, and never open PRs, issues, or comments there.

[Conn PR #438](https://github.com/nckrtl/conn/pull/438) illustrates this workflow for approvals, Claude notifications, Codex compaction, and context handoff sizing.
