# CLI reference (`l3`)

The `l3` command runs and manages L3 Code servers, background services, remote access, threads, workflows, and diagnostics. Run `l3 --help` or `l3 <command> --help` for full flags.

See [Install L3 Code](./install.md#command-line) for installation (`curl -fsSL https://t3.codes/install.sh | sh`, `irm https://t3.codes/install.ps1 | iex`, or `npx l3@latest`).

## Running and connecting

| Command                  | Description                                                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `l3 [path]` / `l3 start` | Start a foreground server and open the web app (optionally in a project directory).                                              |
| `l3 serve`               | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                     |
| `l3 app [path]`          | Open a directory as a project/thread in the running desktop app.                                                                 |
| `l3 up`                  | Interactive setup for remote access (L3 Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `l3 connect`             | Manage L3 Connect (`l3 connect`, `status`, `login`, `logout`, `link`, `unlink`).                                                 |
| `l3 status`              | Show how other devices can reach this host (`--json`).                                                                           |
| `l3 pair`                | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                    |

## Background service and updates

| Command                       | Description                                                                                                                                         |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `l3 service`                  | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `l3 update [version]`         | Update `l3` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                    |
| `l3 install` / `l3 uninstall` | Install or remove the `l3` launcher and background service (keeps `~/.l3/userdata`).                                                                |

## Threads, projects, and workflows

| Command       | Description                                                                                                                                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `l3 thread`   | Script threads on the host (`start`, `send`, `show`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-l3-thread). |
| `l3 project`  | Manage projects on the host (e.g. `l3 project add <path> --track <folder>`).                                                                                                                                  |
| `l3 workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                        |

## Environments, auth, themes, and policy

| Command          | Description                                                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `l3 environment` | Link or manage peer environments (`l3 environment link <addr> --pairing-code <code> --access <mode>`, `--from <file>`).                                |
| `l3 auth`        | Manage pairing codes, sessions, and L3 Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`). |
| `l3 theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                    |
| `l3 policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`).              |

## Diagnostics and maintenance

| Command            | Description                                                                                                |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `l3 doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`).                                       |
| `l3 browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `l3 trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `l3 triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the L3 triage playbook.                    |
| `l3 feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
