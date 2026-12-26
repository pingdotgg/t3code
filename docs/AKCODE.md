# AK Code

> **Unofficial Fork Notice:** AK Code is an unofficial, backwards-compatible personal fork of [T3 Code](https://github.com/pingdotgg/t3code). It is **not affiliated with or endorsed by T3 Tools, Inc.** User-facing names, wordmarks, icons, and bundle/package IDs belong to AK Code per [TRADEMARK.md](../TRADEMARK.md), while internal data paths (`~/.t3`, `t3code-v2`, `t3` CLI, `t3_*` MCP tools) stay compatible so you can move back and forth cleanly.

This document summarizes everything AK Code adds on top of upstream T3 Code, how each feature works across Web, Desktop, Mobile (`apps/mobile` and `apps/mobile-nitro`), CLI, and MCP, and how the fork stays easy to sync with upstream.

---

## 1. Backwards-Compatible Branding & Easy Upstream Sync

- **Minimal rebrand footprint:** Display names (`AK Code`), geometric `AK` wordmarks, app icons (`prod`, `nightly`, `dev`), and bundle/app IDs (`com.akcode.desktop`, `com.akcode.preview`, `com.akcode.nitro`) are managed by a single idempotent script: [scripts/fork/rebrand-akcode.ts](../scripts/fork/rebrand-akcode.ts).
- **Zero data duplication:** Packaged `-fork.N` desktop builds automatically reuse your existing `~/.t3/userdata` directory and `t3code-v2` Electron profile in place, disable automatic desktop updates, and avoid overwriting your global `t3` launcher.
- **Conflict recovery after merging upstream:**
  ```bash
  # Check that every AK Code branding rule is intact
  node scripts/fork/rebrand-akcode.ts --check

  # During an upstream merge, resolve rebrand-only conflicts automatically
  node scripts/fork/rebrand-akcode.ts --resolve-conflicts
  ```

---

## 2. Live btop-Style System Performance Monitor (`/system`)

<p align="center">
  <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/akcode-btop-top.png" width="49%" alt="AK Code System Performance monitor CPU, Memory, Network, Disk I/O" />
  <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/akcode-btop-gpu-procs.png" width="49%" alt="AK Code System Performance monitor multi-GPU and live processes" />
</p>

- **Dedicated System Performance UI:** Open `/system` from the **bottom-right status bar icon**, the **sidebar utility icon**, or **Settings → System → Open System Monitor**.
- **What it displays live:**
  - Overall CPU usage with live sparkline history, load averages, uptime, and a per-core grid (`C0..Cn`)
  - Memory & Swap usage bars
  - Multi-GPU cards powered by `systeminformation` + native vendor telemetry (AMD Radeon and NVIDIA utilization, VRAM, temperature, power draw, fan speed, core/memory clocks)
  - Network interface Rx/Tx rates and disk read/write throughput
  - Sortable live process table (by CPU or Memory)
- **Configurable refresh interval:** Set your live polling interval (`1s`, `2s`, `3s`, `5s`, `10s`, or `15s`) in **Settings → System** or directly in the System Performance toolbar.
- **Instantaneous load in Thread Details:** Each thread's details panel displays lightweight live host CPU/memory/GPU readings using the same configurable refresh cadence without bogging down the thread view.
- **Multi-surface parity:** Supported on Web, Desktop, React Native (`apps/mobile`), and Nitro UI (`apps/mobile-nitro`).

---

## 3. Storage Analyzer & Recoverable File Manager

<p align="center">
  <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/storage.png" width="85%" alt="AK Code WizTree-style storage analyzer and file manager" />
</p>

- **WizTree/TreeSize-style folder scanning:** Inspect mounted drives and recursively calculate folder sizes using native OS utilities (`fast-folder-size` on POSIX, Node FS on Windows), automatically excluding nested mount points and private T3 internals from misleading parent totals.
- **In-app file actions:** Browse directories, rename or move items, and perform **Trash-backed recoverable deletion** (with confirmation dialog and clear error reporting if Trash is unavailable on a headless mount).

---

## 4. All-in-One Migration Wizard, Data Dir Mover & One-Scan Mobile QR

<p align="center">
  <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/akcode-wizard-step1.png" width="49%" alt="AK Code Migration Wizard step 1" />
  <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/akcode-wizard-qr.png" width="49%" alt="AK Code Migration Wizard one-scan multi-device QR" />
</p>

- **Migrate to AK Code / Migrate back:** Accessible in **Settings → System** and via the guided **All-in-One Migration Wizard** on desktop. Inspects active T3/AK Code installs, running services, and shared profile compatibility before switching.
- **Move `~/.t3` data directory:** Relocate your T3/AK Code storage directory from `~/.t3` to another drive or custom path (creating it if needed) and persist the pointer without duplicating state.
- **One-scan multi-device mobile QR pairing:** Instead of re-pairing every Mac/Linux/Windows machine on your phone one by one, the Migration Wizard mints a single QR bundle for all configured direct, LAN, and Tailscale hosts outside T3 Connect. Scan it once inside `AK Code Preview` or `AK Code Nitro` on Android to add/re-pair every host automatically.

---

## 5. Provider Fallback Priorities, Reset Credits & Subagent Takeover

<p align="center">
  <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/akcode-provider-fallback.png" width="85%" alt="AK Code Provider fallback settings" />
</p>

- **Ordered fallback policies:** Configure an ordered priority list of up to 32 `(provider instance, model, options)` targets in **Settings → Providers → Provider fallback**, with:
  - **Enable provider fallback** (`enabled`)
  - **Use reset credit before switching** (`autoRedeem`)
  - **Include main threads** (`includeMainThreads`)
  - **Switch below %** (`switchBelowPercent`) and **Minimum destination %** (`minimumTargetPercent`)
  - **Service default** vs **This device** overrides (disable, customize, or revert per device without exposing raw device keys in UI copy)
- **Manual subagent takeover:** On any interrupted or usage-limited app-owned subagent (in the subagent panel, detail banner, or mobile thread screen), click **Continue on next provider** to seamlessly resume the subagent on the next eligible provider in your fallback list while preserving conversation context.
- **CLI commands (`t3 fallback` & `t3 thread resume`):**
  ```bash
  t3 fallback show [--device <key>] [--json]
  t3 fallback setup [--target <provider>/<model>[,option=value]...] [--switch-below 10] [--min-target 20]
  t3 fallback set [--enabled|--no-enabled] [--auto-redeem|--no-auto-redeem] [--target ...]
  t3 fallback disable [--device <key>]
  t3 fallback reset [--device <key> | --all-devices]
  t3 fallback devices
  t3 fallback quota [--refresh] [--json]
  t3 fallback redeem-credit --provider <id> --yes
  t3 thread list --include-subagents
  t3 thread resume <threadId> --next-provider
  ```
- **MCP tools for agents:** `t3_provider_fallback_read`, `t3_provider_fallback_update`, `t3_provider_usage_limits`, `t3_provider_reset_credit_redeem`, and `task_resume_fallback`.

---

## 6. Markdown Preview Modes

<p align="center">
  <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/markdown-dialog.png" width="49%" alt="Markdown preview floating dialog" />
  <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/markdown-side.png" width="49%" alt="Markdown preview side panel" />
</p>

- Clicking a Markdown file link opens it directly without the file explorer consuming horizontal space.
- Choose between **Dialog** (floating modal, default) and **Side panel** (read alongside the conversation) under **Settings → Appearance → Open Markdown files in**.
- Both modes support rendered Markdown, raw source view, line-number jump links, and reopening the file explorer on demand.

---

## 7. Worktree Management & Default Git Clone Folder

<p align="center">
  <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/worktrees.png" width="49%" alt="Git worktree management" />
  <img src="https://github.com/akshaynexus/akcode/releases/download/personal-0.1.18-fork.2/akcode-clone-folder.png" width="49%" alt="Default Git clone folder setting" />
</p>

- **Safe Git worktree cleanup:** Inspect worktrees and remove merged checkouts while refusing to silently delete dirty, locked, unmerged, or gitignored-untracked checkouts.
- **Default Git clone folder:** Set your preferred base clone directory once in **Settings → Threads** so cloning any Git repository or URL defaults there automatically unless you pick a different destination.

---

## 8. Antigravity Auto Mode Fix

- Fixed a bug in the Antigravity adapter where Auto mode still interrupted turns with permission prompts for command tool executions. Auto mode now honors automatic command approvals consistently.

---

## 9. Companion Progress & ETA Crate (`akcode-progress`)

- For external CLI tools, Android ROM builds, `oneios-tool`, and long-running pipelines, AK Code has a standalone zero-bloat Rust crate: **[akshaynexus/akcode-progress](https://github.com/akshaynexus/akcode-progress)**.
- It emits standard OSC `9;4` terminal progress sequences plus optional structured HTTP progress & ETA updates when running inside an AK Code session, with built-in `indicatif` / TTY integration and EWMA ETA smoothing.

---

## 10. Parallel 11-Target Release Pipeline

Build every desktop, mobile, CLI, and web artifact in parallel from a single Linux x86_64 host:

```bash
scripts/fork/release --build-version 0.1.18-fork.3
```

Targets produced under `release/personal-<version>/`:

- `mac-arm64`, `mac-x64` — ad-hoc signed `.dmg` + `.app` bundles (with optional `xtool` Apple SDK helper builds)
- `linux-x64` — portable `.AppImage`
- `win-x64` — portable Windows `.zip`
- `android` — signed `AK Code Preview` APK (`com.akcode.preview`) with all 14 native Tree-sitter Markdown syntax highlighting grammars
- `nitro-android` — signed `AK Code Nitro` APK (`com.akcode.nitro`, `arm64-v8a` + `x86_64`)
- `cli-mac-arm64`, `cli-mac-x64`, `cli-linux-x64`, `cli-win-x64` — self-contained `t3` CLI bundles
- `web` — static web client tarball
- `SHA256SUMS`, `BUILD.json`, and `SWITCHING.md`

See **[docs/operations/06_fork.md](./operations/06_fork.md)** for full build prerequisites, signing setup, switching/rollback instructions, and upstream merge steps.
