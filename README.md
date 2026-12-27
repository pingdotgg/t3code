<p align="center">
  <a href="https://github.com/akshaynexus/akcode">
    <img src="./assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="AK Code logo" />
  </a>
</p>

<h1 align="center">AK Code</h1>

<p align="center">
  An unofficial, backwards-compatible personal fork of <a href="https://github.com/pingdotgg/t3code">T3 Code</a> — the open-source control plane for coding agents.
</p>

<p align="center">
  <a href="https://github.com/akshaynexus/akcode/releases/latest"><strong>Download Latest Release</strong></a> ·
  <a href="./docs/AKCODE.md">What AK Code Adds</a> ·
  <a href="./docs/operations/06_fork.md">Switching &amp; Builds</a> ·
  <a href="./docs/README.md">All Docs</a> ·
  <a href="https://github.com/akshaynexus/akcode-progress">akcode-progress (Rust)</a>
</p>

> **Unofficial Fork Notice:** AK Code is an independent, unofficial personal fork of [T3 Code](https://github.com/pingdotgg/t3code), built under the MIT source license. It is **not affiliated with, endorsed by, or maintained by T3 Tools, Inc.** All user-facing branding, icons, and package identifiers have been replaced with AK Code branding per [TRADEMARK.md](./TRADEMARK.md), while internal data paths (`~/.t3`, `t3code-v2`, `akcode` + `t3` CLI alias, `t3_*` MCP tools) remain compatible so you can switch back and forth with zero data duplication.

<p align="center">
  <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/akcode-home.png" width="100%" alt="AK Code workspace home screen" />
</p>

AK Code runs the coding agents already installed on your machine (Claude Code, Codex, Antigravity, OpenCode, Grok Build, Kiro, Pi, Muse Code, fx, GitHub Copilot, and any [ACP](./docs/user/providers-acp.md) agent) behind one fast desktop, web, and mobile interface — extending upstream T3 Code with multi-provider `/swarm` orchestration, live Progress & ETA bars, spatial Infinity canvas, pooled quota forecasts, Point & Comment annotations, unified drag-and-drop references, one-answer timeline folding, host observability, Arch Linux AUR packages, and a single-command parallel release pipeline.

## What AK Code adds over upstream T3 Code

| Area                                                           | What AK Code adds                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Usage Forecasts, Even-Pace Bars & Custom Date Ranges**       | Segmented usage limit bars with remaining %, reset timers, and even-pace markers, plus multi-account pooled quota forecasts (`burn/h`, projected depletion, next reset recovery) and a custom date-range picker across Web, Desktop, React Native, and Nitro (adapted from [Better T3](https://github.com/paolo-auletta/better-t3)).                                        |
| **Point & Comment (`Alt+Mod+C`)**                              | Draw a selection box directly on images, PDFs, videos, or HTML previews to capture an annotated crop + exact coordinates and attach or send a comment straight into the thread — with touch region selection on both mobile apps (adapted from [Better T3](https://github.com/paolo-auletta/better-t3)).                                                                    |
| **Unified Drag & Drop References**                             | Drag any visible file link, chat/thread, subagent, pull request, issue, or panel tab straight into the composer (main or pop-out windows) as a structured chip the agent can follow, plus touch-ergonomic **Reference in message** actions on mobile (adapted from [Better T3](https://github.com/paolo-auletta/better-t3)).                                                |
| **One-Answer Timeline Folding, Voice Guard & Attention Badge** | Folds multi-wake intermediate agent replies into one crisp expandable summary line above the final answer, asks before discarding ≥10s voice recordings, and shows a collapsed-sidebar attention counter across Web/Desktop and mobile (adapted from [Better T3](https://github.com/paolo-auletta/better-t3)).                                                              |
| **`/swarm` Multi-Provider Parallel Agent Swarms**              | Proposes up to 100 tasks across providers, runs **probe tasks first** (pausing before spending quota if a probe fails), isolates Git worktrees per worker, enforces per-account usage ceilings, and runs cross-provider diff verification across CLI, Web/Desktop, and mobile (adapted from [Synara](https://github.com/Emanuele-web04/synara)).                            |
| **AK Code Infinity & Bubble Storage Graph**                    | Multi-thread spatial canvas (`/infinity`) with draggable/zoomable panes, minimap, and focused replies, plus a zoomable **Worktree Space** bubble graph showing safe-to-clean, unsaved, and idle worktrees across all clients (adapted from [Synara](https://github.com/Emanuele-web04/synara)).                                                                             |
| **Recent-Threads Issues Focus & Multi-Select Batch Fix**       | Focuses Issues & PRs on your last 20 (or 10) recent threads by default instead of every project, and lets you multi-select issues and click **Fix N issues in new thread** linked to issues & PRs across Web, Desktop, and mobile.                                                                                                                                          |
| **PR Auto-Fix CI & Zero-Token Watch Gates**                    | Opt-in per-PR CI auto-fix (3-attempt guard, clean-checkout check) plus zero-token scheduled watch gates (`pr-checks`, `branch-head`, `https://` URL) that only wake an LLM when deterministic state actually changes (adapted from [Synara](https://github.com/Emanuele-web04/synara)).                                                                                     |
| **Live Progress & ETA Reporter (`akcode-progress`)**           | Monitor concurrent builds and parallel lanes across threads, with live ETAs, rates, CPU, RAM, disk I/O, and process counts. Web, Desktop, and mobile support automatic terminal detection and reports from [`akcode-progress`](https://github.com/akshaynexus/akcode-progress). Automatic detection covers OSC `9;4`, Ninja/ROM builds, `git`, `curl`, `wget`, and `rsync`. |
| **macOS Notch Island, Global Quick Chat & AC Keep Awake**      | Native Swift macOS Notch Island (`native/notch-island/`), global Quick Chat shortcut (`Shift+Cmd+Space`) + Spotlight Mini Chat, and AC-power Keep Awake while agents or remote sessions are active (adapted from [Synara](https://github.com/Emanuele-web04/synara)).                                                                                                       |
| **Hyprland / Arch Window Controls & Compositor Blur**          | Native `hyprctl` minimize/maximize, GNOME/KDE window button layouts, and persistent translucent compositor blur / macOS vibrancy toggle in **Settings → Appearance** (adapted from [Synara](https://github.com/Emanuele-web04/synara)).                                                                                                                                     |
| **Runtime Power-User Stack**                                   | Single-process stdio MCP multiplexer (partitioned by protocol handshake), opt-in Codex draft pre-warming, adaptive transport probe timeout memory, and managed terminal OSC + `/proc` subprocess activity indicators (adapted from [Synara](https://github.com/Emanuele-web04/synara)).                                                                                     |
| **Vibe-Coder Ergonomics & Fullscreen Mermaid Viewer**          | Scroll-wheel effort bars, `Shift+Tab` effort cycling, `Alt+]` favorites-first model cycling, `Ctrl+Alt+P` one-chord commit & push, dictation Enter-to-finish & auto-send, `Mod+Alt+A` attention cycling, and fullscreen zoomable Mermaid diagrams across Web and mobile (adapted from [Synara](https://github.com/Emanuele-web04/synara)).                                  |
| **Live btop-style System Performance (`/system`)**             | Dedicated full-screen monitor with per-core CPU grids, sparklines, memory/swap, multi-GPU telemetry (AMD Radeon + NVIDIA), disk & network I/O, sortable processes, configurable `1s–15s` refresh, and lightweight live load in Thread Details across Web, Desktop, and mobile.                                                                                              |
| **Storage Analyzer & Trash File Manager**                      | WizTree/TreeSize-style recursive folder size scanner across mounted disks with rename, move, and Trash-backed recoverable deletion.                                                                                                                                                                                                                                         |
| **Provider Fallback, Reset Credits & Subagent Takeover**       | Ordered provider/model priority lists (service-wide or per-device overrides), quota inspection, reset-credit redemption, and one-click **Continue on next provider** takeover across Web, Desktop, Mobile, CLI (`akcode fallback`, `akcode thread resume`), and MCP tools.                                                                                                  |
| **All-in-One Migration Wizard, GNOME Launcher & Arch AUR**     | Guided T3 ↔ AK Code switch, opt-in `~/.t3` data directory mover, Linux AppImage + GNOME desktop launcher install, headless `akcode` CLI installer, one-scan multi-device Android QR pairing, and Arch Linux AUR packages (`akcode-bin` & `akcode-cli-bin`).                                                                                                                 |
| **Markdown Preview Modes & Antigravity Auto Mode Fix**         | Floating **Dialog** (default) or **Side panel** Markdown reader without the file explorer, remembered default Git clone folder, safe worktree cleanup, and fixed Antigravity Auto mode command approvals.                                                                                                                                                                   |

See **[docs/AKCODE.md](./docs/AKCODE.md)** for the full breakdown, CLI commands, MCP tools, and architecture notes.

## Screenshots

> All screenshots were captured in dark mode from isolated dev profiles with realistic mock data.

### Usage Forecasts, Even-Pace Bars & Custom Date Ranges

<table>
  <tr>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.3/ak-better-usage.png" alt="Pooled quota forecast chart and segmented even-pace limit bars" />
      <br /><sub>Pooled quota forecast, burn rate, depletion ETA &amp; even-pace bars</sub>
    </td>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.3/ak-better-usage-calendar.png" alt="Usage custom date-range picker and cost breakdown" />
      <br /><sub>Custom date-range picker &amp; per-model token/cost breakdown</sub>
    </td>
  </tr>
</table>

### Point & Comment, Drag & Drop References & One-Answer Folding

<table>
  <tr>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.3/ak-better-point-comment.png" alt="Point and Comment region selection box and inline comment popover" />
      <br /><sub>Point &amp; Comment (<code>Alt+Mod+C</code>) over images, PDFs &amp; HTML previews</sub>
    </td>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.3/ak-better-drag-drop.png" alt="Unified Drag and Drop reference chip over composer drop target" />
      <br /><sub>Drag any file, thread, subagent, PR, or issue straight into the composer</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.3/ak-better-one-answer.png" alt="One-Answer collapsed and expanded updates bar above final reply" />
      <br /><sub>One-Answer timeline folding (collapsed &amp; expanded intermediate wakes)</sub>
    </td>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.3/ak-dark-progress-eta.png" alt="Live Progress and ETA bar during an Android ROM Ninja build" />
      <br /><sub>Live Progress &amp; ETA bar for Ninja, Android ROM &amp; <code>oneios-tool</code> builds</sub>
    </td>
  </tr>
</table>

### `/swarm`, AK Code Infinity, Bubble Storage Graph & Recent Issues Focus

<table>
  <tr>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.3/ak-dark-swarm.png" alt="Multi-provider parallel agent swarm running probe-first workers and cross-provider verifier" />
      <br /><sub><code>/swarm</code> probe-first multi-provider execution &amp; cross-provider verifier</sub>
    </td>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.3/ak-dark-infinity.png" alt="AK Code Infinity spatial multi-thread canvas with minimap" />
      <br /><sub>AK Code Infinity spatial canvas (<code>/infinity</code>) with minimap &amp; focused reply</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.3/ak-dark-storage-graph.png" alt="Zoomable Worktree Space bubble storage graph" />
      <br /><sub>Zoomable Worktree Space bubble graph (safe to clean, unsaved, idle)</sub>
    </td>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.3/ak-dark-issues-focus.png" alt="Issues view focused on recent threads with multi-select batch fix button" />
      <br /><sub>Recent-threads Issues focus &amp; multi-select <strong>Fix in new thread</strong></sub>
    </td>
  </tr>
</table>

### PR Auto-Fix CI, Watch Gates, Mermaid Viewer, Hyprland Blur & Quick Chat

<table>
  <tr>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.3/ak-dark-watch-gates.png" alt="PR Auto-Fix CI status and Zero-Token Scheduled Watch Gate" />
      <br /><sub>PR Auto-Fix CI &amp; Zero-Token Scheduled Watch Gates (<code>pr-checks</code> / <code>branch-head</code> / URL)</sub>
    </td>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.3/ak-dark-mermaid.png" alt="Fullscreen zoomable Mermaid diagram viewer" />
      <br /><sub>Fullscreen zoomable Mermaid diagram viewer with source toggle</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.3/ak-dark-appearance-blur.png" alt="Hyprland compositor translucency toggle and Linux window controls" />
      <br /><sub>Hyprland / Linux native window controls &amp; translucent compositor blur</sub>
    </td>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.3/ak-dark-quick-chat.png" alt="Global Quick Chat shortcut, macOS Notch Island and AC Keep Awake settings" />
      <br /><sub>Global Quick Chat (<code>Shift+Cmd+Space</code>), macOS Notch Island &amp; AC Keep Awake</sub>
    </td>
  </tr>
</table>

### Live btop-style System Performance (`/system`)

<table>
  <tr>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/akcode-btop-top.png" alt="Live btop-style System Performance monitor showing 32-core CPU grid, memory, swap, network, and disk I/O" />
      <br /><sub>Per-core CPU grid, live sparkline, memory/swap, network &amp; disk I/O</sub>
    </td>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/akcode-btop-gpu-procs.png" alt="Multi-GPU telemetry and sortable live processes table" />
      <br /><sub>Multi-GPU telemetry (AMD Radeon + NVIDIA) &amp; sortable processes</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/akcode-bottom-right-icon.png" alt="Bottom-right System Performance icon and sidebar icon" />
      <br /><sub>One-click access from the bottom-right bar &amp; sidebar utility icon</sub>
    </td>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/akcode-settings-system.png" alt="Settings System view with configurable refresh interval and disks" />
      <br /><sub>Settings → System with configurable 1s–15s refresh interval</sub>
    </td>
  </tr>
</table>

### Migration Wizard, Provider Fallback, Markdown Previews & Storage

<table>
  <tr>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/akcode-wizard-step1.png" alt="All-in-One Migration Wizard step 1" />
      <br /><sub>Guided migration, GNOME launcher &amp; opt-in data directory relocation</sub>
    </td>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/akcode-wizard-qr.png" alt="One-scan multi-device mobile QR pairing" />
      <br /><sub>One-scan QR pairing for all direct/LAN/Tailscale hosts</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/akcode-provider-fallback.png" alt="Provider fallback priorities and per-device overrides" />
      <br /><sub>Provider fallback order, thresholds &amp; per-device overrides</sub>
    </td>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/akcode-clone-folder.png" alt="Default Git clone folder setting" />
      <br /><sub>Remembered default Git clone folder in Settings → Threads</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/markdown-dialog.png" alt="Markdown preview dialog" />
      <br /><sub>Markdown floating Dialog preview (default)</sub>
    </td>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/markdown-side.png" alt="Markdown side panel preview" />
      <br /><sub>Markdown Side panel preview alongside the thread</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/storage.png" alt="WizTree-style storage analyzer with Trash deletion" />
      <br /><sub>Recursive folder-size scanner &amp; Trash-backed file manager</sub>
    </td>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/worktrees.png" alt="Worktree management and safe cleanup" />
      <br /><sub>Safe Git worktree inspection &amp; cleanup</sub>
    </td>
  </tr>
</table>

## Download & Install

Grab prebuilt binaries from **[GitHub Releases](https://github.com/akshaynexus/akcode/releases/latest)** or install on Arch Linux via AUR:

```bash
# Arch Linux / CachyOS — Desktop app (AppImage + GNOME/Hyprland launcher + akcode CLI)
paru -S akcode-bin

# Arch Linux / CachyOS — Headless server + akcode CLI + systemd user unit
paru -S akcode-cli-bin
```

| Surface                            | Artifact                                             | Notes                                                           |
| ---------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------- |
| **macOS (Apple Silicon / Intel)**  | `AK-Code-*-arm64.dmg` / `AK-Code-*-x64.dmg`          | Ad-hoc signed; reuses `~/.t3` & `t3code-v2` in place            |
| **Linux (x86_64)**                 | `AK-Code-*-x86_64.AppImage`                          | Portable AppImage; reuses `~/.t3` & `t3code-v2` in place        |
| **Windows (x64)**                  | `AK-Code-*-win32-x64.zip`                            | Portable ZIP; reuses `%USERPROFILE%\.t3` in place               |
| **Android (React Native)**         | `AK-Code-Preview-*-android.apk`                      | `com.akcode.preview`, installs side-by-side with T3 Code        |
| **Android (Nitro UI)**             | `AK-Code-Nitro-*-android.apk`                        | `com.akcode.nitro`, ARM64 + x86_64, Clerk OAuth fixed           |
| **Standalone CLI (`akcode`/`t3`)** | `t3-*-{darwin-arm64,darwin-x64,linux-x64,win32-x64}` | Bundled Node runtime, server, web UI, `akcode fallback`/`swarm` |
| **Web Bundle**                     | `AK-Code-*-web.tar.gz`                               | Static web client bundle                                        |

### Switching from T3 Code (and rolling back)

1. Quit T3 Code completely (including its tray or menu bar process).
2. Launch AK Code — it opens your existing `~/.t3/userdata` and `t3code-v2` Electron profile in place with desktop auto-updates disabled.
3. On Android, install `AK-Code-Preview` or `AK-Code-Nitro` alongside T3 Code, open **Settings → System → Migration Wizard** on desktop, and scan the single QR code to re-pair your direct/Tailscale hosts.
4. To switch back at any time, quit AK Code and launch T3 Code normally. See [docs/operations/06_fork.md](./docs/operations/06_fork.md) for full switching, rollback, and isolated-install details.

## Building & Syncing Upstream

```bash
# Install dependencies (see docs/operations/00_development.md for Vite+ and Node pin)
vp i

# Run the dev server + web client
vp run dev

# Build all 11 release targets in parallel on Linux x86_64
scripts/fork/release --build-version 0.1.18-fork.3

# Regenerate Arch AUR PKGBUILDs & .SRCINFO after publishing a release
node scripts/fork/aur.ts --version 0.1.18-fork.3

# Verify AK Code branding after pulling upstream T3 Code changes
node scripts/fork/rebrand-akcode.ts --check
# Or resolve rebrand-only merge conflicts automatically:
node scripts/fork/rebrand-akcode.ts --resolve-conflicts
```

## Documentation

- **[What AK Code Adds (`docs/AKCODE.md`)](./docs/AKCODE.md)** — full guide to AK Code's additions, CLI commands, MCP tools, and screenshots
- **[Switching, Rollback & Parallel Releases (`docs/operations/06_fork.md`)](./docs/operations/06_fork.md)** — in-place migration, isolated Linux setup, Android signing, and upstream merges
- **[All Upstream & User Docs (`docs/README.md`)](./docs/README.md)** — install, remote access, permission modes, source control, providers, and internals

## Upstream Attribution & License

AK Code is built on [T3 Code](https://github.com/pingdotgg/t3code) by T3 Tools, Inc. Source code is licensed under the [MIT License](./LICENSE).

Additional features are adapted under the MIT License with attribution from:

- **[Synara](https://github.com/Emanuele-web04/synara)** by Emanuele Di Pietro (`/swarm`, PR Auto-Fix CI, Zero-Token Watch Gates, AK Code Infinity, Bubble Storage Graph, macOS Notch Island, Quick Chat, Keep Awake, Hyprland window controls & blur, stdio MCP multiplexer, draft pre-warming, adaptive transport probe budgets, terminal subprocess activity, and composer ergonomics).
- **[Better T3](https://github.com/paolo-auletta/better-t3)** by Paolo Auletta (pooled usage forecasts & even-pace bars, custom usage date ranges, Point & Comment region annotations, unified drag-and-drop composer references, one-answer timeline folding, voice cancel confirmation, and collapsed sidebar attention badge).

The MIT license applies **only to the source code** and does not grant rights to T3 Tools, Inc.'s trademarks, logos, or branding. See [TRADEMARK.md](./TRADEMARK.md) for the upstream trademark policy.
