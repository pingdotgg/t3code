<p align="center">
  <img src="./.github/readme/biscuit/banner.webp" width="100%" alt="Biscuit Code: run coding agents side by side" />
</p>

<p align="center">
  <a href="https://github.com/holisticbiscuit/biscuit-code/releases/latest"><strong>Download for Windows</strong></a> ·
  <a href="#whats-different-from-t3-code">What's different</a> ·
  <a href="#use-it-from-your-phone">Phone</a> ·
  <a href="https://github.com/holisticbiscuit/biscuit-code/releases">Releases</a> ·
  <a href="./docs/README.md">Docs</a>
</p>

> **Biscuit Code is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code).** It is not affiliated with or endorsed by T3 Tools, Inc.

Biscuit Code runs the coding agents already on your machine (Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi and any [ACP](./docs/user/providers-acp.md) agent) and gives them one fast interface. It is T3 Code with extra tools for running several agents at once and keeping an eye on them. Upstream T3 Code is merged in regularly, so its new features land here too.

<p align="center">
  <img src="./.github/readme/biscuit/hero.webp" width="100%" alt="Two Claude threads side by side in split view, each with its cost, catch-up chip and usage ring in the composer" />
</p>

## What's different from T3 Code

### Several agents side by side

- **Split view.** Show several threads next to each other. Right-click a thread and choose **Open in split view**, or drag it from the sidebar onto the window. Panes have keyboard focus, swap and zoom, and a New session dropped into a pane can start in its own worktree.
- **Pop-out windows.** Drag a thread or a pane out of the window to open it in its own window. Pop-outs hold several sessions and split the same way.
- **Edit clash warning.** When two agents work in the same folder, the composer says so before they step on each other.

### See what every agent is doing

<p align="center">
  <img src="./.github/readme/biscuit/mission.webp" width="100%" alt="Mission control listing three agents that are working, with how long each has run" />
</p>

- **Mission control.** One page for every running agent, with quick answers to approvals and questions.
- **Tray icon and mini window.** The desktop tray icon shows the biscuit with a dot when agents run or need you, and an always-on-top mini window lists them.
- **Catch-up chip.** "Since you looked" tells you what changed in a thread while you were away. It can also send that summary to your phone through [ntfy](https://ntfy.sh).
- **Changes board.** Uncommitted work across all threads, grouped by folder and branch. The diff panel can also compare any two turns.

<p align="center">
  <img src="./.github/readme/biscuit/changes.webp" width="100%" alt="Changes board showing one folder with uncommitted changes from three threads" />
</p>

### Claude, with the numbers in view

<p align="center">
  <img src="./.github/readme/biscuit/meter.webp" width="720" alt="Context popover with the context bar, auto-compact picker, and plan usage limits for the session and week" />
</p>

- **Usage ring.** The ring next to the context percentage fills with your plan usage (the 5-hour session or the week, whichever is closer to its limit). It turns yellow at 75% and red at 90%. Click it for the context breakdown, plan usage limits and an **Auto-compact** window picker.
- **Session cost band.** A thin row above the composer shows the session's cost, the last turn's cost and agent time.
- **Warm sessions.** Claude stays loaded for 15 minutes after its thread is hidden, and 4 hours while it is on screen, so the next message doesn't wait for a resume.
- **Whole-session handoff.** Switching models mid-thread hands the full conversation to the new model. When a usage limit is hit, Biscuit offers to continue on another provider.
- **Skills, plugins and memory.** One settings page manages skills and plugins for Claude and Codex, the composer shows the project's skill chips, and a Memory panel edits Claude memory files.

### Project tools

- **Done check.** Flag a project script to run after every turn. If it fails, the output goes back to the agent, so "done" means the check passed.
- **Graphify context.** Put the project's graphify knowledge graph into each turn, with a composer badge that says whether it is ready.
- **Session templates.** Save a model, mode and worktree setup, and start new sessions from it.
- **Project picker in the composer.** A new session picks its project right where you type.

### Look and housekeeping

- **Biscuit look.** Own logo, app icon, launch animation and a black-and-white default theme, plus a true-black variant.
- **No telemetry by default.** Analytics start off.
- **Bug reports go here.** **Report a bug** (command palette or Settings → Diagnostics) files an issue in this repo with scrubbed diagnostics.

## Use it from your phone

<p align="center">
  <img src="./.github/readme/biscuit/phone.webp" width="300" alt="A Claude thread in the Biscuit Code web app at phone size" />
</p>

The desktop app is also a server, so a phone can drive the agents on your computer from anywhere.

1. Install [Tailscale](https://tailscale.com) on the computer and the phone, and turn on MagicDNS and HTTPS certificates for your tailnet.
2. In Biscuit Code, turn on **Settings → Sharing & access → Network access** and **Tailscale HTTPS**, then create a pairing link.
3. Open the link on the phone and choose **Add to Home screen** (or **Install app**). It installs as **Biscuit Code**.

The computer must stay on with Biscuit Code running. [Remote access](./docs/user/remote-access.md) has the details.

## Install

Download `Biscuit-Code-<version>-x64.exe` from the [latest release](https://github.com/holisticbiscuit/biscuit-code/releases/latest) and run it. The installer is not code-signed, so Windows SmartScreen may ask you to confirm (**More info → Run anyway**). Installed copies update themselves from this repo's releases; set the update track to Nightly to get beta builds.

Biscuit Code needs one agent that is installed and signed in. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. [Provider setup](./docs/user/install.md#providers) has the steps for each agent.

Builds are published for Windows x64 only. On macOS or Linux, build from source with the [development runbook](./docs/operations/00_development.md#first-checkout).

## Documentation

The [upstream docs](./docs/README.md) apply to Biscuit Code too, apart from the name:

- [Install and first run](./docs/user/install.md)
- [Remote access](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [FAQ](./docs/user/faq.md)

## Working on the fork

- [FORK.md](./FORK.md) lists every file the fork changes, grouped by feature. `vp run fork:check` fails when a changed file is missing from it.
- `vp run sync:upstream` merges the latest T3 Code.
- `vp run release:fork` picks the next version from commit titles, builds the Windows installer and publishes the GitHub Release.

## License and trademarks

The source code is licensed under the [MIT License](./LICENSE), the same as upstream.

The **T3 Code** name, wordmark, logos and app icons belong to T3 Tools, Inc. and are not covered by the MIT license. Biscuit Code uses its own name and branding and is not an official T3 Code release. See [TRADEMARK.md](./TRADEMARK.md) for upstream's trademark policy.
