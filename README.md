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
  <a href="https://akshaynexus.github.io/akcode/"><strong>Website &amp; Gallery</strong></a> ·
  <a href="https://github.com/akshaynexus/akcode/releases/latest"><strong>Download Latest Release</strong></a> ·
  <a href="./docs/AKCODE.md">What AK Code Adds</a> ·
  <a href="./docs/operations/06_fork.md">Switching &amp; Builds</a> ·
  <a href="./docs/README.md">All Docs</a> ·
  <a href="https://github.com/akshaynexus/akcode-progress">akcode-progress (Rust)</a>
</p>

> **Unofficial Fork Notice:** AK Code is an independent, unofficial personal fork of [T3 Code](https://github.com/pingdotgg/t3code), built under the MIT source license. It is **not affiliated with, endorsed by, or maintained by T3 Tools, Inc.** All user-facing branding, icons, and package identifiers have been replaced with AK Code branding per [TRADEMARK.md](./TRADEMARK.md), while internal data paths (`~/.t3`, `t3code-v2`, `akcode` + `t3` CLI alias, `t3_*` MCP tools) remain compatible so you can switch back and forth with zero data duplication.

<p align="center">
  <img src="./docs/screenshots/akcode-home.png" width="100%" alt="AK Code workspace home screen" />
</p>

AK Code runs the coding agents already installed on your machine (Claude Code, Codex, Antigravity, OpenCode, Grok Build, Kiro, Pi, Muse Code, fx, GitHub Copilot, and any [ACP](./docs/user/providers-acp.md) agent) behind one fast desktop, web, and mobile interface — extending upstream T3 Code with multi-provider `/swarm` orchestration, live Progress & ETA bars, spatial Infinity canvas, pooled quota forecasts, Point & Comment annotations, unified drag-and-drop references, one-answer timeline folding, host observability, a self-hosted Arch Linux Pacman repository, and a single-command parallel release pipeline.

## What AK Code adds over upstream T3 Code

| Area                                                               | What AK Code adds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Usage Forecasts, Even-Pace Bars & Custom Date Ranges**           | Segmented usage limit bars with remaining %, reset timers, and even-pace markers, plus multi-account pooled quota forecasts (`burn/h`, projected depletion, next reset recovery) and a custom date-range picker across Web, Desktop, React Native, and Nitro (adapted from [Better T3](https://github.com/paolo-auletta/better-t3)).                                                                                                                                                                                |
| **Point & Comment (`Alt+Mod+C`)**                                  | Draw a selection box directly on images, PDFs, videos, or HTML previews to capture an annotated crop + exact coordinates and attach or send a comment straight into the thread — with touch region selection on both mobile apps (adapted from [Better T3](https://github.com/paolo-auletta/better-t3)).                                                                                                                                                                                                            |
| **Unified Drag & Drop References**                                 | Drag any visible file link, chat/thread, subagent, pull request, issue, or panel tab straight into the composer (main or pop-out windows) as a structured chip the agent can follow, plus touch-ergonomic **Reference in message** actions on mobile (adapted from [Better T3](https://github.com/paolo-auletta/better-t3)).                                                                                                                                                                                        |
| **One-Answer Timeline Folding, Voice Guard & Attention Badge**     | Folds multi-wake intermediate agent replies into one crisp expandable summary line above the final answer, asks before discarding ≥10s voice recordings, and shows a collapsed-sidebar attention counter across Web/Desktop and mobile (adapted from [Better T3](https://github.com/paolo-auletta/better-t3)).                                                                                                                                                                                                      |
| **`/swarm` Multi-Provider Parallel Agent Swarms**                  | Proposes up to 100 tasks across providers, runs **probe tasks first** (pausing before spending quota if a probe fails), isolates Git worktrees per worker, enforces per-account usage ceilings, and runs cross-provider diff verification across CLI, Web/Desktop, and mobile (adapted from [Synara](https://github.com/Emanuele-web04/synara)).                                                                                                                                                                    |
| **AK Code Infinity & Bubble Storage Graph**                        | Multi-thread spatial canvas (`/infinity`) with draggable/zoomable panes, minimap, and focused replies, plus a zoomable **Worktree Space** bubble graph showing safe-to-clean, unsaved, and idle worktrees across all clients (adapted from [Synara](https://github.com/Emanuele-web04/synara)).                                                                                                                                                                                                                     |
| **Recent-Threads Issues Focus & Multi-Select Batch Fix**           | Focuses Issues & PRs on your last 20 (or 10) recent threads by default instead of every project, and lets you multi-select issues and click **Fix N issues in new thread** linked to issues & PRs across Web, Desktop, and mobile.                                                                                                                                                                                                                                                                                  |
| **Issue Auto-Fix Automations**                                     | Programmatic issue matching (title prefixes, safe RE2 title/body regex, labels, authors, debounce), automatic deduplication against open issues & open threads, device/environment targeting, automatic Provider Fallback tier selection, isolated branch/PR/CI-autofix/auto-merge workflow, automatic post-merge worktree cleanup, plus `akcode autofix` CLI and 6 MCP tools across Web, Desktop, `apps/mobile`, and `apps/mobile-nitro`.                                                                          |
| **Unified Storage Footprint, `npkill`/`flutterkill` & Dev Caches** | All-drive AK Code / T3 storage footprint (`~/.t3` app data + projects + worktrees + one-click bulk safe cleanup), project-marker-guarded `npkill` / `flutterkill` / `Android ROM · AOSP` / Rust / Python artifact cleaner, and Host Dev Caches cleaner (Xcode `DerivedData`/`Previews`/`Archives`/`DeviceSupport`, `xcrun simctl` runtimes & unavailable simulators, Docker prune, Gradle, `ccache`, Pub, npm/Yarn/Bun, Cargo/Go/pip/uv, and old Claude CLI versions) across UI, `akcode clean` CLI, and MCP tools. |
| **PR Auto-Fix CI & Zero-Token Watch Gates**                        | Opt-in per-PR CI auto-fix (3-attempt guard, clean-checkout check) plus zero-token scheduled watch gates (`pr-checks`, `branch-head`, `https://` URL) that only wake an LLM when deterministic state actually changes (adapted from [Synara](https://github.com/Emanuele-web04/synara)).                                                                                                                                                                                                                             |
| **Live Progress & ETA Reporter (`akcode-progress`)**               | Monitor concurrent builds and parallel lanes across threads, with live ETAs, rates, CPU, RAM, disk I/O, and process counts. Web, Desktop, and mobile support automatic terminal detection and reports from [`akcode-progress`](https://github.com/akshaynexus/akcode-progress). Automatic detection covers OSC `9;4`, Ninja/ROM builds, `git`, `curl`, `wget`, and `rsync`.                                                                                                                                         |
| **macOS Notch Island, Global Quick Chat & AC Keep Awake**          | Native Swift macOS Notch Island (`native/notch-island/`), global Quick Chat shortcut (`Shift+Cmd+Space`) + Spotlight Mini Chat, and AC-power Keep Awake while agents or remote sessions are active (adapted from [Synara](https://github.com/Emanuele-web04/synara)).                                                                                                                                                                                                                                               |
| **Hyprland / Arch Window Controls & Compositor Blur**              | Native `hyprctl` minimize/maximize, GNOME/KDE window button layouts, and persistent translucent compositor blur / macOS vibrancy toggle in **Settings → Appearance** (adapted from [Synara](https://github.com/Emanuele-web04/synara)).                                                                                                                                                                                                                                                                             |
| **Runtime Power-User Stack**                                       | Single-process stdio MCP multiplexer (partitioned by protocol handshake), opt-in Codex draft pre-warming, adaptive transport probe timeout memory, and managed terminal OSC + `/proc` subprocess activity indicators (adapted from [Synara](https://github.com/Emanuele-web04/synara)).                                                                                                                                                                                                                             |
| **Vibe-Coder Ergonomics & Fullscreen Mermaid Viewer**              | Scroll-wheel effort bars, `Shift+Tab` effort cycling, `Alt+]` favorites-first model cycling, `Ctrl+Alt+P` one-chord commit & push, dictation Enter-to-finish & auto-send, `Mod+Alt+A` attention cycling, and fullscreen zoomable Mermaid diagrams across Web and mobile (adapted from [Synara](https://github.com/Emanuele-web04/synara)).                                                                                                                                                                          |
| **Live btop-style System Performance (`/system`)**                 | Dedicated full-screen monitor with per-core CPU grids, sparklines, memory/swap, multi-GPU telemetry (AMD Radeon + NVIDIA), disk & network I/O, sortable processes, configurable `1s–15s` refresh, and lightweight live load in Thread Details across Web, Desktop, and mobile.                                                                                                                                                                                                                                      |
| **Storage Analyzer & Trash File Manager**                          | WizTree/TreeSize-style recursive folder size scanner across mounted disks with rename, move, and Trash-backed recoverable deletion.                                                                                                                                                                                                                                                                                                                                                                                 |
| **Provider Fallback, Reset Credits & Subagent Takeover**           | Ordered provider/model priority lists (service-wide or per-device overrides), quota inspection, reset-credit redemption, and one-click **Continue on next provider** takeover across Web, Desktop, Mobile, CLI (`akcode fallback`, `akcode thread resume`), and MCP tools.                                                                                                                                                                                                                                          |
| **All-in-One Migration Wizard, GNOME Launcher & Arch Pacman Repo** | Guided T3 ↔ AK Code switch, opt-in `~/.t3` data directory mover, Linux AppImage + GNOME desktop launcher install, headless `akcode` CLI installer, one-scan multi-device Android QR pairing, and a self-hosted Arch Linux Pacman repository (`akcode-bin` & `akcode-cli-bin`) hosted on GitHub Releases.                                                                                                                                                                                                            |
| **Markdown Preview Modes & Antigravity Auto Mode Fix**             | Floating **Dialog** (default) or **Side panel** Markdown reader without the file explorer, remembered default Git clone folder, safe worktree cleanup, and fixed Antigravity Auto mode command approvals.                                                                                                                                                                                                                                                                                                           |

See **[docs/AKCODE.md](./docs/AKCODE.md)** for the full breakdown, CLI commands, MCP tools, and architecture notes.

## Screenshots

> All screenshots were captured in dark mode from isolated dev profiles with realistic mock data.

### Usage Forecasts, Even-Pace Bars & Custom Date Ranges

On **Usage → Tokens** or **Cost**, web and desktop default to **Lines** for comparing providers. Choose **Amount** to see stacked totals or **Share** to compare percentages. Mobile starts with **Amount** and also offers **Share**. Empty periods stay blank in Share.

<p align="center">
  <img src="./docs/screenshots/ak-usage-lines.png" width="95%" alt="Daily token usage by provider in Lines view" />
  <img src="./docs/screenshots/ak-usage-share.png" width="95%" alt="Provider percentages with daily totals underneath" />
</p>

<table>
  <tr>
    <td width="50%">
      <img src="./docs/screenshots/ak-better-usage.png" alt="Pooled quota forecast chart and segmented even-pace limit bars" />
      <br /><sub>Pooled quota forecast, burn rate, depletion ETA &amp; even-pace bars</sub>
    </td>
    <td width="50%">
      <img src="./docs/screenshots/ak-better-usage-calendar.png" alt="Usage custom date-range picker and cost breakdown" />
      <br /><sub>Custom date-range picker &amp; per-model token/cost breakdown</sub>
    </td>
  </tr>
</table>

### shadcn/ui AI Elements (`base-maia`) Chat UI

<table>
  <tr>
    <td width="50%">
      <img src="./docs/screenshots/ak-dark-chat-ai-elements.png" alt="AK Code chat redesigned with shadcn base-maia curved bubbles, connected tool trace, live terminal output, and curved pill Confirmation actions" />
      <br /><sub>Curved <code>base-maia</code> message bubbles, connected Chain of Thought, live Terminal &amp; Confirmation pills</sub>
    </td>
    <td width="50%">
      <img src="./docs/screenshots/ak-dark-chat-ai-elements-tasks.png" alt="AK Code chat showing Plan, Queue, expandable Tasks, unboxed Stack Trace with clickable frames, and collapsed Sources" />
      <br /><sub>Plan, Task &amp; Queue progress, unboxed Stack Trace with clickable workspace frames &amp; collapsible Sources</sub>
    </td>
  </tr>
</table>

### Point & Comment, Drag & Drop References & One-Answer Folding

<table>
  <tr>
    <td width="50%">
      <img src="./docs/screenshots/ak-better-point-comment.png" alt="Point and Comment region selection box and inline comment popover" />
      <br /><sub>Point &amp; Comment (<code>Alt+Mod+C</code>) over images, PDFs &amp; HTML previews</sub>
    </td>
    <td width="50%">
      <img src="./docs/screenshots/ak-better-drag-drop.png" alt="Unified Drag and Drop reference chip over composer drop target" />
      <br /><sub>Drag any file, thread, subagent, PR, or issue straight into the composer</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="./docs/screenshots/ak-better-one-answer.png" alt="One-Answer collapsed and expanded updates bar above final reply" />
      <br /><sub>One-Answer timeline folding (collapsed &amp; expanded intermediate wakes)</sub>
    </td>
    <td width="50%">
      <img src="./docs/screenshots/ak-dark-progress-eta.png" alt="Two concurrent builds with separate progress, time estimates and resource use for each lane" />
      <br /><sub>Concurrent builds with lanes grouped by build</sub>
    </td>
  </tr>
</table>

### Sony home theater

Open the Mac notch and choose **Find speakers**. Select a speaker on the same trusted network. AK Code remembers it. If the speaker is missing, choose **IPv4** to enter its private address directly. You can change the address or choose **Disable** there to forget it.

Switch between **Mac** and **Sony** above the thread list. Playback, mute, volume, subwoofer and rear speaker controls appear when the current speaker and input support them.

On desktop and in desktop browsers, you can also open **Settings → System → Performance** to set up the speaker. The selected AK Code host talks to the speaker over unencrypted HTTP. Only connect on trusted networks.

![Sony playback and volume controls for a discovered speaker](./docs/screenshots/ak-dark-sony-playback.png)

### Tokenmaxxing

To share your own usage with [Tokenmaxxing](https://github.com/851-labs/tokenmaxxing), sign in with `tokenmaxxing login` on **one** AK Code host. An existing CLI login works. The other machines only need to be connected to AK Code and allow usage access.

1. In **Usage → Tokens** or **Cost**, select the machines, providers and whole days to include.
2. Expand **Tokenmaxxing**, choose the signed-in machine and select **Link CLI account**. This requires permission to maintain that host.
3. Check the account, date range, totals and model names. **Sync now** publishes the combined daily token counts and costs by agent and model to Tokenmaxxing. AK Code skips unsupported providers and counts shared log folders once.

Use the same reporting machine and include all your sources each time. Turn off overlapping CLI syncs. A second device can double-count usage, and a local sync can replace combined totals. The CLI credential stays on the reporting host. AK Code sends no prompts, chat logs, file paths or source machine names to Tokenmaxxing. **Unlink** removes the connection in AK Code and leaves the CLI session and any published data in place.

![Preview of combined usage from three machines before syncing to Tokenmaxxing](./docs/screenshots/ak-dark-tokenmaxxing.png)

### Storage analysis

Open **Settings → System → Storage** and choose **Analyze storage** for one drive or **Scan all disks** for all local drives. The host scans accessible files and folders recursively and keeps a private SQLite index for each disk. You can leave the page and return from another authorized client.

Choose a disk to browse its saved folders, search by file or folder name, or open **Largest files**. Results show sizes from the last scan. The host checks that an item still exists and is safe to change before offering rename, move or Trash. **Rescan** refreshes the index. Canceling keeps the previous scan. **Clear results** removes the selected disk’s saved analysis and index without changing your files.

Network drives, symlinks, private AK Code data and protected locations are excluded. A partial scan can omit unreadable items. On macOS, Full Disk Access lets the host see more folders.

![Storage analysis](./docs/screenshots/ak-dark-storage.png)

### Live checklist

Open **Tasks** to see what remains. The count includes completed tasks. Select **Completed** to review or hide them. Agents can call `t3_update_tasks` with a complete checklist and an optional integer `percent` for each step, such as `{"steps":[{"text":"Build","status":"completed"},{"text":"Upload","status":"running","percent":45}]}`.

When an agent reports progress, the percentage appears automatically beside the task. Select a linked subagent below a task to open its thread.

![Remaining tasks with reported percentages and a completed count](./docs/screenshots/ak-dark-remaining-tasks.png)

On desktop, **Thread details** opens with the task list collapsed. The ring shows overall progress, including partial progress on unfinished steps. Select **Tasks** to see the checklist.

<p>
  <img src="./docs/screenshots/ak-dark-task-details.png" width="360" alt="Thread details with a single overall task progress ring" />
  <img src="./docs/screenshots/ak-dark-task-details-open.png" width="360" alt="Expanded tasks showing the active upload and a collapsed Completed section" />
</p>

On mobile, tap the warning triangle on Home to see which machine is low on disk space or other resources. Close the details to leave the icon visible, or dismiss the notice for a while.

### Parallel subagents

By default, AK Code asks agents to split independent work across available subagents. This can use more of your plan. Ask the agent to work alone for one request, or turn off **Settings → Threads → Parallel subagents** for the server.

![Parallel subagents in Threads settings](./docs/screenshots/ak-dark-parallel-subagents.png)

### Upload and download progress

Expand a transfer to see individual files. Use **Transfer display** to choose whether to show bytes, speed, time remaining and system resources. [Learn how to follow transfers](./docs/user/transfer-progress.md).

![Transfer display options for a download batch](./docs/screenshots/ak-dark-transfer-display.png)

### Remote file transfers

Open a file on a connected host to see bytes received and transfer speed. When the host provides a total, the preview also shows a percentage. Cancel an in-progress transfer or retry a failed one.

![Remote file transfers](./docs/screenshots/ak-dark-download.png)

### Build history

Expand a build to see its active lanes under a single progress bar. Open **Completed** to review finished lanes. CPU is shown as a share of the host’s total capacity, so two busy logical cores on an eight-core machine read 25%. Open **Thread details → Build history** to review finished runs.

![Two active build lanes and a collapsed Completed section](./docs/screenshots/ak-dark-active-lanes.png)

When several builds are running, expand the summary and select a build’s lane count to show or hide its lanes.

<img src="./docs/screenshots/ak-dark-compact-progress.png" alt="Compact progress showing two active Android builds" />
<img src="./docs/screenshots/ak-dark-build-history.png" alt="A completed build with its lane results in thread details" />

### `/swarm`, AK Code Infinity, Bubble Storage Graph & Recent Issues Focus

<table>
  <tr>
    <td width="50%">
      <img src="./docs/screenshots/ak-dark-swarm.png" alt="Multi-provider parallel agent swarm running probe-first workers and cross-provider verifier" />
      <br /><sub><code>/swarm</code> probe-first multi-provider execution &amp; cross-provider verifier</sub>
    </td>
    <td width="50%">
      <img src="./docs/screenshots/ak-dark-infinity.png" alt="AK Code Infinity spatial multi-thread canvas with minimap" />
      <br /><sub>AK Code Infinity spatial canvas (<code>/infinity</code>) with minimap &amp; focused reply</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="./docs/screenshots/ak-dark-storage-graph.png" alt="Zoomable Worktree Space bubble storage graph" />
      <br /><sub>Zoomable Worktree Space bubble graph (safe to clean, unsaved, idle)</sub>
    </td>
    <td width="50%">
      <img src="./docs/screenshots/ak-dark-issues-focus.png" alt="Issues view focused on recent threads with multi-select batch fix button" />
      <br /><sub>Recent-threads Issues focus &amp; multi-select <strong>Fix in new thread</strong></sub>
    </td>
  </tr>
</table>

### PR Auto-Fix CI, Watch Gates, Mermaid Viewer, Hyprland Blur & Quick Chat

<table>
  <tr>
    <td width="50%">
      <img src="./docs/screenshots/ak-dark-watch-gates.png" alt="PR Auto-Fix CI status and Zero-Token Scheduled Watch Gate" />
      <br /><sub>PR Auto-Fix CI &amp; Zero-Token Scheduled Watch Gates (<code>pr-checks</code> / <code>branch-head</code> / URL)</sub>
    </td>
    <td width="50%">
      <img src="./docs/screenshots/ak-dark-mermaid.png" alt="Fullscreen zoomable Mermaid diagram viewer" />
      <br /><sub>Fullscreen zoomable Mermaid diagram viewer with source toggle</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="./docs/screenshots/ak-dark-appearance-blur.png" alt="Hyprland compositor translucency toggle and Linux window controls" />
      <br /><sub>Hyprland / Linux native window controls &amp; translucent compositor blur</sub>
    </td>
    <td width="50%">
      <img src="./docs/screenshots/ak-dark-quick-chat.png" alt="Global Quick Chat shortcut, macOS Notch Island and AC Keep Awake settings" />
      <br /><sub>Global Quick Chat (<code>Shift+Cmd+Space</code>), macOS Notch Island &amp; AC Keep Awake</sub>
    </td>
  </tr>
</table>

### Environment Doctor

Open **Settings → System → Doctor** or run `akcode doctor` to check agent sign-in, Git, networking, mobile tools and the runtime on the selected host.

<p align="center">
  <img src="./docs/screenshots/ak-dark-environment-doctor.png" width="65%" alt="Environment Doctor with an expanded Claude Code sign-in warning" />
</p>

### Live Task Manager-style System Monitor (`/system`)

<table>
  <tr>
    <td width="50%">
      <img src="./docs/screenshots/ak-dark-system-monitor-task-manager.png" alt="Windows 11 Task Manager-style System Monitor Performance view showing CPU graph, logical processor grid, memory, disk, network and GPU selector" />
      <br /><sub>Task Manager-style Performance view: CPU, Memory, Disk, Network &amp; multi-GPU sparklines</sub>
    </td>
    <td width="50%">
      <img src="./docs/screenshots/ak-dark-system-monitor-processes.png" alt="Task Manager-style Processes table with live search and sortable CPU and memory columns" />
      <br /><sub>Filterable Processes table, plus Storage, Listening Ports &amp; Environment Doctor views</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="./docs/screenshots/akcode-bottom-right-icon.png" alt="Bottom-right System Performance icon and sidebar icon" />
      <br /><sub>One-click access from the bottom-right bar &amp; sidebar utility icon</sub>
    </td>
    <td width="50%">
      <img src="./docs/screenshots/akcode-settings-system.png" alt="Settings System view with configurable refresh interval and disks" />
      <br /><sub>Settings → System with configurable 1s–15s refresh interval</sub>
    </td>
  </tr>
</table>

### Servers and ports

Open **Servers and ports** from the thread menu or **System monitor**. On desktop, **All listening ports** takes you from the current thread to the selected host. Search by process, PID, folder or port. Select a port to preview it, or copy its localhost URL for use on the host.

**Stop** ends the process. Check the listed ports before confirming. A search for one port still shows its siblings. Agents can inspect listeners with the read-only `t3_ports_list` tool.

![Thread details with an active port forward](./docs/screenshots/ak-thread-servers.png)

![Development servers grouped by process](./docs/screenshots/ak-servers-and-ports.png)

![Confirmation showing the ports owned by a process](./docs/screenshots/ak-stop-process.png)

### Issue Auto-Fix Automations & Unified Storage Cleanup

In **Settings → System → Storage**, choose a disk and select **Analyze storage**. **Quick Clean** groups safe worktrees, build artifacts and regenerable developer caches for review. **Disk Explorer** uses [Byron/dua-cli](https://github.com/Byron/dua-cli) (`dua-core`, MIT) for parallel scans. Select any folder in the path to jump back to it. **Footprint** shows app data, projects and worktrees across drives.

<p align="center">
  <img src="./docs/screenshots/ak-dark-storage-quick-clean.png" width="85%" alt="Quick Clean with a reclaimable space estimate and cleanup actions" />
  <img src="./docs/screenshots/ak-dark-storage-index.png" width="85%" alt="Disk Explorer with scan, search and largest file controls" />
</p>

<table>
  <tr>
    <td width="50%">
      <img src="./docs/screenshots/ak-dark-issue-autofix.png" alt="Issue Auto-Fix rules and live runs table" />
      <br /><sub>Issue Auto-Fix rules, device targeting, Provider Fallback tiers &amp; live PR/CI/worktree status</sub>
    </td>
    <td width="50%">
      <img src="./docs/screenshots/ak-dark-autofix-yolo.png" alt="Issue Auto-Fix rule with ordered devices, a pinned model, goal mode and YOLO enabled" />
      <br /><sub>Ordered fallback devices, model and effort selection, goal mode &amp; optional YOLO delivery</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2">
      <img src="./docs/screenshots/ak-dark-storage-footprint.png" alt="Unified AK Code storage footprint across all drives with worktree bubble graph and bulk safe cleanup" />
      <br /><sub>Unified AK Code / T3 footprint across all drives (<code>~/.t3</code> + projects + worktrees) with one-click safe cleanup</sub>
    </td>
  </tr>
</table>

### Migration Wizard, Provider Fallback, Markdown Previews & Storage

<table>
  <tr>
    <td width="50%">
      <img src="./docs/screenshots/akcode-wizard-step1.png" alt="All-in-One Migration Wizard step 1" />
      <br /><sub>Guided migration, GNOME launcher &amp; opt-in data directory relocation</sub>
    </td>
    <td width="50%">
      <img src="./docs/screenshots/akcode-wizard-qr.png" alt="One-scan multi-device mobile QR pairing" />
      <br /><sub>One-scan QR pairing for all direct/LAN/Tailscale hosts</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="./docs/screenshots/akcode-provider-fallback.png" alt="Provider fallback priorities and per-device overrides" />
      <br /><sub>Provider fallback order, thresholds &amp; per-device overrides</sub>
    </td>
    <td width="50%">
      <img src="./docs/screenshots/akcode-clone-folder.png" alt="Default Git clone folder setting" />
      <br /><sub>Remembered default Git clone folder in Settings → Threads</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="./docs/screenshots/markdown-dialog.png" alt="Markdown preview dialog" />
      <br /><sub>Markdown floating Dialog preview (default)</sub>
    </td>
    <td width="50%">
      <img src="./docs/screenshots/markdown-side.png" alt="Markdown side panel preview" />
      <br /><sub>Markdown Side panel preview alongside the thread</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="./docs/screenshots/storage.png" alt="WizTree-style storage analyzer with Trash deletion" />
      <br /><sub>Recursive folder-size scanner &amp; Trash-backed file manager</sub>
    </td>
    <td width="50%">
      <img src="./docs/screenshots/worktrees.png" alt="Worktree management and safe cleanup" />
      <br /><sub>Safe Git worktree inspection &amp; cleanup</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2">
      <img src="./docs/screenshots/ak-dark-artifact-cleaner.png" alt="Build and dependency caches by project, with older caches selected" />
      <br /><sub>Review build caches for Node.js, Flutter, Rust, Android, Android ROMs, kernels and Python.</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2">
      <img src="./docs/screenshots/ak-dark-dev-caches.png" alt="Developer cache categories sorted by size, with the simulator runtime subtree expanded" />
      <br /><sub>Expand a category to compare sizes. Review individual simulator runtimes or select safe caches together.</sub>
    </td>
  </tr>
</table>

### macOS notch

Enable **Notch island** in **Settings → General → Desktop**. Click a thread to read and reply inside the notch. Expand **Subagents** to open a child chat. Choose **Open in AK Code** or **Pop out** for a larger view. Settled and snoozed chats stay out of the list, and quota limits no longer appear as failures. **Queue** sends a follow-up after the current run. **Steer** gives the active run new instructions when the provider supports it. Provider-managed subagents are read-only.

When a thread needs an answer or approval, a short alert appears at the notch. Click it to open the thread. You can select a suggested answer and send it directly from the notch, or open the full thread for more context.

Choose **Mac** in the notch or turn on **Notch media controls** in Settings. The player uses controls adapted from [Boring Notch](https://github.com/TheBoredTeam/boring.notch). Adjust system volume, play or pause, and skip tracks. Album art and the timeline depend on what the current player shares with macOS.

If macOS needs permission to send media keys, approve the Accessibility request. **Allow AK Code in Accessibility** opens the correct pane in System Settings. You can still adjust system volume while playback permission is pending.

![Desktop settings with the optional media controls enabled in a simulated Mac profile](./docs/screenshots/ak-notch-settings.png)

### Command summaries and inline diffs

Command summaries are on by default. AK Code uses the tool’s description or identifies common commands locally. For eligible running commands, it can send the command and nearby reasoning to the configured model for a more specific description. The label appears immediately and the model request times out after five seconds. Opening an old session doesn’t start new summary requests.

Select a command to see the full invocation and output. To always show command text, turn off **Settings → Appearance → Summarize running commands**. AK Code remembers your choice.

Expand a work group to see what each subagent did. Select a file edit to review the changed lines in place. On web and desktop, **Open diff** shows the full patch.

<p>
  <img src="./docs/screenshots/ak-session-tools.png" width="72%" alt="AK Code showing a subagent result, a search summary and the changed lines of a TypeScript file" />
  <img src="./docs/screenshots/ak-session-tools-phone.png" width="21%" alt="A phone-width inline diff with wrapped context and highlighted changes" />
</p>

![A live Git status check with summaries enabled](./docs/screenshots/ak-command-summary.png)

![Expanded command and terminal output](./docs/screenshots/ak-command-output.png)

![Earlier calls and live output after expanding the current command](./docs/screenshots/ak-command-history.png)

Tool history shows the action alongside its search query, file path or issue number when available. Select a row to inspect its output.

![Repository searches, files and issue activity](./docs/screenshots/ak-tool-actions.png)

Short Codex headings appear inline. Longer summaries still expand to show their details.

![Codex headings alongside tool calls](./docs/screenshots/ak-codex-headings.png)

### CLI sessions and AI memory

Choose **New thread**, open the project picker and select **Import CLI Session**. You can also find it in the command palette.

![Import CLI Session in the New thread project picker](./docs/screenshots/ak-new-thread-import.png)

In **Settings → System**, import a Claude Code, Codex or OpenCode conversation into a project, or review and edit memory files on the selected host. On mobile, choose **AI tools**. See the [import and cleanup guide](./docs/AKCODE.md#cli-sessions-and-ai-memory).

<p align="center">
  <img src="./docs/screenshots/ak-dark-session-import.png" width="49%" alt="CLI sessions grouped by provider with a destination project picker" />
  <img src="./docs/screenshots/ak-dark-ai-memory.png" width="49%" alt="Project and global memory files on the selected host" />
</p>

## Download & Install

Grab prebuilt binaries from **[GitHub Releases](https://github.com/akshaynexus/akcode/releases/latest)** or install & auto-update on **Arch Linux / CachyOS** in one command:

```bash
# Arch Linux / CachyOS — CLI on every host, plus Desktop on graphical systems
curl -fsSL https://akshaynexus.github.io/akcode/install-arch.sh | bash

# Headless Linux CLI + systemd user service (akcode-cli-bin)
curl -fsSL https://akshaynexus.github.io/akcode/install-arch.sh | bash -s -- --cli

# Both Desktop + CLI
curl -fsSL https://akshaynexus.github.io/akcode/install-arch.sh | bash -s -- --all
```

Use `akcode update --migrate-arch` to register the repository from an existing CLI installation. Subsequent `akcode update` runs and in-app updates on Pacman installations perform a full system upgrade (`pacman -Syu --needed --noconfirm`). On desktops, Pacman replaces `t3code-bin` with `akcode-bin`. Use `akcode update --pinned` to download a verified release archive instead.

Or add the self-hosted `[akcode]` Pacman repo to `/etc/pacman.conf` manually:

```ini
# /etc/pacman.conf
[akcode]
SigLevel = Optional TrustAll
Server = https://github.com/akshaynexus/akcode/releases/download/pacman-repo
```

```bash
sudo pacman -Syu akcode-bin      # Desktop AppImage + GNOME/Hyprland launcher
sudo pacman -Syu akcode-cli-bin  # Headless akcode CLI + systemd user unit
```

Every `personal-*` release tag also attaches the versioned `akcode-bin-*.pkg.tar.zst` and `akcode-cli-bin-*.pkg.tar.zst` packages directly alongside the other platform binaries.

| Surface                            | Artifact                                             | Notes                                                           |
| ---------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------- |
| **macOS (Apple Silicon / Intel)**  | `AK-Code-*-arm64.dmg` / `AK-Code-*-x64.dmg`          | Ad-hoc signed; reuses `~/.t3` & `t3code-v2` in place            |
| **Linux (x86_64)**                 | `AK-Code-*-x86_64.AppImage`                          | Portable AppImage; reuses `~/.t3` & `t3code-v2` in place        |
| **Arch Linux / CachyOS**           | `akcode-bin-*.pkg.tar.zst` / `akcode-cli-bin-*.zst`  | Self-hosted `[akcode]` Pacman repo (`sudo pacman -Syu`)         |
| **Windows (x64)**                  | `AK-Code-*-x64.exe` / `AK-Code-*-win32-x64.zip`      | NSIS installer and portable ZIP                                 |
| **Android (React Native)**         | `AK-Code-Preview-*-android.apk`                      | `com.akcode.preview`, installs side-by-side with T3 Code        |
| **Android (Nitro UI)**             | `AK-Code-Nitro-*-android.apk`                        | `com.akcode.nitro`, ARM64 + x86_64, Clerk OAuth fixed           |
| **Standalone CLI (`akcode`/`t3`)** | `t3-*-{darwin-arm64,darwin-x64,linux-x64,win32-x64}` | Bundled Node runtime, server, web UI, `akcode fallback`/`swarm` |
| **Web Bundle**                     | `AK-Code-*-web.tar.gz`                               | Static web client bundle                                        |

### Switching from T3 Code (CachyOS / Arch Linux & Multi-Device)

**On CachyOS / Arch Linux (recommended — 1 command):**

```bash
# 1. Quit T3 Code desktop (and stop any headless t3 user service if running)
systemctl --user stop t3 2>/dev/null || true

# 2. Register [akcode] Pacman repo and replace t3code-bin with akcode-bin + akcode-cli-bin
curl -fsSL https://akshaynexus.github.io/akcode/install-arch.sh | bash

# 3. Launch AK Code Desktop (or enable headless service: systemctl --user enable --now akcode)
akcode-desktop
```

**On macOS / Windows / non-Arch Linux:**

1. Quit T3 Code completely (including its tray or menu bar process).
2. Launch AK Code — it opens your existing `~/.t3/userdata` and `t3code-v2` Electron profile in place and checks for updates from `akshaynexus/akcode`.

**Phone Pairing & Device Re-Linking (T3 Connect vs Tailscale):**

- **T3 Connect hosts require NO re-pairing:** AK Code reuses `~/.t3/userdata` (including your existing T3 Connect connector identity and linked environments). Sign in to your account on `AK-Code-Preview` or `AK-Code-Nitro` and your T3 Connect hosts appear automatically.
- **Tailscale & direct LAN hosts (one QR scan):** Because `AK-Code-Preview` (`com.akcode.preview`) and `AK-Code-Nitro` (`com.akcode.nitro`) install side-by-side with T3 Code, direct/Tailscale tokens are only re-linked once: open **Settings → System → Migration Wizard** on desktop and scan the single multi-host QR code (or run `akcode pair --tailscale` on a headless host).
- **Rolling back:** Quit AK Code and launch T3 Code normally at any time. See [docs/operations/06_fork.md](./docs/operations/06_fork.md) for full switching, rollback, and isolated-install details.

## Building & Syncing Upstream

```bash
# Install dependencies (see docs/operations/00_development.md for Vite+ and Node pin)
vp i

# Run the dev server + web client
vp run dev

# Build all 11 release targets in parallel on Linux x86_64 (emits live akcode-progress lanes & ETAs)
scripts/fork/release --build-version 0.1.18-fork.4

# Build Arch .pkg.tar.zst packages + akcode.db and publish to GitHub Releases (personal-* & pacman-repo)
node scripts/fork/pacman-repo.ts --version 0.1.18-fork.3 --publish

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

AK Code is built on [T3 Code](https://github.com/pingdotgg/t3code) by T3 Tools, Inc. The original T3 Code source is covered by the [MIT License](./LICENSE).

The separate macOS notch helper includes [Boring Notch media controls](https://github.com/TheBoredTeam/boring.notch/tree/b7611bbf32c627a3427408fc142486900d71a23f) and is distributed under [GPLv3](./native/notch-island/COPYING). The helper’s source, [credits and rebuild instructions](./native/notch-island/LICENSE) ship in the macOS app under `Contents/Resources/notch-island/source`.

Additional features are adapted under the MIT License with attribution from:

- **[Orca](https://github.com/stablyai/orca)** (MIT License) inspired the listening ports panel, high-contrast approval surfaces and delayed loading indicators.
- **[Synara](https://github.com/Emanuele-web04/synara)** by Emanuele Di Pietro (`/swarm`, PR Auto-Fix CI, Zero-Token Watch Gates, AK Code Infinity, Bubble Storage Graph, macOS Notch Island, Quick Chat, Keep Awake, Hyprland window controls & blur, stdio MCP multiplexer, draft pre-warming, adaptive transport probe budgets, terminal subprocess activity, and composer ergonomics).
- **[Better T3](https://github.com/paolo-auletta/better-t3)** by Paolo Auletta (pooled usage forecasts & even-pace bars, custom usage date ranges, Point & Comment region annotations, unified drag-and-drop composer references, one-answer timeline folding, voice cancel confirmation, and collapsed sidebar attention badge).
- **[npkill](https://github.com/voidcosmos/npkill)** (Estefanía García Gallardo & Juan Torres Gómez), **[flutterkill](https://github.com/akshaynexus/flutterkill)**, **[XcodesCleanupKit](https://github.com/XcodesOrg/XcodesCleanupKit)**, and **[dev-cleaner](https://github.com/jemishavasoya/dev-cleaner)** (MIT-licensed cache catalogs and cleanup safety classifications for Node.js, Flutter, Android ROM/AOSP, Xcode, Simulators, Docker, and host developer caches).

The MIT license applies **only to the source code** and does not grant rights to T3 Tools, Inc.'s trademarks, logos, or branding. See [TRADEMARK.md](./TRADEMARK.md) for the upstream trademark policy.
