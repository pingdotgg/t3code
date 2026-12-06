# Agent Maintenance & CI Guide for `LieuGroup/t3code`

This guide defines the engineering rules every coding agent (SWE 2.1 / Devin, Pi, Antigravity, Claude Code, or advisor models) must follow when building the Bot Platform on `LieuGroup/t3code` so we never break upstream T3 Code or block upstream merges.

See [docs/bots/README.md](./bots/README.md) for the platform's vision, custom ACP harness boundary, and model/reasoning allocation rules ([02_working_rules_and_models.md](./bots/02_working_rules_and_models.md)).

---

## 1. Engine Scope (Current Focus)

- **Active bot engines:** Claude Code, Antigravity (ACP), and Pi (including localhost models).
- **Future bot engine:** Standalone local custom ACP harnesses plugged in via upstream `acpRegistry` (`source: "local"`). See [docs/bots/01_custom_harness.md](./bots/01_custom_harness.md).
- **Repo agent routing:** Use SWE 2.1 for local (unconstrained by cloud cap) and cloud Devin (max 4 concurrent cloud sessions), Pi localhost models, Neon/Antigravity for design and general work, and stronger advisor models (such as Carbon) for hard problems, scaling reasoning effort to each task. See [docs/bots/02_working_rules_and_models.md](./bots/02_working_rules_and_models.md).
- **Out of scope for now:** Codex (do not add Codex-specific bot work, memory hacks, or tests unless explicitly requested).

---

## 2. Bot Platform Architecture and Upstream-Safety Rules

Upstream `pingdotgg/t3code` moves fast. Every agent working in `LieuGroup/t3code` must follow these non-negotiable rules.

### Rule 1: Build an Independent Fork Platform in `packages/bot-*`

- Put bot platform logic in new workspace packages:
  - `packages/bot-core` (domain logic, SQLite migrations, memory compiler and review worker, workspace management, MCP gateway, OAuth credential handling)
  - `packages/bot-ui` (optional shared React components for bot roster, memory, sessions, and sign-in UX)
- Never scatter bot helpers across `apps/server/src/orchestration-v2/` or `apps/web/src/`.
- Keep the platform independent and capable of coexisting with upstream T3 Code, including any future upstream `bots` feature. In `packages/contracts`, use `botPlatform` naming (`botPlatform.ts`, `botPlatform.*` RPC methods) so our wire contracts never collide with a future upstream `bots.ts` or `bots.*` namespace.

### Rule 2: Engines Are Execution Only

The Bot Platform owns memory, service access, session policy, and workspace policy. Claude Code and Antigravity are execution engines, not memory or MCP control planes.

- Claude Code runs with engine-native memory disabled (`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`) and an isolated `CLAUDE_CONFIG_DIR` owned by the platform.
- Antigravity runs with an isolated profile directory owned by the platform.
- Engine MCP configuration is strictly isolated and points only to the app's `/bot/mcp` gateway. Do not expose arbitrary user MCP configuration directly to an engine.
- Pass platform memory and tool restrictions through existing adapter prompt/config/env inputs (`antigravityAppendsSystemPrompt`, Claude CLI flags / isolated settings) rather than rewriting provider internals.
- Treat `ClaudeProvider.ts`, `AntigravityAdapterV2.ts`, `AntigravityProvider.ts`, and `packages/provider-acp` as upstream-owned unless a thin hook is strictly required.

### Rule 3: Preserve the 3-Layer Session Model

1. **Bot identity** — the durable Bot the user talks to.
2. **Bot conversation/session projection** — one continuous main conversation per Bot, with explicit "New session" reset dividers, plus optional side/project threads.
3. **Underlying execution threads** — T3 Code `OrchestrationV2` threads that execute turns for the projected bot sessions.

Do not leak execution-thread details into user-facing bot concepts except where the platform intentionally exposes history or debugging.

### Rule 4: Keep Workspaces Bot-Owned

- Each Bot gets a dedicated workspace at `<userdata>/bot-workspaces/<botId>` with mode `0700`.
- Bots may additionally bind to T3 Projects through `bot_project_bindings`.
- Never use the developer's live T3 user data as test data or mutation scratch space.

### Rule 5: Memory Is Platform-Owned and Cache-Safe

- Memory lives in `bot_memory_facts` with FTS5 search.
- Fact dimensions: `profile` | `journal`; `shared` | `bot` | `project` scope; `essential` | `searchable` prompt tier; `active` | `paused` | `forgotten` soft-delete state; `user_locked` protection.
- Memory injection must include a linear-time safety guard.
- Prompt injection is prefix-cache-safe: send the stable turn-1 memory packet, then deltas; after compaction or session reset, resend the full packet.
- Memory review is a durable after-chat worker and must use the cheapest available Claude Code or Antigravity model that can perform the review.

### Rule 6: MCP Access Goes Through the App-Owned Lazy Gateway

- The app owns a shared MCP service catalog, per-bot service switches, OAuth 2.1 PKCE flow state, and a credential store written with mode `0600`.
- OAuth sign-in appears to users as in-chat Sign-in Cards.
- Engines see only the lazy gateway at `/bot/mcp`, through `bot_service_search` and `bot_service_call`.
- The lazy gateway should cost roughly 100 tokens per turn and must not bust the prompt cache when service catalog entries or credentials change.
- Never put OAuth access tokens, refresh tokens, PKCE verifiers, or other secrets into wire contracts, logs, prompts, or client-visible connection/card payloads.

### Rule 7: Stay Inside Thin, Marked Upstream Hook Points

Agents may only touch upstream files at thin, explicit hook points that call into `packages/bot-core`:

1. `apps/server/src/orchestration-v2/ProviderTurnStartService.ts` — inject the compiled bot + project memory packet before a turn starts.
2. `apps/server/src/orchestration-v2/ProviderSessionManager.ts` — configure engine memory isolation, isolated profiles/config, and the `/bot/mcp` gateway for Claude Code and Antigravity.
3. `apps/server/src/orchestration-v2/Orchestrator.ts` — register `bot-core` event handlers and outbox effects.
4. `apps/server/src/mcp/McpHttpServer.ts` (or the upstream file that owns the MCP HTTP listener) — mount the app-owned `/bot/mcp` gateway without disturbing upstream MCP routes.
5. `apps/web` / `apps/mobile` — mount bot roster, memory, session, service, and Sign-in Card UI at narrow composition points.

If a task appears to require editing more than 10 lines in an upstream file, extract the logic into `packages/bot-core` and leave a 1–3 line call site in the upstream file. Every upstream edit must be wrapped in clearly marked comments:

```ts
// BEGIN LILBOT-HOOK: bot-memory-injection
...
// END LILBOT-HOOK
```

This makes `git merge upstream/main` conflict resolution mechanical and fast.

### Rule 8: Keep Upstream Merges Small and Frequent

- Never rebase `main` onto upstream (it rewrites history for all agents). Always use a merge commit:
  ```bash
  git fetch upstream
  git checkout -b sync/upstream-YYYY-MM-DD
  git merge upstream/main
  ```
- Resolve conflicts strictly in favor of upstream outside `LILBOT-HOOK` blocks, `packages/bot-*`, and fork-owned CI/docs.
- Run lint, typecheck, and `packages/bot-core` + affected server tests before merging the sync PR.

### Rule 9: Required Verification Before Any Agent Opens a PR

Before opening a PR, the agent must run and pass:

1. Typecheck on touched packages, `apps/server`, and any touched client app.
2. Unit tests for `packages/bot-core` and any touched `apps/server/src/orchestration-v2/` tests.
3. The fork's lean CI-equivalent changed-path checks (`vp run check:changed` locally).
4. Diff hygiene check: `git diff --stat` must confirm no accidental formatting churn or edits outside `packages/bot-*`, `packages/contracts/src/botPlatform*`, fork-owned CI/tooling/docs, and the approved hook points.

Never run a bare `vp lint` or `vp run lint`: a full-repo lint with JS plugins has hit 4.4 GB on the 16 GB leader. Lint only what changed, with `vp run check:changed` or `vp lint --threads=2 <changed files>`.

### Rule 10: Put These Rules in `AGENTS.md` at Repo Root

- Keep a dedicated `## LieuGroup Fork Rules` section at the top of `AGENTS.md` in `LieuGroup/t3code` so Claude Code, Antigravity, and Devin automatically load these rules on every session start.

---

## 3. Fork CI Baseline (Post-PR #1)

PR #1 already removed the 28 upstream-only workflow files. `.github/workflows/` now intentionally contains only `ci.yml`; do not recreate the removed upstream release, mobile EAS, relay deploy, OSS governance, or niche telemetry workflows during ordinary feature work.

The remaining `ci.yml` is fork-owned and lean:

- `workflow-guard` fails if any workflow other than `ci.yml` reappears.
- `changes` uses inline `git diff --name-only` path detection in the workflow itself. It does not use `dorny/paths-filter` or `.github/scripts/ci-changes.cjs`.
- `bot-core` runs when `packages/bot-*` changes, and also when shared workspace/toolchain/CI dependency changes affect bot packages.
- `server-check` is a single job that runs the server typecheck plus targeted `orchestration-v2` tests. There is no feature-flag matrix.
- `web-typecheck` runs only for web-affecting changes.
- Jobs run on standard GitHub `ubuntu-24.04` runners, not Blacksmith runners.

When merging `upstream/main`, Git may try to re-add or conflict on `.github/workflows/`. During upstream syncs, delete any re-added upstream workflow files (or `git checkout --ours .github/workflows/` when appropriate) before committing the merge. The `workflow-guard` job is the backstop, not the primary cleanup mechanism.

---

## 4. Delivery Waves After PR #1

PR #1 is complete: the upstream workflow noise is gone, the lean inline-diff CI exists, and this guide is linked from `AGENTS.md`.

Later bot-platform work should proceed in narrow waves:

1. Wave 0–1 (shipped): fork rules/CI alignment, `packages/bot-core`, `botPlatform` contracts, SQLite persistence, continuous sessions with in-place rotation, cache-safe memory + reviewer, lazy `/bot/mcp` gateway + Sign-in Cards, Pi isolation, `<t3_workspace>` ambient awareness, and `BotT3AppBridge`.
2. Next waves (see [docs/bots/00_vision_and_architecture.md](./bots/00_vision_and_architecture.md)): Living Cockpit (`bot_state` + sandboxed workspace view), closed-loop triggers and worker callbacks, Decision/Approval Cards with the Autonomy Ladder, and optional local custom ACP enablement.
3. Every wave keeps the architecture boundaries in section 2 and verifies both upstream regression surfaces and new bot behavior before review.
