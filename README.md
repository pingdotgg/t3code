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

> **Unofficial Fork Notice:** AK Code is an independent, unofficial personal fork of [T3 Code](https://github.com/pingdotgg/t3code), built under the MIT source license. It is **not affiliated with, endorsed by, or maintained by T3 Tools, Inc.** All user-facing branding, icons, and package identifiers have been replaced with AK Code branding per [TRADEMARK.md](./TRADEMARK.md), while internal data paths (`~/.t3`, `t3code-v2`, `t3` CLI, `t3_*` MCP tools) remain compatible so you can switch back and forth with zero data duplication.

<p align="center">
  <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/akcode-home.png" width="100%" alt="AK Code workspace home screen" />
</p>

AK Code runs the coding agents already installed on your machine (Claude Code, Codex, Antigravity, OpenCode, Grok Build, Kiro, Pi, Muse Code, fx, GitHub Copilot, and any [ACP](./docs/user/providers-acp.md) agent) behind one fast desktop, web, and mobile interface — and extends upstream T3 Code with host observability, storage management, automatic provider fallback, a one-scan migration wizard, better Markdown reading, and a single-command parallel release pipeline.

## What AK Code adds over upstream T3 Code

| Area                                                     | What AK Code adds                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Live btop-style System Performance (`/system`)**       | Dedicated full-screen performance monitor opened from the bottom-right status icon, sidebar icon, or **Settings → System**. Shows per-core CPU grids, live sparklines, memory/swap, multi-GPU telemetry (AMD Radeon + NVIDIA utilization, VRAM, temp, power, fan, clocks), disk & network I/O, and sortable live processes. Configurable `1s–15s` refresh interval plus instantaneous host load in Thread Details on web, desktop, and mobile. |
| **Storage Analyzer & Trash File Manager**                | WizTree/TreeSize-style recursive folder size scanner across mounted disks with rename, move, and Trash-backed recoverable deletion.                                                                                                                                                                                                                                                                                                            |
| **Provider Fallback, Reset Credits & Subagent Takeover** | Ordered provider/model priority lists (service-wide or per-device overrides), usage-limit inspection, explicit or automatic reset-credit redemption, and one-click **Continue on next provider** takeover for interrupted or usage-limited subagents across Web, Desktop, Mobile, CLI (`t3 fallback`, `t3 thread resume`), and MCP tools.                                                                                                      |
| **All-in-One Migration Wizard & One-Scan Mobile QR**     | Guided desktop migration between T3 Code and AK Code, in-place `~/.t3` data directory mover (relocate to another drive without duplicating data), and a single QR code scanned once from `AK Code Preview` or `AK Code Nitro` on Android to re-pair all direct/LAN/Tailscale hosts outside T3 Connect.                                                                                                                                         |
| **Markdown Preview Modes**                               | Open Markdown files directly in a floating **Dialog** (default) or **Side panel** without the file explorer taking up screen space (**Settings → Appearance**).                                                                                                                                                                                                                                                                                |
| **Worktree Management & Default Git Clone Folder**       | Safe worktree inspection & cleanup (protecting unmerged/dirty/locked checkouts) plus a remembered default Git clone folder in **Settings → Threads**.                                                                                                                                                                                                                                                                                          |
| **Antigravity Auto Mode Fix**                            | Auto-approves Antigravity command executions in Auto mode instead of repeatedly prompting for confirmation.                                                                                                                                                                                                                                                                                                                                    |
| **Minimal, Backwards-Compatible Rebrand**                | Custom AK wordmark, icons, and `com.akcode.*` bundle/app IDs managed by an idempotent script (`scripts/fork/rebrand-akcode.ts --resolve-conflicts`) so upstream merges stay painless and `~/.t3` / `t3code-v2` work in place.                                                                                                                                                                                                                  |
| **Parallel 11-Target Cross-Compile Pipeline**            | `scripts/fork/release` builds macOS (`arm64` + `x64` DMG), Linux (`AppImage`), Windows (`x64` ZIP), Android (`Preview` with 14 native Markdown grammars + `Nitro`), 4 standalone CLIs, and Web in parallel on a single Linux host.                                                                                                                                                                                                             |
| **Companion Progress & ETA Crate**                       | Standalone Rust crate [`akcode-progress`](https://github.com/akshaynexus/akcode-progress) for CLI tools (such as `oneios-tool` and long builds) to emit structured progress & ETA over OSC `9;4` and HTTP.                                                                                                                                                                                                                                     |

See **[docs/AKCODE.md](./docs/AKCODE.md)** for the full breakdown, CLI commands, MCP tools, and architecture notes.

## Screenshots

> All screenshots were captured from an isolated dev profile with sample data.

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

### All-in-One Migration Wizard & One-Scan Mobile QR

<table>
  <tr>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/akcode-wizard-step1.png" alt="All-in-One Migration Wizard step 1" />
      <br /><sub>Guided migration &amp; data directory relocation</sub>
    </td>
    <td width="50%">
      <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/akcode-wizard-qr.png" alt="One-scan multi-device mobile QR pairing" />
      <br /><sub>One-scan QR pairing for all direct/LAN/Tailscale hosts</sub>
    </td>
  </tr>
</table>

### Provider Fallback, Default Clone Folder & Markdown Previews

<table>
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
</table>

### Storage Analyzer & Worktree Manager

<table>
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

Grab prebuilt binaries from **[GitHub Releases](https://github.com/akshaynexus/akcode/releases/latest)**:

| Surface                           | Artifact                                             | Notes                                                    |
| --------------------------------- | ---------------------------------------------------- | -------------------------------------------------------- |
| **macOS (Apple Silicon / Intel)** | `AK-Code-*-arm64.dmg` / `AK-Code-*-x64.dmg`          | Ad-hoc signed; reuses `~/.t3` & `t3code-v2` in place     |
| **Linux (x86_64)**                | `AK-Code-*-x86_64.AppImage`                          | Portable AppImage; reuses `~/.t3` & `t3code-v2` in place |
| **Windows (x64)**                 | `AK-Code-*-win32-x64.zip`                            | Portable ZIP; reuses `%USERPROFILE%\.t3` in place        |
| **Android (React Native)**        | `AK-Code-Preview-*-android.apk`                      | `com.akcode.preview`, installs side-by-side with T3 Code |
| **Android (Nitro UI)**            | `AK-Code-Nitro-*-android.apk`                        | `com.akcode.nitro`, ARM64 + x86_64                       |
| **Standalone CLI (`t3`)**         | `t3-*-{darwin-arm64,darwin-x64,linux-x64,win32-x64}` | Bundled Node runtime, server, web UI, and `t3 fallback`  |
| **Web Bundle**                    | `AK-Code-*-web.tar.gz`                               | Static web client bundle                                 |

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

The MIT license applies **only to the source code** and does not grant rights to T3 Tools, Inc.'s trademarks, logos, or branding. See [TRADEMARK.md](./TRADEMARK.md) for the upstream trademark policy.
