# CLI reference (`ca-desktop`)

The `ca-desktop` command runs and manages Context Agent servers, background services, remote access, threads, workflows, and diagnostics. Run `ca-desktop --help` or `ca-desktop <command> --help` for full flags.

See [Install Context Agent](./install.md#command-line) for installation (`curl -fsSL https://raw.githubusercontent.com/CreeJee/context-generactive-t3code/main/scripts/install.sh | sh` or, on Windows, `irm https://raw.githubusercontent.com/CreeJee/context-generactive-t3code/main/scripts/install.ps1 | iex`).

## Running and connecting

| Command                                  | Description                                                                                                                      |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `ca-desktop [path]` / `ca-desktop start` | Start a foreground server and open the web app (optionally in a project directory).                                              |
| `ca-desktop serve`                       | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                     |
| `ca-desktop app [path]`                  | Open a directory as a project/thread in the running desktop app.                                                                 |
| `ca-desktop up`                          | Interactive setup for remote access (T3 Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `ca-desktop connect`                     | Manage T3 Connect (`ca-desktop connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).             |
| `ca-desktop status`                      | Show how other devices can reach this host (`--json`).                                                                           |
| `ca-desktop pair`                        | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                    |

## Background service and updates

| Command                                       | Description                                                                                                                                         |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ca-desktop service`                          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `ca-desktop update [version]`                 | Update `ca-desktop` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                            |
| `ca-desktop install` / `ca-desktop uninstall` | Install or remove the `ca-desktop` launcher and background service (keeps `~/.t3/userdata`).                                                        |

## Threads, projects, and workflows

| Command               | Description                                                                                                                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ca-desktop thread`   | Script threads on the host (`start`, `send`, `show`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-t3-thread). |
| `ca-desktop project`  | Manage projects on the host (e.g. `ca-desktop project add <path> --track <folder>`).                                                                                                                          |
| `ca-desktop workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                        |

## Environments, auth, themes, and policy

| Command                  | Description                                                                                                                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ca-desktop environment` | Name this environment on every device (`ca-desktop environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `ca-desktop auth`        | Manage pairing codes, sessions, and T3 Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                        |
| `ca-desktop theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                           |
| `ca-desktop policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`).                                                     |

## Diagnostics and maintenance

| Command                    | Description                                                                                                |
| -------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `ca-desktop doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`).                                       |
| `ca-desktop browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `ca-desktop trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `ca-desktop triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the triage playbook.                       |
| `ca-desktop feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
