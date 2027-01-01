# AK Code

> **Unofficial Fork Notice:** AK Code is an unofficial, backwards-compatible personal fork of [T3 Code](https://github.com/pingdotgg/t3code). It is **not affiliated with or endorsed by T3 Tools, Inc.** User-facing names, wordmarks, icons, and bundle/package IDs belong to AK Code per [TRADEMARK.md](../TRADEMARK.md), while internal data paths (`~/.t3`, `t3code-v2`, `akcode` CLI with `t3` alias, `t3_*` MCP tools) stay compatible so you can move back and forth cleanly.

This document summarizes everything AK Code adds on top of upstream T3 Code, how each feature works across Web, Desktop, Mobile (`apps/mobile` and `apps/mobile-nitro`), CLI, and MCP, and how the fork stays easy to sync with upstream.

---

## 1. Backwards-Compatible Branding, Arch AUR & Easy Upstream Sync

- **Minimal rebrand footprint:** Display names (`AK Code`), geometric `AK` wordmarks, app icons (`prod`, `nightly`, `dev`), and bundle/app IDs (`com.akcode.desktop`, `com.akcode.preview`, `com.akcode.nitro`) are managed by a single idempotent script: [scripts/fork/rebrand-akcode.ts](../scripts/fork/rebrand-akcode.ts).
- **Zero data duplication:** Packaged `-fork.N` desktop builds automatically reuse your existing `~/.t3/userdata` directory and `t3code-v2` Electron profile in place, disable automatic desktop updates, and expose `akcode` as the primary CLI while preserving `t3` as a backwards-compatible alias.
- **Arch Linux AUR packages:** Preconfigured PKGBUILDs live in [packaging/aur/akcode-bin](../packaging/aur/akcode-bin) (Desktop AppImage + GNOME/Hyprland launcher + `akcode` CLI) and [packaging/aur/akcode-cli-bin](../packaging/aur/akcode-cli-bin) (headless Linux server + `akcode` CLI + systemd user unit), updated per release with `node scripts/fork/aur.ts --version <version>`.
- **Conflict recovery after merging upstream:**
  ```bash
  # Check that every AK Code branding rule is intact
  node scripts/fork/rebrand-akcode.ts --check

  # During an upstream merge, resolve rebrand-only conflicts automatically
  node scripts/fork/rebrand-akcode.ts --resolve-conflicts
  ```

---

## 2. Usage Forecasts, Even-Pace Limit Bars & Custom Date Ranges

On **Usage → Tokens** or **Cost**, web and desktop default to **Lines** for comparing providers. Choose **Amount** to see stacked totals or **Share** to compare percentages. Mobile starts with **Amount** and also offers **Share**. Empty periods stay blank in Share.

<p align="center">
  <img src="./screenshots/ak-usage-lines.png" width="95%" alt="Daily token usage by provider in Lines view" />
  <img src="./screenshots/ak-usage-share.png" width="95%" alt="Provider percentages with daily totals underneath" />
</p>

<p align="center">
  <img src="./screenshots/ak-better-usage.png" width="49%" alt="AK Code pooled quota forecast and even-pace limit bars" />
  <img src="./screenshots/ak-better-usage-calendar.png" width="49%" alt="AK Code usage custom date-range picker and breakdown" />
</p>

- **Pooled quota forecast & burn rate:** Combines accounts per provider (`packages/shared/src/limitForecast.ts`) to plot historical remaining capacity, hourly burn rate, projected depletion (`Runs out`), and next reset recovery (`Next reset`) across Web, Desktop, `apps/mobile`, and `apps/mobile-nitro`.
- **Even-pace limit bars:** Segmented limit bars show remaining percentage, time until reset, and a vertical even-pace marker showing where you would be at steady usage.
- **Custom date-range picker:** Pick presets (`Past 24h`, `7 days`, `30 days`, `90 days`) or any custom calendar span to inspect token, cache-savings, and cost breakdowns by model or day.
- _Adapted from [Better T3](https://github.com/paolo-auletta/better-t3) (MIT License, Paolo Auletta)._

---

## 3. Point & Comment (`Alt+Mod+C`) on Previews

<p align="center">
  <img src="./screenshots/ak-better-point-comment.png" width="85%" alt="AK Code Point and Comment region annotation over a preview" />
</p>

- Press **`Alt+Mod+C`** (configurable in **Settings → Keybindings**) or click the region-comment toolbar button on any image, PDF, video, or HTML preview.
- Drag a box around what you mean: AK Code captures an annotated crop screenshot plus exact pixel/viewport coordinates, opens an inline comment popover, and lets you **Save** into the composer draft or **Send** immediately.
- **Mobile parity:** Both `apps/mobile` and `apps/mobile-nitro` include a touch region-selection mode on file/image previews that attaches structured coordinates and comments into the active thread composer.
- _Adapted from [Better T3](https://github.com/paolo-auletta/better-t3) (MIT License, Paolo Auletta)._

---

## 4. Unified Drag & Drop Composer References

<p align="center">
  <img src="./screenshots/ak-better-drag-drop.png" width="85%" alt="AK Code unified drag and drop reference chip over composer" />
</p>

- Drag any visible file link, chat/thread, subagent, pull request, issue, or right-panel tab directly onto any chat composer (main window or thread pop-out) to insert a structured reference chip the agent can follow.
- Preserves native desktop drag-out for workspace files (`rememberDraggedFile` / `takeDraggedFile`) and standard file/image drops.
- **Mobile parity:** Touch-ergonomic **Reference in message** actions across threads, subagents, PRs, issues, and file previews in both `apps/mobile` and `apps/mobile-nitro`.
- _Adapted from [Better T3](https://github.com/paolo-auletta/better-t3) (MIT License, Paolo Auletta)._

---

## 5. One-Answer Timeline Folding, Voice Guard & Attention Badge

<p align="center">
  <img src="./screenshots/ak-better-one-answer.png" width="85%" alt="AK Code One-Answer collapsed and expanded updates bar" />
</p>

- **One answer at a time:** When a user turn spans multiple wakes (subagent completions, background commands, or intermediate status replies), AK Code folds earlier superseded replies and their work into one compact expandable bar directly above the final answer (showing update count, concise headline, and timestamps) while preserving long substantive reports.
- **Long voice-recording cancel guard:** Canceling dictation after ≥10 seconds asks for confirmation while recording continues so long prompts are never lost by an accidental keypress or tap.
- **Collapsed sidebar attention badge:** When the sidebar or thread panel is collapsed, its toggle button shows a crisp count of threads waiting on you or freshly finished.
- **Mobile parity:** Shared timeline folding and ≥10s voice-cancel confirmation run on both `apps/mobile` and `apps/mobile-nitro`.
- _Adapted from [Better T3](https://github.com/paolo-auletta/better-t3) (MIT License, Paolo Auletta)._

---

## 5b. shadcn/ui AI Elements (`base-maia`) Chat UI

<p align="center">
  <img src="./screenshots/ak-dark-chat-ai-elements.png" width="49%" alt="AK Code chat with shadcn base-maia bubbles, connected tool trace, live terminal, and curved pill confirmation buttons" />
  <img src="./screenshots/ak-dark-chat-ai-elements-tasks.png" width="49%" alt="AK Code chat with Plan, Queue, Task steps, Stack Trace, and Sources" />
</p>

- **Official `shadcn/ui` Base UI (`base-maia`) primitives:** Curved user message bubbles (`Bubble`), connected single-click `Chain of Thought` & streaming `Reasoning`, live streaming `Terminal` with single-line command header and copy action, `Plan` / `Task` / `Queue` progress tracking, unboxed `Stack Trace` with clickable workspace frames and collapsed framework frames, deduplicated collapsible `Sources`, curved `Confirmation` pill actions (`Deny` / `Approve`) protected by `SecuritySurface`, and curved `PromptInput` attachment chips.
- _Built with [shadcn/ui](https://ui.shadcn.com/docs/ai-elements) Base UI AI Elements (`base-maia`, MIT License)._

---

## 6. `/swarm` Multi-Provider Parallel Agent Swarms

<p align="center">
  <img src="./screenshots/ak-dark-swarm.png" width="85%" alt="AK Code multi-provider parallel agent swarm panel" />
</p>

- Run `/swarm <goal>` to plan up to 100 parallel tasks across multiple providers (e.g., Claude + Codex).
- **Probe-first safety:** Runs probe tasks before fanning out so broken specs or environments pause before burning subscription quota.
- **Isolation & verification:** Spawns isolated Git worktrees per worker, enforces per-account quota ceilings, and runs cross-provider diff verification in a separate verifier thread.
- **Multi-surface:** Full CLI (`akcode swarm ...`), Web/Desktop panel, `apps/mobile`, and `apps/mobile-nitro`.
- _Adapted from [Synara](https://github.com/Emanuele-web04/synara) (MIT License, Emanuele Di Pietro)._

---

## 7. AK Code Infinity Spatial Canvas & Zoomable Bubble Storage Graph

<p align="center">
  <img src="./screenshots/ak-dark-infinity.png" width="49%" alt="AK Code Infinity spatial multi-thread canvas" />
  <img src="./screenshots/ak-dark-storage-graph.png" width="49%" alt="AK Code zoomable worktree space bubble graph" />
</p>

- **AK Code Infinity (`/infinity`):** Arrange multiple live agent threads side-by-side on a zoomable spatial canvas with a minimap, saved layouts per device, and quick replies to whichever pane is focused.
- **Zoomable Worktree Space bubble graph:** Visualizes disk usage across projects and Git worktrees in **Settings → System → Storage**, color-coding **Safe to clean**, **Unsaved**, and **Idle** worktrees with safe cleanup confirmation.
- **Mobile parity:** Accessible across Web, Desktop, `apps/mobile`, and `apps/mobile-nitro`.
- _Adapted from [Synara](https://github.com/Emanuele-web04/synara) (MIT License, Emanuele Di Pietro)._

---

## 8. Recent-Threads Issues & PRs Focus + Multi-Select Batch Fix

<p align="center">
  <img src="./screenshots/ak-dark-issues-focus.png" width="85%" alt="AK Code Issues view focused on recent threads with multi-select Fix button" />
</p>

- Defaults Issues & Pull Requests views to your **Recent threads (20)** (with quick switches to **Last 10** and **All projects**) so noisy repos stay out of your way.
- Multi-select any issues and click **Fix N issues in new thread** to launch linked threads with structured issue summaries and PR closing instructions across Web, Desktop, `apps/mobile`, and `apps/mobile-nitro`.

---

## 9. PR Auto-Fix CI & Zero-Token Scheduled Watch Gates

<p align="center">
  <img src="./screenshots/ak-dark-watch-gates.png" width="85%" alt="AK Code PR Auto-Fix CI and Zero-Token Scheduled Watch Gate" />
</p>

- **PR Auto-Fix CI:** Opt-in per linked pull request thread — watches GitHub checks, dispatches the agent when CI fails (requiring a clean checkout matching PR head), pushes fixes, and pauses automatically at the 3-attempt guard.
- **Zero-Token Watch Gates:** Scheduled tasks can attach deterministic gates (`pr-checks`, `branch-head`, or `https://` URL) with daily wake caps (default 4) so idle polling burns **zero LLM tokens** and only wakes an agent when state changes.
- **Multi-surface:** Supported across server, CLI, MCP, Web/Desktop, `apps/mobile`, and `apps/mobile-nitro`.
- _Adapted from [Synara](https://github.com/Emanuele-web04/synara) (MIT License, Emanuele Di Pietro)._

---

## 10. Live Progress & ETA Reporter + Companion Rust Crate (`akcode-progress`)

### Sony home theater

Open the Mac notch and choose **Find speakers**. Select a speaker on the same trusted network. AK Code remembers it. If the speaker is missing, choose **IPv4** to enter its private address directly. You can change the address or choose **Disable** there to forget it.

Switch between **Mac** and **Sony** above the thread list. Playback, mute, volume, subwoofer and rear speaker controls appear when the current speaker and input support them.

On desktop and in desktop browsers, you can also open **Settings → System → Performance** to set up the speaker. The selected AK Code host talks to the speaker over unencrypted HTTP. Only connect on trusted networks.

![Sony playback and volume controls for a discovered speaker](./screenshots/ak-dark-sony-playback.png)

### Tokenmaxxing

To share your own usage with [Tokenmaxxing](https://github.com/851-labs/tokenmaxxing), sign in with `tokenmaxxing login` on **one** AK Code host. An existing CLI login works. The other machines only need to be connected to AK Code and allow usage access.

1. In **Usage → Tokens** or **Cost**, select the machines, providers and whole days to include.
2. Expand **Tokenmaxxing**, choose the signed-in machine and select **Link CLI account**. This requires permission to maintain that host.
3. Check the account, date range, totals and model names. **Sync now** publishes the combined daily token counts and costs by agent and model to Tokenmaxxing. AK Code skips unsupported providers and counts shared log folders once.

Use the same reporting machine and include all your sources each time. Turn off overlapping CLI syncs. A second device can double-count usage, and a local sync can replace combined totals. The CLI credential stays on the reporting host. AK Code sends no prompts, chat logs, file paths or source machine names to Tokenmaxxing. **Unlink** removes the connection in AK Code and leaves the CLI session and any published data in place.

![Preview of combined usage from three machines before syncing to Tokenmaxxing](./screenshots/ak-dark-tokenmaxxing.png)

### Storage analysis

Open **Settings → System → Storage** and choose **Analyze storage** for one drive or **Scan all disks** for all local drives. The host scans accessible files and folders recursively and keeps a private SQLite index for each disk. You can leave the page and return from another authorized client.

Choose a disk to browse its saved folders, search by file or folder name, or open **Largest files**. Results show sizes from the last scan. The host checks that an item still exists and is safe to change before offering rename, move or Trash. **Rescan** refreshes the index. Canceling keeps the previous scan. **Clear results** removes the selected disk’s saved analysis and index without changing your files.

Network drives, symlinks, private AK Code data and protected locations are excluded. A partial scan can omit unreadable items. On macOS, Full Disk Access lets the host see more folders.

![Storage analysis](./screenshots/ak-dark-storage.png)

### Live checklist

Open **Tasks** to see what remains. The count includes completed tasks. Select **Completed** to review or hide them. Agents can call `t3_update_tasks` with a complete checklist and an optional integer `percent` for each step, such as `{"steps":[{"text":"Build","status":"completed"},{"text":"Upload","status":"running","percent":45}]}`.

When an agent reports progress, the percentage appears automatically beside the task. Open **Thread Details** to review the latest checklist after a run ends.

![Remaining tasks with reported percentages and a completed count](./screenshots/ak-dark-remaining-tasks.png)

On desktop, **Thread details** opens with the task list collapsed. The ring shows overall progress, including partial progress on unfinished steps. Select **Tasks** to see the checklist.

<p>
  <img src="./screenshots/ak-dark-task-details.png" width="360" alt="Thread details with a single overall task progress ring" />
  <img src="./screenshots/ak-dark-task-details-open.png" width="360" alt="Expanded tasks showing the active upload and a collapsed Completed section" />
</p>

On mobile, tap the warning triangle on Home to see which machine is low on disk space or other resources. Close the details to leave the icon visible, or dismiss the notice for a while.

### Parallel subagents

By default, AK Code asks agents to split independent work across available subagents. Providers control which tools are available. When the agent reports an assignment, select the linked subagent below the task to open its thread.

Parallel work can use more of your plan. Ask the agent to work alone for one request, or turn off **Settings → Threads → Parallel subagents** for the server. With the switch off, you can still request subagents explicitly.

![Parallel subagents in Threads settings](./screenshots/ak-dark-parallel-subagents.png)

### Upload and download progress

Expand a transfer to see individual files. Use **Transfer display** to choose whether to show bytes, speed, time remaining and system resources. [Learn how to follow transfers](./user/transfer-progress.md).

![Transfer display options for a download batch](./screenshots/ak-dark-transfer-display.png)

### Remote file transfers

Open a file on a connected host to see bytes received and transfer speed. When the host provides a total, the preview also shows a percentage. Cancel an in-progress transfer or retry a failed one.

![Remote file transfers](./screenshots/ak-dark-download.png)

### Active builds and history

Expand a build to see its active lanes under a single progress bar. Open **Completed** to review finished lanes. CPU is shown as a share of the host’s total capacity, so two busy logical cores on an eight-core machine read 25%.

![Two active build lanes and a collapsed Completed section](./screenshots/ak-dark-active-lanes.png)

When several builds are running, expand the summary and select a build’s lane count to show or hide its lanes.

<p align="center">
  <img src="./screenshots/ak-dark-progress-eta.png" width="85%" alt="Two concurrent builds with separate progress, time estimates and resource use for each lane" />
</p>

Finished builds leave the composer automatically. In **Thread details → Build history**, select a run to inspect its lanes, duration and recorded peak memory. The service keeps up to 12 recent results per thread and 64 across the service. It does not retain console output in build history.

![Active build](./screenshots/ak-dark-compact-progress.png)
![Thread build history](./screenshots/ak-dark-build-history.png)

- Open **System → Overview** to monitor active builds across threads in the selected environment. On Web and Desktop, the build count next to System performance opens the same list. Select the arrow on a build to jump to its thread.
- Expand a thread’s progress summary to see each parallel lane’s stage, rate, ETA, and resource usage. Running lanes come first. The build uses the longest remaining time when all unfinished lanes have estimates, or an explicit ETA from the reporter. Queue time is excluded. Send `etaSeconds: null` for milestones that do not measure a rate. Sampled CPU is a share of the server’s total logical CPU capacity. OS threads include sleeping workers and can outnumber processors.
- Workers can post a shared build `id` and `label` with distinct `laneId` and `laneLabel` values to update individual lanes. Sending `lanes` replaces the lane list. Include `resources` or a local `pid` for process tree sampling. Available metrics vary by platform.
- **Automatic PTY & build detection:** AK Code injects `AKCODE_PROGRESS=1`, `AKCODE_PROGRESS_VERSION=2`, `T3CODE_PROGRESS_URL`, and `T3CODE_PROGRESS_TOKEN` into spawned terminals and parses OSC `9;4` sequences plus Ninja/Android ROM builds, `oneios-tool`, `git`, `curl`, `wget`, and `rsync` output into determinate progress bars with EWMA ETA across Web, Desktop, `apps/mobile`, and `apps/mobile-nitro`.
- **Optional shell-profile hook:** One-click shell hook installer (`~/.bashrc`, `~/.zshrc`, `fish`) in **Settings → System** for standalone terminals outside AK Code.
- **Built-in fork build integration:** `scripts/fork/release` and `scripts/fork/pacman-repo.ts` natively emit `akcode-progress` v2 multi-lane HTTP + OSC `9;4` updates (per-target lanes, live Ninja/Gradle/Cargo/`makepkg` sub-steps, ETAs, and child subprocess PIDs for live CPU/RAM sampling) whenever run inside AK Code.
- **Companion Rust crate:** External CLI tools can integrate directly via **[akshaynexus/akcode-progress](https://github.com/akshaynexus/akcode-progress)** with built-in OSC `9;4` + HTTP reporting and `indicatif` support.

---

## 11. Desktop Native Polish: macOS Notch Island, Quick Chat, Hyprland Blur & Mermaid Viewer

<p align="center">
  <img src="./screenshots/ak-dark-quick-chat.png" width="49%" alt="AK Code Global Quick Chat, Notch Island and AC Keep Awake settings" />
  <img src="./screenshots/ak-dark-appearance-blur.png" width="49%" alt="AK Code Hyprland compositor blur and Linux window controls" />
</p>

<p align="center">
  <img src="./screenshots/ak-dark-mermaid.png" width="85%" alt="AK Code fullscreen zoomable Mermaid diagram viewer" />
</p>

- **Global Quick Chat (`Shift+Cmd+Space`) & Spotlight Mini Chat:** Fire off prompts from any app or Space and expand into an always-on-top panel.
- **macOS Notch Island (`native/notch-island/`):** Native Swift status island with AK Code branding, live thread list, quick reply, and pop-out.
- **Keep Awake on AC power:** Prevents host sleep while agents are actively running or remote sessions are connected, releasing automatically on battery power.
- **Hyprland / Arch Linux window controls & compositor blur:** Native `hyprctl` minimize/maximize (Lua + classic dispatchers), GNOME/KDE button layouts, and persistent **Translucent window** + **Glass opacity** controls in **Settings → Appearance**.
- **Vibe-Coder Ergonomics & Fullscreen Mermaid Viewer:** Scroll-wheel effort bars, `Shift+Tab` effort cycling, `Alt+]` favorites-first model cycling, `Ctrl+Alt+P` commit & push, dictation Enter-to-finish & auto-send, `Mod+Alt+A` attention cycling, `notifyAfterSubagentsFinish`, and fullscreen zoomable Mermaid diagrams (Web + native Pele renderer on mobile).
- **Runtime Power-User Stack:** Handshake-partitioned single-process stdio MCP multiplexer, opt-in local Codex draft pre-warming, adaptive transport probe timeout memory, and managed terminal OSC + `/proc` subprocess activity indicators.
- _Adapted from [Synara](https://github.com/Emanuele-web04/synara) (MIT License, Emanuele Di Pietro)._

---

## 12. Live Task Manager-Style System Monitor (`/system`)

<p align="center">
  <img src="./screenshots/ak-dark-system-monitor-task-manager.png" width="49%" alt="AK Code System Monitor Performance view with CPU, Memory, Disk, Network and GPU sparklines" />
  <img src="./screenshots/ak-dark-system-monitor-processes.png" width="49%" alt="AK Code System Monitor sortable Processes table" />
</p>

- **Dedicated Windows 11 Task Manager-style System Monitor:** Open `/system` from the **bottom-right status bar icon**, the **sidebar utility icon**, or **Settings → System → Open System Monitor**.
- **Flat, no-nested-card layout across Desktop, Web, and Mobile:** Left rail switches between **Performance**, **Processes**, **Storage**, **Ports**, and **Doctor**; the Performance view pairs compact live sparkline selectors (CPU, Memory, Disk, Network, GPU 0..N) with a full-width detail chart, Logical Processors view, and tabular key/value stats.
- **Configurable refresh interval (`1s–15s`):** Drives both `/system` and instantaneous host load inside Thread Details across Web, Desktop, `apps/mobile`, and `apps/mobile-nitro`.

### Environment Doctor

Open **Settings → System → Doctor** and choose **Run Diagnostics**. Expand a check to see details, copy a sign-in command or start a stopped Android Debug Bridge. Run copied commands on the machine you checked. The health score excludes skipped checks.

Use `akcode doctor --category mobile` to check just the mobile toolchain, or `akcode doctor --json` for a machine-readable report. `akcode doctor --fix` can start ADB and checks again afterward. Agents can request the same read-only report with `t3_environment_doctor`.

<p align="center">
  <img src="./screenshots/ak-dark-environment-doctor.png" width="65%" alt="Environment Doctor with status counts, filters and sign-in actions" />
</p>

---

### Servers and ports

Open **Servers and ports** from the thread menu or **System monitor**. On desktop, **All listening ports** takes you from the current thread to the selected host. Search by process, PID, folder or port. Select a port to preview it, or copy its localhost URL for use on the host.

**Stop** ends the process. Check the listed ports before confirming. A search for one port still shows its siblings. Agents can inspect listeners with the read-only `t3_ports_list` tool.

![Thread details with an active port forward](./screenshots/ak-thread-servers.png)

![Development servers grouped by process](./screenshots/ak-servers-and-ports.png)

![Confirmation showing the ports owned by a process](./screenshots/ak-stop-process.png)

The panel, fixed-contrast trust prompts and delayed spinners were inspired by [stablyai/orca](https://github.com/stablyai/orca), licensed under MIT.

## 13. Unified Storage Footprint, Build Artifact Cleaner (`npkill` · `flutterkill` · AOSP) & Host Dev Caches

In **Settings → System → Storage**, choose a disk and select **Analyze storage**. **Quick Clean** groups safe worktrees, build artifacts and regenerable developer caches for review. **Disk Explorer** uses [Byron/dua-cli](https://github.com/Byron/dua-cli) (`dua-core`, MIT) for parallel scans. Select any folder in the path to jump back to it. **Footprint** shows app data, projects and worktrees across drives.

<p align="center">
  <img src="./screenshots/ak-dark-storage-quick-clean.png" width="85%" alt="Quick Clean with a reclaimable space estimate and cleanup actions" />
  <img src="./screenshots/ak-dark-storage-index.png" width="85%" alt="Disk Explorer with scan, search and largest file controls" />
</p>

<p align="center">
  <img src="./screenshots/ak-dark-storage-footprint.png" width="85%" alt="Unified AK Code storage footprint across all drives" />
</p>

- **All-drive AK Code / T3 footprint:** View `~/.t3` internal data (SQLite DB, attachments, logs, caches), all projects, and all Git worktrees across every mounted drive in one view with **All drives / This disk only** filtering, inline worktree sizes in **Settings → Worktrees**, and confirmed one-click **Clean safe worktrees** bulk reclaim.
- The bundled resource monitor builds the disk index used for search and largest files. It counts file content once per hard link group, skips symbolic links, other disks and private app directories, and can reuse folder totals for up to one minute.
- If the host lacks a compatible indexer, you can still browse folders. Install `dua` on the host's PATH or set `T3CODE_DUA_PATH` to its executable. Its apparent sizes can include directory metadata. When neither tool can safely measure a folder, AK Code uses a limited scan and marks incomplete results as partial.
- **In-app file actions:** Browse directories, rename or move items, and perform **Trash-backed recoverable deletion** with confirmation and clear error reporting on headless mounts.

Under **Quick Clean**, expand **Build artifacts** to review Node.js and Flutter caches in registered projects. You can also include Rust, Android and Python, or scan the selected disk. Choose **Android ROM · AOSP** to find the top-level `out` folder in Android ROM and Linux kernel source trees. On the system disk, the cleaner stays inside your home folder. The age shortcut uses the project folder’s modification date. Review the paths before cleaning because older projects may still be in use.

Trash is the default. Empty Trash on the host to free space. Permanent deletion skips Trash and cannot be undone. You may need to reinstall dependencies or rebuild the project.

![Build and dependency caches with projects older than 30 days selected](./screenshots/ak-dark-artifact-cleaner.png)

The Node.js and Flutter profiles draw on [npkill](https://github.com/voidcosmos/npkill) and [flutterkill](https://github.com/akshaynexus/flutterkill), both MIT licensed.

Expand **Developer caches** to see the largest categories first. Open **Simulators** and then **Simulator runtime** to compare versions. On desktop, choose the info icon to check the full identifier. **Select safe** applies to the open category. Collapsing a group keeps your selection. Under **Languages**, ccache stores compiled C and C++ objects, including Android ROM and kernel builds. Cleaning it can slow down your next build. **Select all safe** skips items marked **Review**, including device backups and Xcode archives. Keep the dSYMs for production releases. Docker and simulator cleanup always runs through the native tools and permanently removes the selected data. Docker reports estimated sizes.

![Developer caches with simulator runtimes grouped under one warning](./screenshots/ak-dark-dev-caches.png)

With the server running, use `akcode clean scan --caches` or `akcode clean scan --artifacts`. Review the results, then run `akcode clean run --id <id> --yes` for host items or `akcode clean run --path <path> --yes` for project artifacts. Repeat the same flag to select multiple items. Files go to Trash unless you add `--permanent`.

The **AI CLIs** filter separates regenerable caches from session archives, file history and scratch data. Review these items individually. Removing session archives can prevent native resume. Close the relevant CLI before cleanup.

The host cleaner draws on [XcodesCleanupKit](https://github.com/XcodesOrg/XcodesCleanupKit) and [dev-cleaner](https://github.com/jemishavasoya/dev-cleaner), both MIT licensed.

### macOS notch

Enable **Notch island** in **Settings → General → Desktop**. Click a thread to read and reply inside the notch. Expand **Subagents** to open a child chat. Choose **Open in AK Code** or **Pop out** for a larger view. Settled and snoozed chats stay out of the list, and quota limits no longer appear as failures. **Queue** sends a follow-up after the current run. **Steer** gives the active run new instructions when the provider supports it. Provider-managed subagents are read-only.

When a thread needs an answer or approval, a short alert appears at the notch. Click it to open the thread. You can select a suggested answer and send it directly from the notch, or open the full thread for more context.

Choose **Mac** in the notch or turn on **Notch media controls** in Settings. The player uses controls adapted from [Boring Notch](https://github.com/TheBoredTeam/boring.notch). Adjust system volume, play or pause, and skip tracks. Album art and the timeline depend on what the current player shares with macOS.

If macOS needs permission to send media keys, approve the Accessibility request. **Allow AK Code in Accessibility** opens the correct pane in System Settings. You can still adjust system volume while playback permission is pending.

![Desktop settings with the optional media controls enabled in a simulated Mac profile](./screenshots/ak-notch-settings.png)

### Command summaries and inline diffs

Command summaries are on by default. AK Code uses the tool’s description or identifies common commands locally. For eligible running commands, it can send the command and nearby reasoning to the configured model for a more specific description. The label appears immediately and the model request times out after five seconds. Opening an old session doesn’t start new summary requests.

Select a command to see the full invocation and output. To always show command text, turn off **Settings → Appearance → Summarize running commands**. AK Code remembers your choice.

Expand a work group to see what each subagent did. Select a file edit to review the changed lines in place. On web and desktop, **Open diff** shows the full patch.

<p>
  <img src="./screenshots/ak-session-tools.png" width="72%" alt="AK Code showing a subagent result, a search summary and the changed lines of a TypeScript file" />
  <img src="./screenshots/ak-session-tools-phone.png" width="21%" alt="A phone-width inline diff with wrapped context and highlighted changes" />
</p>

![A live Git status check with summaries enabled](./screenshots/ak-command-summary.png)

![Expanded command and terminal output](./screenshots/ak-command-output.png)

![Earlier calls and live output after expanding the current command](./screenshots/ak-command-history.png)

Tool history shows the action alongside its search query, file path or issue number when available. Select a row to inspect its output.

![Repository searches, files and issue activity](./screenshots/ak-tool-actions.png)

Short Codex headings appear inline. Longer summaries still expand to show their details.

![Codex headings alongside tool calls](./screenshots/ak-codex-headings.png)

### CLI sessions and AI memory

Choose **New thread**, open the project picker and select **Import CLI Session**. You can also find it in the command palette.

![Import CLI Session in the New thread project picker](./screenshots/ak-new-thread-import.png)

<p align="center">
  <img src="./screenshots/ak-dark-session-import.png" width="49%" alt="Importing a terminal session into an Atlas project" />
  <img src="./screenshots/ak-dark-ai-memory.png" width="49%" alt="Project instructions and global memory files" />
</p>

Open **Settings → System → CLI sessions** or search for **Import CLI Session**. On mobile, choose **Settings → System → AI tools**. The selected host scans local Claude Code, Codex and OpenCode sessions. Choose a destination project if the session folder does not match a registered project. Import copies conversation text into a thread without sending a prompt. Large sessions may include only part of the history. Choose **Open** to return to an imported thread.

With the server running, use `akcode import-session list` and then `akcode import-session import --provider codex --session-id <id>`. Add `--project-id <id>` to choose another destination. For recent Claude Code or Codex sessions in the matching project, add `--resume-native` on first import to continue the original provider session.

**AI memory** shows project instructions and provider memory files. Open a file to preview Markdown. Save checks for changes on disk, so if a file changed, copy your draft before reopening it. Antigravity artifacts are read-only. Confirming deletion permanently removes the file from the selected host.

The importer was inspired by [Orca](https://github.com/stablyai/orca) (MIT).

---

## 14. All-in-One Migration Wizard, GNOME Launcher, Data Dir Mover & One-Scan Mobile QR

<p align="center">
  <img src="./screenshots/akcode-wizard-step1.png" width="49%" alt="AK Code Migration Wizard step 1" />
  <img src="./screenshots/akcode-wizard-qr.png" width="49%" alt="AK Code Migration Wizard one-scan multi-device QR" />
</p>

- **Migrate to AK Code / Migrate back:** Guided desktop wizard that switches local and connected environments between T3 Code and AK Code, installs the Linux AppImage + GNOME desktop launcher, and deploys the headless `akcode` CLI runtime.
- **CachyOS / Arch Linux one-command migration:** Run `curl -fsSL https://akshaynexus.github.io/akcode/install-arch.sh | bash` (or `akcode update --migrate-arch` from an existing CLI install) to lock-safely add `[akcode]` to `/etc/pacman.conf`, detect GUI vs headless sessions, replace `t3code-bin` with `akcode-bin` + `akcode-cli-bin`, and keep `~/.t3/userdata` intact. Future upgrades work via in-app Update, `akcode update`, or `sudo pacman -Syu`.
- **T3 Connect vs Tailscale re-linking:** T3 Connect devices keep their existing `~/.t3/userdata` identity and reconnect automatically with **no re-pairing**. Only direct/LAN/Tailscale hosts need a single QR scan in **Settings → System → Migration Wizard** (or `akcode pair --tailscale` on headless hosts) because `AK Code Preview` and `AK Code Nitro` use separate Android app IDs for side-by-side installation.
- **Opt-in `~/.t3` data directory mover:** Optional (unchecked by default) checkbox to relocate `~/.t3` to another drive or custom folder without duplicating data.
- **One-scan multi-device mobile QR pairing:** Mints a single QR bundle for all configured direct, LAN, and Tailscale hosts outside T3 Connect so `AK Code Preview` and `AK Code Nitro` on Android re-pair every host in one scan.

---

## 15. Provider Fallback Priorities, Reset Credits & Subagent Takeover

<p align="center">
  <img src="./screenshots/akcode-provider-fallback.png" width="85%" alt="AK Code Provider fallback settings" />
</p>

- **Ordered fallback policies:** Configure up to 32 `(provider instance, model, options)` targets in **Settings → Providers → Provider fallback** with `enabled`, `autoRedeem`, `includeMainThreads`, `switchBelowPercent`, `minimumTargetPercent`, and **Service default** vs **This device** overrides.
- **Manual subagent takeover:** Click **Continue on next provider** on any interrupted or usage-limited app-owned subagent across Web, Desktop, `apps/mobile`, and `apps/mobile-nitro`.
- **CLI commands (`akcode fallback` & `akcode thread resume`):**
  ```bash
  akcode fallback show [--device <key>] [--json]
  akcode fallback setup [--target <provider>/<model>[,option=value]...] [--switch-below 10] [--min-target 20]
  akcode fallback set [--enabled|--no-enabled] [--auto-redeem|--no-auto-redeem] [--target ...]
  akcode fallback disable [--device <key>]
  akcode fallback reset [--device <key> | --all-devices]
  akcode fallback devices
  akcode fallback quota [--refresh] [--json]
  akcode fallback redeem-credit --provider <id> --yes
  akcode thread list --include-subagents
  akcode thread resume <threadId> --next-provider
  ```
- **MCP tools for agents:** `t3_provider_fallback_read`, `t3_provider_fallback_update`, `t3_provider_usage_limits`, `t3_provider_reset_credit_redeem`, and `task_resume_fallback`.

---

## 16. Markdown Preview Modes, Worktrees, Default Clone Folder & Antigravity Fix

<p align="center">
  <img src="./screenshots/markdown-dialog.png" width="49%" alt="Markdown preview floating dialog" />
  <img src="./screenshots/markdown-side.png" width="49%" alt="Markdown preview side panel" />
</p>

<p align="center">
  <img src="./screenshots/worktrees.png" width="49%" alt="Git worktree management" />
  <img src="./screenshots/akcode-clone-folder.png" width="49%" alt="Default Git clone folder setting" />
</p>

- **Markdown preview modes:** Open Markdown links directly in a floating **Dialog** (default) or **Side panel** (**Settings → Appearance → Open Markdown files in**) with rendered/source toggle and line jumps.
- **Safe Git worktree cleanup:** Inspect worktrees and remove merged checkouts while protecting dirty, locked, unmerged, or gitignored-untracked checkouts.
- **Default Git clone folder:** Set your preferred base clone directory once in **Settings → Threads**.
- **Antigravity Auto mode fix:** Auto mode honors automatic command tool approvals consistently instead of interrupting turns.

---

## 18. Issue Auto-Fix Automations (Programmatic Rules, Deduplication, Tier Fallback & Auto-Merge)

<p align="center">
  <img src="./screenshots/ak-dark-issue-autofix.png" width="49%" alt="Issue Auto-Fix rules and live runs" />
  <img src="./screenshots/ak-dark-autofix-yolo.png" width="49%" alt="Issue Auto-Fix rule with ordered devices, model, goal mode and YOLO" />
</p>

- **Device order.** Save the same named rule and device order on each linked host. Choose an explicit default device and add fallbacks in priority order. A fallback can take work when earlier hosts are unreachable or at their concurrency limit. Leave the order empty to keep the existing device allowlist.
- **Model and goal.** Use Provider Fallback tiers or switch them off to pin a provider, model and supported reasoning options. Goal mode starts a `/goal` by default. Persistent execution depends on the provider.
- **YOLO mode.** Enable this only for trusted projects. It uses the most autonomous permitted runtime, skips manual device tests and merges eligible PRs after checks and required reviews. With PRs off, it verifies the pushed worktree branch on `origin`. It closes the issue, removes a clean, unshared worktree and settles the thread. You can also enable settlement independently.
- **CLI options.** Use `--default-device` and repeat `--fallback-device` in order. Pin a model with `--no-tiers --provider <instance> --model <model>` and optionally `--effort <level>`. Use `--no-goal`, `--yolo`, `--no-pr` or `--settle-thread` to change delivery.
- **Programmatic matching rules:** Configure title prefixes, safe RE2 title/body regex, required/excluded labels, author allowlists, debounce (`5–600s`), poll intervals (`10–3600s`), and target devices/environments under **Settings → Scheduled Tasks → Issue Auto-Fix** across Web/Desktop, `apps/mobile`, and `apps/mobile-nitro`.
- **Automatic deduplication:** Checks open threads (linked issues + active runs) and open issues (normalized title + Jaccard similarity) before launching, with optional duplicate comments and cooldown/concurrency caps.
- **Provider Fallback tiers & full PR lifecycle:** Picks the best available model with quota from your **Provider Fallback** tier list, launches an isolated Git worktree on a new branch, links the issue, opens a PR to `baseBranch`, arms **PR Auto-Fix CI**, optionally auto-merges on verified green CI (with SHA pinning), closes the issue, deletes the remote branch, and safely removes the merged worktree (`deleteWorktreeOnMerge`, enabled by default).
- **Manual multi-select & CLI / MCP:** Enqueue selected issues directly from the Issues view on Web/Desktop/Mobile, via `akcode autofix list|create|test|run|runs|cancel|retry`, or via 6 MCP tools (`t3_issue_autofix_list`, `t3_issue_autofix_upsert`, `t3_issue_autofix_delete`, `t3_issue_autofix_test_match`, `t3_issue_autofix_enqueue`, `t3_issue_autofix_runs`).

---

## 17. Parallel 11-Target Release Pipeline & Self-Hosted Arch Pacman Repo

Build every desktop, mobile, CLI, and web artifact in parallel from a single Linux x86_64 host — with live multi-lane `akcode-progress` v2 reporting (per-target lanes, ETAs, and child PID CPU/RAM metrics):

```bash
scripts/fork/release --build-version 0.1.18-fork.3
node scripts/fork/pacman-repo.ts --version 0.1.18-fork.3 --publish
```

Targets produced under `release/personal-<version>/`:

- `mac-arm64`, `mac-x64` — disk images, standalone `.app` bundles and update ZIPs (with optional `xtool` Apple SDK helper builds)
- `linux-x64` — portable `.AppImage`
- `win-x64` — Windows NSIS installer and portable `.zip`
- `android` — signed `AK Code Preview` APK (`com.akcode.preview`) with all 14 native Tree-sitter Markdown syntax highlighting grammars
- `nitro-android` — signed `AK Code Nitro` APK (`com.akcode.nitro`, `arm64-v8a` + `x86_64`) with Clerk OAuth callback & AK Code deep links aligned
- `cli-mac-arm64`, `cli-mac-x64`, `cli-linux-x64`, `cli-win-x64` — self-contained `akcode` / `t3` CLI bundles
- `web` — static web client tarball
- `SHA256SUMS`, `BUILD.json`, `SWITCHING.md`, and the selected desktop platforms’ `latest*.yml` update feeds

See **[docs/operations/06_fork.md](./operations/06_fork.md)** for full build prerequisites, signing setup, switching/rollback instructions, and upstream merge steps.
