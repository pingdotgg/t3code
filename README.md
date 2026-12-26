<p align="center">
  <a href="https://heyparley.app/open-source/cue">
    <img src="./assets/prod/cue-macos-1024.png" width="84" height="84" alt="Cue icon" />
  </a>
</p>

<h1 align="center">Cue</h1>

<p align="center">Mission control for coding agents, your bots, tasks, and local deploys.</p>

<p align="center">
  <a href="https://github.com/ImLukeF/cue/releases/latest"><strong>Download for macOS (Apple Silicon)</strong></a> ·
  <a href="https://cue.heyparley.app/community">Community Themes & Panels</a> ·
  <a href="https://heyparley.app/open-source/cue">Overview</a> ·
  <a href="https://cue.heyparley.app">Hosted Web</a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="https://github.com/ImLukeF/cue/issues">Issues</a>
</p>

## Quick install

**macOS (Apple Silicon) & Linux:**

```sh
curl -fsSL https://raw.githubusercontent.com/ImLukeF/cue/main/scripts/install-cue.sh | sh
```

**Homebrew (macOS Apple Silicon):**

```sh
brew tap imlukef/cue https://github.com/ImLukeF/cue
brew install --cask imlukef/cue/cue
```

Or grab the signed macOS `.dmg` or Windows `x64` installer directly from [GitHub Releases](https://github.com/ImLukeF/cue/releases/latest).

## Make Cue yours (Themes & Custom Panels)

- **App Themes:** Pick from built-in themes (`Cue`, `Cue Electric`, `Cue Ocean`, `Classic`, `Rose`, `Grove`, `Ocean`, `Ember`, `Iris`), search Open VSX community themes under **Settings → Appearance → Add theme**, browse the [Cue Community Gallery](https://cue.heyparley.app/community), or ask any agent in Cue to build a live theme via `t3_theme_read` / `t3_theme_set`.
- **Hot-reloading Custom Right-Sidebar Panels (`~/.cue/panels/`):** Drop any `panel.json` + `index.html` into `~/.cue/panels/<id>/` (or ask an agent using `cue_panel_list` / `cue_panel_write`). Cue writes `AGENTS.md` and `cue-panel.d.ts` into `~/.cue/panels/` on startup so agents can build live custom panels that inherit your active theme and hot-reload on save.
- **UI Safety Net:** Press `Cmd+Option+Shift+Esc` (`Ctrl+Alt+Shift+Esc` on Windows/Linux) at any time to restore the default Cue theme and pause custom panels.

<p align="center">
  <a href="https://github.com/ImLukeF/cue/releases/latest">
    <img src="./apps/marketing/public/screenshots/cue-deploy-1600.jpg" alt="Cue running parallel coding agents across repos with live status, voice briefings, and one-click merge and deploy" width="960" />
  </a>
</p>

> **Unofficial open-source fork:** Cue is an independent, unofficial fork derived from the MIT-licensed [T3 Code](https://github.com/pingdotgg/t3code) source code. Cue is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

Cue runs the coding agents already installed on your machine (and on your linked remote servers or VPSes) and gives them one fast interface — plus a persistent automation layer for tasks, scheduled workers, voice briefings, and local merge-and-deploy workflows.

It works with **Claude Code, Codex, Cursor, OpenCode, Ollama (local & Cloud), Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, GitHub Copilot**, and any [ACP](./docs/user/providers-acp.md) agent. Bring your own subscriptions or local models; Cue does not resell tokens.

## What Cue does

- **Parallel threads across repos and machines.** Run multiple agents at once in isolated git worktrees on your laptop or on linked SSH / VPS machines, and switch models mid-thread.
- **Workers & Automations.** Define recurring scheduled jobs and trigger-driven task agents that watch queues, triage bugs, maintain servers, and report back when they need a decision.
- **Tasks & Plan built in.** Capture backlog ideas, group tasks by status, schedule work, and hand tasks straight to an agent without leaving the app.
- **One-step Merge & Deploy.** Merge a thread's worktree branch into your base branch, build and install locally in a clean temp worktree, and track undeployed commits per project.
- **Live Voice Briefings.** Hear concise spoken updates when long-running threads finish or need input, and reply, merge, deploy, or log to your plan hands-free (optional ElevenLabs / Fish / OpenAI / Gemini TTS).
- **Desktop, web, and phone.** Run locally or connect remotely over LAN, Tailscale, SSH, or Cue Connect.

## How it works

1. **Connect the agents you already pay for.** Sign in to Claude Code, Codex, Cursor, OpenCode, or any ACP agent on your machine — Cue drives them locally over a fast Node WebSocket server.
2. **Isolate every job in its own git worktree.** Interactive threads and background workers work side-by-side without clobbering your checkout.
3. **Review, merge, and ship from one place.** Inspect diffs, preview web apps and mobile simulators side-by-side, and merge or deploy when you're ready.

## Managing multiple threads

Running 5–10 agents in parallel usually means hunting through project trees to figure out what finished or got stuck. Cue's live Monitor HUD organizes every thread across all your projects and linked machines (Mac, Linux, or VPS) by what needs your attention right now — with toggleable **Widgets** so you only keep what you want on screen:

- **Needs you** — Threads waiting on a permission approval, question, or error, with inline Approve/Reply/Inspect actions right on the card.
- **Working** — Live cards showing what each active thread is doing right now (current command, file edit, tool step, and clickable inline subagents) across local and remote machines.
- **Merge & Deploy Queue** — Compact universal bar with an expandable dropdown tracking every running, queued, failed, restart-ready, and ready-to-deploy branch across all your projects.
- **Recent & Schedules (optional widgets)** — Toggle on from **Widgets** whenever you want recently finished threads or recurring scheduled runs in the sidebar.

## How Deploy works

Cue's deploy pipeline is built for solo builders shipping continuously from parallel agent threads — without clobbering worktrees or pushing broken builds to `main`:

1. **Explicit deploy scripts only.** Looks for a project script named `deploy`/`install`/`release`, common repo scripts (`scripts/deploy.sh`, `scripts/install-app.sh`, `scripts/build-app.sh`, including nested app folders), or `package.json` `deploy`. Plain `npm run build` scripts are never silently treated as deploys.
2. **One deploy at a time per project.** Parallel threads on the same repo serialize through a per-project lock so two deploys never race on `main` or overwrite `/Applications/<App>.app` at the same time. Refuses to run with uncommitted tracked changes.
3. **Single temp worktree, build before push.** Fetches `origin`, merges your thread's commit onto `origin/<default-branch>` locally inside one isolated worktree under `~/.cue/tmp-releases`, copies gitignored `.env` / `.env.local` from your main checkout, links dependencies offline, and runs the build/deploy command first. Real merge conflicts abort immediately with the exact files; if the build fails, `origin/<default-branch>` is never touched.
4. **Push & refresh (or clean PR handoff).** Only after the build succeeds does Cue push the merged commit to `origin/<default-branch>`, fast-forward your local base branch, and refresh your thread onto the merged tip. If `main` has branch protection enabled, Cue reports the rejection cleanly and points you to open a PR from the thread's branch instead (Cue's built-in Git/PR toolbar handles PR workflows natively).
5. **App restart & undeployed tracking.** Detects macOS `.app` installs, optionally restarts other apps automatically (and never auto-restarts Cue itself — giving you a one-click **Restart** button instead), and tracks undeployed commits per project.
6. **Ask any thread to deploy.** Say _"deploy this"_ in any chat and the agent invokes Cue's built-in `thread_deploy` tool — running the exact same pipeline in the background and posting status back into the thread.

## Mobile app

A dedicated Cue mobile app is planned. In the meantime, Cue stays wire-compatible with the official **T3 Code** iOS and Android apps — pair your phone over local Wi-Fi or Tailscale from **Settings → Cue Connect**.

## How Cue is different from T3 Code

Cue stays close to upstream T3 Code's architecture and periodically merges upstream improvements, while adding an opinionated personal automation layer on top:

| Area                                           | Upstream T3 Code               | Cue (this fork)                                                                        |
| ---------------------------------------------- | ------------------------------ | -------------------------------------------------------------------------------------- |
| **Core threads, diffs & providers**            | Full multi-agent control plane | Kept in sync with upstream                                                             |
| **Background workers & scheduled automations** | Single-run threads & workflows | **Workers**, **Tasks**, **Planner**, and trigger-driven background runs                |
| **Local merge & deploy**                       | Git commit / push / PR         | Built-in local merge-to-base, temp-worktree **Deploy**, and undeployed commit tracking |
| **Voice briefings & hands-free control**       | Voice dictation                | Optional live voice briefings and spoken thread control                                |
| **Local models & providers**                   | Cloud CLI & ACP agents         | Everything upstream plus isolated **Ollama & Ollama Cloud** support                    |
| **Workspace & themes**                         | Standard T3 themes             | Custom Cue themes, Instructions tab, and colour-coded activity feed                    |
| **State directory & identity**                 | `~/.t3`                        | Isolated `~/.cue` and `app.cue.desktop` so Cue and T3 Code can live side by side       |

## Build and run from source

Cue is currently in **macOS (Apple Silicon) Beta** — prebuilt signed DMGs are published to [GitHub Releases](https://github.com/ImLukeF/cue/releases), and the hosted web client lives at [cue.heyparley.app](https://cue.heyparley.app). Intel Mac, Linux, and Windows users can run from source below.

### Prerequisites

- **Node.js 22+** and **pnpm** (or `vp` via `vite-plus`)
- At least one coding agent CLI installed and signed in (for example `claude auth login` or `codex login`)

### Development mode

```bash
git clone https://github.com/ImLukeF/cue.git
cd cue
pnpm install
pnpm run dev
```

This starts the local Cue server and web UI. To launch the Electron desktop shell in development:

```bash
pnpm run dev:desktop
```

### Build the macOS desktop app (`/Applications/Cue.app`)

```bash
./scripts/update-cue.sh --no-sync
```

Optional environment variables:

- `CUE_HOME` — override the state directory (defaults to `~/.cue`)
- `CUE_VPS_HOSTS` / `CUE_VPS_HOST` / `CUE_VPS_DIR` (or `~/.cue/vps-hosts`, one SSH host per line) — optionally rebuild and install a matching Linux server binary on remote SSH hosts during `./scripts/update-cue.sh`

## Documentation

- [Install and first run](./docs/user/install.md)
- [Remote access and linked machines](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [Development runbook](./docs/operations/00_development.md)

[All docs](./docs/README.md) has the full index.

## License and Attribution

The source code in this repository is licensed under the [MIT License](./LICENSE).

Cue is an unofficial fork based on the MIT-licensed [T3 Code](https://github.com/pingdotgg/t3code) source code by T3 Tools, Inc. T3 Code, T3 Connect, and T3 Tools trademarks and brand assets belong to T3 Tools, Inc. See [TRADEMARK.md](./TRADEMARK.md) for the upstream trademark policy.
