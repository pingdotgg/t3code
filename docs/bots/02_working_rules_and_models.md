# Working rules and model routing

Operational rules for agents and maintainers working on `LieuGroup/t3code` and `t3bots`. Read
[BOT_FORK_GUIDE.md](../BOT_FORK_GUIDE.md) alongside this page before editing code.

## Model and engine allocation

Match the provider, model, and harness to the kind of work rather than defaulting every task to the
most expensive frontier session:

1. **SWE 2.1 (Devin) — default execution workhorse (local and cloud).**
   - Prefer SWE 2.1 for routine implementation, refactors, test suites, bug fixes, and parallel
     background work (covered by free access / Devin Max subscription).
   - **Cloud concurrency limit: maximum 4 concurrent cloud Devin sessions.** Do not fan out past 4
     active cloud Devin runs; queue or serialize additional cloud work instead. **Local sessions
     have no fixed cap**—scale them according to host CPU/RAM limits.
2. **Pi with existing `localhost` models — local zero-marginal-cost utility work.**
   - Use Pi wired to the localhost models already available on this machine for fast local loops,
     lightweight triage, mechanical edits, background memory review, and privacy-sensitive local
     tasks.
3. **Neon and Antigravity models — design and flexible general work.**
   - Use **Neon** by default for UI/UX design, layout/visual hierarchy, frontend and mobile polish,
     and product/architecture shaping (especially alongside Paper Desktop, browser preview, and
     mobile device inspection).
   - Other **Antigravity** models may be used freely for general implementation, multimodal checks,
     or orchestration when convenient.
4. **Advisor escalation (Carbon or stronger) — hard problems only.**
   - Escalate to higher-tier models such as **Carbon** as an advisor, architecture reviewer, or
     tie-breaker when a task is genuinely difficult—subtle orchestration/Effect/SQLite invariants,
     security/OAuth boundaries, persistent bugs, or high-leverage design decisions.
   - Keep routine execution on SWE 2.1, Pi localhost, or standard Antigravity models; bring in an
     advisor to unblock or review, not to write boilerplate.
5. **Scale reasoning effort to the task.**
   - Never leave reasoning effort pinned to maximum for trivial work, and do not starve hard bugs
     with minimal reasoning:
     - **Low / Minimal:** renames, copy/i18n edits, formatting, simple lookups, mechanical wiring.
     - **Medium (default):** standard feature slices, unit/integration tests, scoped bug fixes,
       routine PR reviews.
     - **High / XHigh:** cross-cutting architecture, concurrency/state-machine bugs, security or
       credential boundaries, upstream conflict resolution, and advisor passes.

## Repository discipline

Every agent working in this repo must preserve upstream mergeability and stay within host memory
limits:

- **Fork isolation.** Put bot domain logic in `packages/bot-*` and server wiring in
  `apps/server/src/botPlatform/`. Keep wire contracts in `packages/contracts/src/botPlatform.ts`
  under the `botPlatform.*` namespace.
- **Thin upstream hooks.** Never scatter fork logic into upstream files. Keep upstream edits under
  10 lines, delegate into `packages/bot-core`, and wrap every upstream edit in
  `// BEGIN LILBOT-HOOK: <name>` ... `// END LILBOT-HOOK`.
- **Execution-only engines.** Do not enable engine-native memory or expose host MCP configs to
  bots; memory, workspace policy, and `/bot/mcp` credentials belong strictly to the platform.
- **Upstream syncs.** Always merge `upstream/main` with a merge commit (never rebase `main`), keep
  only `.github/workflows/ci.yml`, and resolve non-hook conflicts in favor of upstream.
- **Targeted checks only.** Never run bare `vp lint`, `vp run lint`, or repo-wide suites (`vp check`,
  `vp run -r test`)—full-repo lint has hit 4.4 GB RAM on the 16 GB host. Verify with
  `vp run check:changed`, `vp lint --threads=2 <changed files>`, and targeted `vp test run` /
  `vp run typecheck` on touched packages.
- **Never touch live state.** `~/.t3/userdata` is the developer's active installation; copy fixtures
  into isolated test state instead of running dev servers or tests against it.
