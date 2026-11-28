# Agent Maintenance & CI Guide for `LieuGroup/t3code`

This guide defines the engineering rules every coding agent (Claude Code, Antigravity, Devin, or future Pi agents) must follow when building our bot platform on `LieuGroup/t3code` so we never break upstream T3 Code or block upstream merges.

---

## 1. Engine Scope (Current Focus)

- **Active engines:** Claude Code and Antigravity (ACP).
- **Future engine:** Pi (`packages/provider-pi` already exists upstream).
- **Out of scope for now:** Codex (do not add Codex-specific bot work, memory hacks, or tests unless explicitly requested).

---

## 2. How Agents Maintain the Codebase Without Breaking Upstream

Upstream `pingdotgg/t3code` is ~3.8M lines of TypeScript across 5 apps and 34 packages and moves fast. Every agent working in `LieuGroup/t3code` must follow seven non-negotiable rules.

### Rule 1: Isolate All New Code in New Packages

- Put all bot, memory, org-graph, assignment, and approval logic in new workspace packages:
  - `packages/bot-core` (domain schemas, SQLite migrations, memory compiler, assignment state machine, org policy, MCP tools)
  - `packages/bot-ui` (optional shared React components for the bot roster, memory editor, and approval queue)
- Never scatter bot helpers across `apps/server/src/orchestration-v2/` or `apps/web/src/`.

### Rule 2: Stay Inside the 4-File Upstream Hook Budget

Agents may only touch upstream files at thin, explicit hook points that call into `packages/bot-core`:

1. `apps/server/src/orchestration-v2/ProviderTurnStartService.ts` — inject compiled bot + project memory packet before a turn starts.
2. `apps/server/src/orchestration-v2/ProviderSessionManager.ts` — scope MCP servers per `bot_project_bindings` and disable engine-native memory for Claude Code and Antigravity.
3. `apps/server/src/orchestration-v2/Orchestrator.ts` — register `bot-core` event handlers and outbox effects.
4. `apps/web` / `apps/mobile` — mount the Bots sidebar and Needs-You approval queue behind the feature flag.

If a task appears to require editing more than 10 lines in an upstream file, extract the logic into `packages/bot-core` and leave a 1–3 line call site in the upstream file. Every upstream edit must be wrapped in clearly marked comments:

```ts
// BEGIN LILBOT-HOOK: bot-memory-injection
...
// END LILBOT-HOOK
```

This makes `git merge upstream/main` conflict resolution mechanical and fast.

### Rule 3: Feature-Flag Everything (`T3_BOTS_ENABLED`)

- All bot behavior must be gated behind `T3_BOTS_ENABLED=true` (off by default).
- When `T3_BOTS_ENABLED` is unset or `false`, T3 Code must behave identically to upstream, and every upstream unit test must pass unchanged.
- Never alter existing upstream SQLite tables (`ADD COLUMN` only if unavoidable; prefer separate `bot_*` tables linked by `thread_id` / `project_id`).

### Rule 4: Never Edit Upstream Provider Internals Unless Strictly Required

- Treat `ClaudeProvider.ts`, `AntigravityAdapterV2.ts`, `AntigravityProvider.ts`, and `packages/provider-acp` as upstream-owned.
- Pass bot memory and tool restrictions through the adapter's existing prompt/config/env inputs (`antigravityAppendsSystemPrompt`, Claude CLI flags / isolated settings) rather than rewriting provider internals.

### Rule 5: Keep Upstream Merges Small and Frequent

- Never rebase `main` onto upstream (it rewrites history for all agents). Always use a merge commit:
  ```bash
  git fetch upstream
  git checkout -b sync/upstream-YYYY-MM-DD
  git merge upstream/main
  ```
- Resolve conflicts strictly in favor of upstream outside `LILBOT-HOOK` blocks and `packages/bot-*`.
- Run lint, typecheck, and `packages/bot-core` + affected server tests before merging the sync PR.

### Rule 6: Required Verification Before Any Agent Opens a PR

Before opening a PR, the agent must run and pass:

1. Typecheck on touched packages and `apps/server`.
2. Unit tests for `packages/bot-core` and any touched `apps/server/src/orchestration-v2/` tests.
3. Both flag states tested: `T3_BOTS_ENABLED=false` (no upstream regression) and `T3_BOTS_ENABLED=true` (new bot behavior).
4. Diff hygiene check: `git diff --stat` must confirm no accidental formatting churn or edits outside `packages/bot-*` and the approved hook points.

### Rule 7: Put These Rules in `AGENTS.md` at Repo Root

- Add a dedicated `## LieuGroup Fork Rules` section at the top of `AGENTS.md` in `LieuGroup/t3code` (or a `LILBOT_AGENTS.md` imported by `AGENTS.md`) so Claude Code, Antigravity, and Devin automatically load these rules on every session start.

---

## 3. T3 Code CI Audit: What to Remove First

`LieuGroup/t3code/.github/workflows/` currently inherits **29 workflow files** from `pingdotgg/t3code`. Almost all of them are built for pingdotgg's public open-source repo, paid Blacksmith runners, Vercel/Cloudflare relay deploys, and Apple/Google store pipelines.

### Problem Right Now

- `ci.yml` targets **`blacksmith-2vcpu-ubuntu-2404` / `blacksmith-4vcpu-ubuntu-2404` / `blacksmith-8vcpu-ubuntu-2404`** — paid third-party runners that will hang or fail on a personal fork without a Blacksmith subscription.
- `release.yml` runs on a **cron every 30 minutes** (`cron: "8,38 * * * *"`)!
- Several other workflows (`pr-limits.yml`, `relay-preview-cleanup.yml`, `stale-needs-more-info.yml`) also run daily crons or `pull_request_target` checks that fail or spam PRs on a private/personal fork.

### Delete All 28 Upstream Noise Workflows Immediately

| Category                                 | Workflows to Remove (28 files)                                                                                                                                                                                                                                                                                | Why                                                                                 |
| :--------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :---------------------------------------------------------------------------------- |
| **OSS Contributor Governance (6)**       | `pr-vouch.yml`, `issue-vouch.yml`, `pr-limits.yml`, `pr-size.yml`, `issue-labels.yml`, `stale-needs-more-info.yml`                                                                                                                                                                                            | Built for public OSS PR triage on `pingdotgg/t3code`.                               |
| **Upstream Releases & Packaging (5)**    | `release.yml`, `release-desktop.yml`, `publish-aur.yml`, `desktop-macos-preview.yml`, `desktop-macos-preview-publish.yml`                                                                                                                                                                                     | Runs 30-min cron, signs Electron/AUR releases with pingdotgg certs.                 |
| **Mobile EAS / Android / Showcase (10)** | `mobile-android-apk.yml`, `mobile-dev-client.yml`, `mobile-eas-preview.yml`, `mobile-eas-preview-build.yml`, `mobile-eas-preview-fork.yml`, `mobile-eas-production.yml`, `mobile-eas-production-build.yml`, `mobile-fingerprint-check.yml`, `mobile-fingerprint-label.yml`, `mobile-showcase-screenshots.yml` | Upstream Expo EAS pipelines and Android APKs; we build iOS on your Mac when needed. |
| **Upstream Cloud Previews & Relay (4)**  | `deploy-relay.yml`, `relay-preview.yml`, `relay-preview-cleanup.yml`, `web-preview.yml`                                                                                                                                                                                                                       | Deploys to pingdotgg's Cloudflare Alchemy relay and Vercel.                         |
| **Upstream Niche Checks (3)**            | `agent-context-budget.yml`, `thread-transfer-report.yml`, `windows-tests.yml`                                                                                                                                                                                                                                 | Upstream telemetry/budgets and broken Windows lane.                                 |

_(Total removed: 28 of 29 files.)_

### Keep & Slim Down 1 Workflow: `ci.yml`

Replace the heavy upstream `ci.yml` (30 KB, Blacksmith runners, Electron desktop boot, Playwright Chromium shards, macOS native lint) with a **single lean `ci.yml`** running on standard GitHub `ubuntu-24.04` runners:

1. **Changed-paths filter** (`dorny/paths-filter` or `.github/scripts/ci-changes.cjs`) so PRs only test what changed.
2. **Job 1: `bot-core` (always runs when `packages/bot-*` changes)** — lint, typecheck, and unit tests for our bot layer (fast, <2 min).
3. **Job 2: `server-check` (runs when `apps/server` or `packages/bot-*` changes)** — typecheck + targeted `orchestration-v2` tests with `T3_BOTS_ENABLED=false` and `T3_BOTS_ENABLED=true`.
4. **Job 3: `web-typecheck` (runs only when `apps/web` changes)** — lint + typecheck (skip full Playwright Chromium shard matrix until we actually ship web UI changes).

### How to Prevent Upstream Merges From Restoring Deleted Workflows

When merging `upstream/main`, Git may try to re-add or conflict on `.github/workflows/`.

- Keep a tiny `.github/workflows/README.md` or a 10-line check script in `ci.yml` that fails if any workflow other than `ci.yml` exists in `.github/workflows/`.
- During upstream syncs, run `git checkout --ours .github/workflows/` (or delete any re-added upstream workflow files) before committing the merge.

---

## 4. Recommended First PR on `LieuGroup/t3code`

Before writing any bot code, open one clean **chore PR** on `LieuGroup/t3code` that:

1. Deletes the 28 upstream-only workflows in `.github/workflows/`.
2. Replaces `ci.yml` with the lean `ubuntu-24.04` workflow above.
3. Adds `docs/BOT_FORK_GUIDE.md` (this guide) and links it from `AGENTS.md`.
