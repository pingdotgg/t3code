<h1 align="center">mncode</h1>

<p align="center">
  <strong>mncode</strong> (<code>v0.1.17-pr.16076.82</code>) is an unofficial fork of the MIT-licensed
  <a href="https://github.com/pingdotgg/t3code">T3 Code</a> source code that adds the
  <strong>Agent Control Plane</strong>, <strong>Bots</strong>, <strong>OpenConnect</strong>
  (100% Cloudflare-native open-source relay &amp; Passkey/OAuth auth with zero Clerk),
  a local-first inference gateway (including Apple Silicon MLX),
  in-app MLX fine-tuning, and multi-account rotation.<br />
  <em>Not affiliated with, endorsed by, or maintained by T3 Tools, Inc.</em>
</p>

<p align="center">
  <a href="#what-mncode-adds">Features</a> ·
  <a href="#agent-control-plane">Control Plane</a> ·
  <a href="#bots">Bots</a> ·
  <a href="#building-and-running-from-source">Build from Source</a> ·
  <a href="./CHANGELOG.md">Changelog</a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="./SECURITY.md">Security</a> ·
  <a href="./TRADEMARK.md">Trademarks</a>
</p>

Everything else builds on the MIT-licensed T3 Code architecture: the same threads, projects, Git worktrees, remote environments, and coding-agent providers (Claude Code, Codex, Cursor, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent) across **web**, **desktop (Electron)**, and **mobile (iOS &amp; Android)**.

## What mncode adds

### Agent Control Plane

In a checkout of this repository, use the [mncode-team skill](.agents/skills/mncode-team/SKILL.md) with a skill-aware agent. Try “Use mncode-team to check which models can build and review this project without starting any tasks.” It can use role preferences from t3-pstack, p3-stack or mneves-fable-orchestrator. Start delegation inside mncode. External MCP clients cannot call `delegate_task`.

Governed, observable agent operations (`Settings → Control plane`) alongside standard threads:

- **Thread-tree usage observatory:** see uncached input, cache reads and writes, output and estimated USD across a thread and its delegates. Check the counts of complete, partial and unmetered turns before comparing totals. Reasoning is part of output. Stretch budgets use measured usage on interrupted and cancelled runs, with legacy estimates reserved for completed and failed runs.
- **Focused reads and resumptions:** rule 1.8 is on by default in curated and strict modes across providers. It asks agents to search first, reuse results and resume from verified work. Restarts can include the next plan step and last error. Pi keeps a short excerpt of long bash output when it has a full log path.
- **Provider quota pools &amp; stretch budgets:** ADR-0032 side-effect failover guards, durable cross-thread stretch budgets, stuck-loop detection, and 1-click Continue tokens. Your own message starts a fresh budget.
- **Named agent profiles &amp; curated/strict agent rules:** `@explorer`, `@reviewer`, Persona Pack, and configurable curated/strict agent rules across Web, Desktop, and Mobile settings with explicit provider governance capabilities and fail-closed Claude/Codex sandboxing.
- **Fail-closed MCP governance &amp; approvals:** deterministic policy engine, SHA-256 single-use approval replay executor, and redacted audit trail (`mcp_audit`, `mcp_approvals`).
- **Provenance-gated FTS5 memory:** secret-checked agent memory entries with 1-click Undo/Restore.
- **Take-the-Wheel preview control:** explicit human handoff/release locking for browser preview automation.

### Bots

Persistent, workspace-aware agents integrated into mncode's server, web, desktop, and mobile surfaces:

- **Hatch Bot (`@hatch`):** describe the bot you want in plain language; Hatch asks a few focused questions, drafts the bot design (role, anti-jobs, tools, routines), and creates it only after your explicit approval.
- **Routines:** schedule bots with interval, fixed-time, one-shot, or signed webhook triggers (with silent no-update runs so quiet checks never spam notifications) plus one-click test runs and per-bot hourly run caps.
- **Playbooks:** write reusable Markdown playbooks once (`playbooks/<slug>.md`) with optimistic-concurrency editing and attach them to routines or run them on demand.
- **Memory:** every bot keeps editable, path-confined Markdown files (`IDENTITY.md`, `MEMORY.md`, `topics/recent-activity.md`, archive rollovers) with atomic writes and secret redaction.
- **Multi-project:** assign multiple projects to a single bot so it can coordinate work and launch threads across repositories.
- **Nested threads:** threads created by a bot nest cleanly underneath the bot's main thread and project context.
- **`@mentions` &amp; loop-safe handoffs:** mention `@bot` in any thread to hand off work between bots with bounded delegation depth, cycle prevention, and coalesced completion notifications.
- **Bot Mode:** toggle the sidebar into a dedicated Bot Mode layout alongside standard Projects Mode across web, desktop, and mobile.
- **Connected apps:** configure per-bot GitHub, Linear, and Streamable HTTP MCP catalog entries with write-only secret storage and URL validation (runtime MCP injection into provider sessions is planned).

### Local-first inference &amp; in-app MLX fine-tuning

- **Inference registry &amp; gateway** (`Settings → Inference`): supports `llama.cpp`, LM Studio, Ollama, TensorFold, and Apple Silicon **MLX (`mlx_lm.server`)** with per-server queues, queue position badges, TTFT &amp; decode tok/s stats, prompt cache health, probe freshness, vision checks, bounded retries (never retrying cancellations), loop/hang watchdog, fallback servers while primary is down, one-step `"Use a local model"` setup, `"Find server"` repair, and cross-machine server sharing.
- **In-app MLX fine-tuning &amp; closed-loop evals** (`Settings → Training`): durable SQLite thread curation, 9-category secret/PII redaction (always-on key/token/credential passes plus configurable env/path/email/entropy passes and custom literal terms) with pre-export audit preview, SFT &amp; DPO dataset extraction, `mlx_lm.lora` / `mlx_lm.fuse` orchestration with exclusive GPU/Inference drain lock, live loss/tok-sec charts, one-click adapter serving into the Inference Gateway, and offline coding + held-out perplexity evals.

### Multi-account rotation, clients &amp; security

- **Multi-account rotation &amp; SSH resilience:** client-scoped account rotation for new threads (`Settings → Providers → Account rotation`, model-scoped quota windows, duplicate-login deduplication, and fallback model routing) and SSH server runtime upload (`scripts/mvn-build-remote-runtime.sh`) with fallback to already-installed runtimes.
- **Automatic No project repository assignment:** completed top-level turns in **No project** automatically move into the matching durable hosted local Git repository project (creating it with discovered brand/`README.md` project logos when missing) using local Git metadata with zero model calls (`Settings → Threads → Auto-assign No project threads`).
- **Web, Desktop &amp; Mobile `mncode` apps:** standalone neutral `app.mncode*` platform identity (`packages/shared/src/productIdentity.ts`), shared Icon Composer icon across desktop and mobile (`vp run icons:export:mobile`), `mn` CLI binary (with `mncode` and `t3` aliases) with `MNCODE_*` environment aliases, `mncode://` alongside `t3code://` pairing links, Two-Tone Dark + OLED themes, and title-first sidebar cards with collapsible `Settled`.
- **OpenConnect Cloudflare Relay (`infra/openconnect`):** 100% Cloudflare-native open-source replacement for hosted T3 Connect and Clerk across web, desktop, and mobile — using Workers Free, D1, SQLite-backed Durable Objects (`UserVaultDO` + Hibernatable WS `EnvironmentEdgeDO`), Passkeys + OAuth 2.1 PKCE + Device Flow + DPoP, blind-relay `t3-rpc-v2` E2EE (`e2ee_v1:p256-hkdf-aes256gcm`), hibernatable Guest WebSockets (`/api/guest/ws` with SSE fallback), and 1st-level wildcard subdomain origin isolation (`*.<envDomain>`). See [infra/openconnect/README.md](./infra/openconnect/README.md).
- **Security hardening, performance &amp; formal verification (`v0.1.13-pr.16076.36` – `v0.1.13-pr.16076.43`):** full-project security audit remediations across OpenConnect (`SA-001`, `SA-002`) and MCP governance (`request_secret.value` write+read redaction and inline-value approval block, scheduled/sandboxed policy resolution in live + replay paths, approval-replay scope & atomic expiry enforcement, strict `memory_find` identity scoping), stretch-budget usage reactor & lease cleanup, atomic scheduled-task global capacity locking, generation-bound preview Take-the-Wheel handoff, hardened SSRF/IMDS checks, least-privilege bot factory and delegated-child lineage guards, indexed SQLite bot stats, coalesced `BotEventRouter` cursoring, tightened Electron CSP, mobile WebView/URL confinement, 6 `everystate`-verified TLA+ specs (`specs/tla/`, `vp run verify:tla`), and deterministic property test suites. See [CHANGELOG.md](./CHANGELOG.md) for the full release summary.

## Building and running from source

Prerequisites: **Node.js `26.13.1`** and **pnpm `12.14.0`** (see [development runbook](./docs/operations/00_development.md#first-checkout)).

```bash
git clone https://github.com/mneves75/mncode.git
cd mncode
git checkout main
pnpm install
```

### Run locally

```bash
# Start server + web UI in development mode
./node_modules/.bin/vp run dev

# Start Electron desktop app in development mode
./node_modules/.bin/vp run dev:desktop

# Build desktop artifacts (macOS arm64 DMG example)
./node_modules/.bin/vp run dist:desktop:dmg:arm64

# Run targeted fast checks for your branch changes
./node_modules/.bin/vp run check:changed
```

### Mobile app (`apps/mobile`)

The mobile client builds from `apps/mobile` using Expo (`mncode` display name, `app.mncode` neutral default bundle/package ID, shared desktop Icon Composer icon, and `mncode://` deep links alongside `t3code://` pairing compatibility). Fork builds disable upstream OTA update feeds unless `MNCODE_MOBILE_UPDATES_URL` is explicitly set. Configure personal signing and EAS settings in `.env` via `MNCODE_IOS_BUNDLE_ID`, `MNCODE_APPLE_TEAM_ID`, `MNCODE_EAS_OWNER`, and `MNCODE_EAS_PROJECT_ID` (or `T3CODE_IOS_PERSONAL_TEAM=1`) and run `expo prebuild --clean` before native Xcode/Gradle builds.

### Sign in to an agent

mncode drives the coding agents already installed and signed in on your machine (or your local MLX / `llama.cpp` / Ollama / LM Studio server). For example, install Claude Code and run `claude auth login`, or install Codex CLI and run `codex login`. See [provider setup](./docs/user/install.md#providers).

## Documentation

- [Development runbook](./docs/operations/00_development.md)
- [Architecture overview](./docs/internals/01_architecture.md)
- [Remote access](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [Security model](./SECURITY.md)
- [All docs](./docs/README.md)

## Alongside T3 Code

- **Independent fork &amp; branding:** mncode uses its own display branding (`mncode`), independent fork builds, and its own repository (`mneves75/mncode`), and never pulls upstream Expo OTA update feeds unless `MNCODE_MOBILE_UPDATES_URL` is explicitly configured. Existing mobile bundle IDs, desktop safe-storage names, and upstream-hosted `t3.codes` / `app.t3.codes` link/auth references are kept where needed so existing local installs and pairing flows continue working.
- **Issues &amp; contributions:** report mncode issues and open pull requests in [`mneves75/mncode`](https://github.com/mneves75/mncode), never upstream at `pingdotgg/t3code`.

## License &amp; Trademarks

The source code in this repository is licensed under the [MIT License](./LICENSE).

The MIT license applies **only to the source code**. It does not grant any rights to T3 Tools, Inc.'s trademarks, wordmarks, logos, or application icons, including the **T3 Code**, **T3 Connect**, and **T3 Tools** names and branding. See [TRADEMARK.md](./TRADEMARK.md) for the full upstream trademark and branding policy.
