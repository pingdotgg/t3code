<h1 align="center">mncode</h1>

<p align="center">Local-first control plane &amp; in-app MLX fine-tuning interface for coding agents.<br/>
<em>An unofficial fork based on the MIT-licensed <a href="https://github.com/pingdotgg/t3code">T3 Code</a> source code (not affiliated with or endorsed by T3 Tools, Inc.).</em></p>

## What mncode adds

- **Agent Control Plane (`Settings → Control plane`):** thread-tree usage observatory (uncached vs cached tokens, estimated USD, 9 derived run outcomes), provider quota pools with ADR-0032 side-effect failover guards, durable stretch budgets & stuck-loop detector with 1-click Continue, named agent profiles (`@explorer`, `@reviewer`, Persona Pack) with explicit provider governance capability matrix and fail-closed Claude/Codex sandboxing, fail-closed MCP policy engine + SHA-256 single-use approval replay executor + redacted audit trail, provenance-gated FTS5 memory with secret hygiene and 1-click Undo, and Preview Browser **Take-the-Wheel** human handoff.

- **Local-first inference registry &amp; gateway** (`Settings → Inference`): supports `llama.cpp`, LM Studio, Ollama, TensorFold, and Apple Silicon **MLX (`mlx_lm.server`)** with per-server queues, queue position badges, TTFT &amp; decode tok/s stats, prompt cache health, probe freshness, vision detection/testing, bounded retries (never retrying cancellations), loop/rant/hang watchdog, fallback servers while primary is down, one-step `"Use a local model"` setup, `"Find server"` repair, and cross-machine server sharing.
- **In-app MLX fine-tuning &amp; closed-loop evals** (`Settings → Training`): durable SQLite thread curation, 9-category secret/PII redaction (always-on key/token/credential passes plus configurable env/path/email/entropy passes and custom literal terms) with pre-export audit preview, SFT &amp; DPO dataset extraction, `mlx_lm.lora` / `mlx_lm.fuse` orchestration with exclusive GPU/Inference drain lock, live loss/tok-sec charts, one-click adapter serving into the Inference Gateway, and offline coding + held-out perplexity evals.
- **Multi-account rotation &amp; SSH runtime resilience:** client-scoped account rotation for new threads (`Settings → Providers → Account rotation`, model-scoped quota windows, duplicate-login deduplication, and fallback model routing), SSH server runtime upload (`scripts/mvn-build-remote-runtime.sh`) with fallback to already-installed runtimes when a fork archive is unpublished, and Expo Modules 2.0 iOS updates.
- **Local providers &amp; UI polish:** Pi managed provider + lean MCP tools, OpenCode &amp; Codex gateway routing, NoName ACP bridge + PATH auto-enable, Add Project machine picker + folder browser, Two-Tone Dark + OLED themes, and title-first sidebar cards with collapsible `Settled`.
- **Security hardening (`0.1.13-pr.16076.34`):** fail-closed Windows loopback tunnel peer-ownership verification, explicit Electron main/subframe permission allowlists, mobile WebView scheme/navigation confinement, single-use session/command/cwd-bound ACP execute grants with explicit prompt disclosure, symlink-safe Pi workspace containment, anchored OpenCode internal path rules, DNS + IP-pinned link-local/IMDS blocking for inference discovery, pre-clip/pre-escape dataset secret redaction (including object keys), and hardened peer/OTLP/relay/CI boundaries.

---

<p align="center">
  <a href="https://t3.codes/download"><strong>Download</strong></a> ·
  <a href="https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824">iOS</a> ·
  <a href="https://play.google.com/store/apps/details?id=com.t3tools.t3code">Android</a> ·
  <a href="https://app.t3.codes">Web</a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="https://discord.gg/jn4EGJjrvv">Discord</a>
</p>

<p align="center">
  <a href="https://t3.codes">
    <img src="./.github/readme/hero.webp" width="100%" alt="T3 Code on desktop with a finished Claude thread, next to the phone app asking to approve a command from Codex" />
  </a>
</p>

T3 Code runs the coding agents on your machine and gives them one fast interface. Start a thread at your desk, then approve the next step from your phone.

It works with Claude Code, Codex, Cursor, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent. If an agent is set up on your computer, T3 Code can control it.

## What you get

- **Your subscriptions.** T3 Code does not resell tokens. It drives the agents you are already signed in to.
- **Every agent in one place.** Change models in the middle of a thread. Let Claude hand a task to Codex.
- **Desktop, web, and phone.** One server, and every client shows the same threads. There are apps for iOS and Android.
- **Remote ready.** Run agents on any machine. Connect over your local network, Tailscale, or [T3 Connect](./docs/user/remote-access.md).
- **Git built in.** Each thread can work in its own worktree. Review the diff, then commit, push, and open a pull request with one button.
- **Fast.** Performance is a feature here. We measure it, and we treat a dropped frame as a bug.
- **Open.** Source code is MIT licensed. If you don't like something, fork it under your own branding (see [Trademarks and forks](#trademarks-and-forks)).

## Install

### Desktop app

[Download T3 Code](https://t3.codes/download) for macOS, Windows, or Linux. You can also use a package manager:

| Platform       | Command                                                              |
| -------------- | -------------------------------------------------------------------- |
| macOS          | `brew install --cask t3-code`                                        |
| Windows        | `winget install T3Tools.T3Code` or `scoop install extras/t3code`     |
| Arch Linux     | `yay -S t3code-bin`                                                  |
| Nix            | `nix profile add github:NixOS/nixpkgs/nixos-unstable#t3code`         |
| Debian, Ubuntu | `.deb` from [Releases](https://github.com/pingdotgg/t3code/releases) |

### Command line

This installs the `t3` command. Run `t3` to start the server and open the web app.

```bash
curl -fsSL https://t3.codes/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://t3.codes/install.ps1 | iex
```

To try it once without an install, run `npx t3@latest`.

### Phone

Get the app from the [App Store](https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824) or [Google Play](https://play.google.com/store/apps/details?id=com.t3tools.t3code). Then follow [remote access](./docs/user/remote-access.md) to connect it to your computer.

### Sign in to an agent

T3 Code needs one agent that is installed and signed in. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`.

[Provider setup](./docs/user/install.md#providers) has the steps for each agent. [Install T3 Code](./docs/user/install.md) covers nightly builds, AppImage, WSL, and NixOS.

## "Wait, what are you selling me?"

Nothing. We built T3 Code because we wanted the best possible development experience with agents. We were inspired by existing solutions like the Codex desktop app, Conductor, Claude Desktop and Cursor Glass, but none met our bar.

We wanted something performant, remote-ready, and truly open. If we ever go the wrong direction, we want you to have everything you need to fork the source code and build the tool that you want, under your own name and branding.

## Documentation

- [Install and first run](./docs/user/install.md)
- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [FAQ](./docs/user/faq.md)

[All docs](./docs/README.md) has the full list.

## Contributing

We have limited review capacity. Small, focused fixes are the most likely to be merged. Features need an approved discussion first.

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) before you report a bug or open a pull request.
- Put feature requests in [Ideas](https://github.com/pingdotgg/t3code/discussions/categories/ideas).
- Build from source with the [development runbook](./docs/operations/00_development.md#first-checkout). The [architecture overview](./docs/internals/01_architecture.md) explains how it works.
- Get help in [Discord](https://discord.gg/jn4EGJjrvv).

## License

The source code in this repository is licensed under the [MIT License](./LICENSE).

## Trademarks and forks

The MIT license applies **only to the source code**. It does not grant any rights to T3 Tools, Inc.'s trademarks, branding, or trade dress, including the **T3 Code** name, wordmark, logos, and application icons.

If you fork, redistribute, or build on T3 Code's source code:

- **Use your own branding.** Replace the T3 Code name, wordmark, logos, and application icons in any public fork, redistributed build, website, package, or app store listing.
- **Be explicitly clear that your project is unofficial.** Do not use the T3 Code name, wordmark, logo, or branding in your own projects without making it unmistakably clear that your project is unofficial and not affiliated with or endorsed by T3 Tools, Inc.

Using our name, wordmark, logo, or branding in a way that suggests official status or affiliation is trademark infringement and unlawful. **Any project indicating or implying that it is an official version of T3 Code when it is not will be pursued to the full extent of the law.**

See [TRADEMARK.md](./TRADEMARK.md) for the full trademark and branding policy.
