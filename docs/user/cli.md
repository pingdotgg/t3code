# CLI reference (`cue`)

The `cue` command runs and manages Cue servers, background services, remote access, threads, workflows, and diagnostics. Run `cue --help` or `cue <command> --help` for full flags.

See [Install Cue](./install.md#command-line) for installation (`curl -fsSL https://t3.codes/install.sh | sh`, `irm https://t3.codes/install.ps1 | iex`, or `npx t3@latest`).

## Running and connecting

| Command                    | Description                                                                                                                       |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `cue [path]` / `cue start` | Start a foreground server and open the web app (optionally in a project directory).                                               |
| `cue serve`                | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                      |
| `cue app [path]`           | Open a directory as a project/thread in the running desktop app.                                                                  |
| `cue remote`               | Interactive setup for remote access (Cue Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `cue connect`              | Manage Cue Connect (`cue connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).                    |
| `cue status`               | Show how other devices can reach this host (`--json`).                                                                            |
| `cue pair`                 | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                     |

## Background service and updates

| Command                | Description                                                                                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cue service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `cue update [version]` | Update `cue` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                   |
| `cue install`          | Install this version as the `cue` command. To install the background service, run `cue service install`.                                            |
| `cue uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.cue/userdata` and `service.env`).                                       |

## Threads, projects, and workflows

| Command        | Description                                                                                                                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `cue thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `settle`, `unsettle`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-t3-thread). |
| `cue project`  | Manage projects on the host (e.g. `cue project add <path> --track <folder>`).                                                                                                                                                                    |
| `cue workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                                           |

## Environments, auth, themes, and policy

| Command           | Description                                                                                                                                                                            |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cue environment` | Name this environment on every device (`cue environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `cue auth`        | Manage pairing codes, sessions, and Cue Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                |
| `cue theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                    |
| `cue policy`      | Validate, inspect, sign, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`, `sign`).                                |

## Diagnostics and maintenance

| Command             | Description                                                                                                |
| ------------------- | ---------------------------------------------------------------------------------------------------------- |
| `cue doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `cue browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `cue browser open`  | Open a URL in the thread's built-in browser or the default browser; Linux terminals use it as `BROWSER`.   |
| `cue trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `cue triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the Cue triage playbook.                   |
| `cue feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
