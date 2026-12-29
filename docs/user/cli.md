# CLI reference (`pipeline`)

The `pipeline` command runs and manages Pipeline servers, background services, remote access, threads, workflows, and diagnostics. Run `pipeline --help` or `pipeline <command> --help` for full flags.

See [Install Pipeline](./install.md#command-line) for installation (`curl -fsSL https://t3.codes/install.sh | sh`, `irm https://t3.codes/install.ps1 | iex`, or `npx t3@latest`).

## Running and connecting

| Command                              | Description                                                                                                                            |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `pipeline [path]` / `pipeline start` | Start a foreground server and open the web app (optionally in a project directory).                                                    |
| `pipeline serve`                     | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                           |
| `pipeline app [path]`                | Open a directory as a project/thread in the running desktop app.                                                                       |
| `pipeline up`                        | Interactive setup for remote access (Pipeline Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `pipeline connect`                   | Manage Pipeline Connect (`pipeline connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).               |
| `pipeline status`                    | Show how other devices can reach this host (`--json`).                                                                                 |
| `pipeline pair`                      | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                          |

## Background service and updates

| Command                     | Description                                                                                                                                         |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pipeline service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `pipeline update [version]` | Update `pipeline` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                              |
| `pipeline install`          | Install this version as the `pipeline` command. To install the background service, run `pipeline service install`.                                  |
| `pipeline uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.t3/userdata` and `service.env`).                                        |

## Threads, projects, and workflows

| Command             | Description                                                                                                                                                                                                                                                       |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pipeline thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `settle`, `unsettle`, `list`; supports `--wait`, `--json`, `--worktree`, `--local`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-pipeline-thread). |
| `pipeline project`  | Manage projects on the host (e.g. `pipeline project add <path> --track <folder>`).                                                                                                                                                                                |
| `pipeline workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                                                            |

## Environments, auth, themes, and policy

| Command                | Description                                                                                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pipeline environment` | Name this environment on every device (`pipeline environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `pipeline auth`        | Manage pairing codes, sessions, and Pipeline Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                |
| `pipeline theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                         |
| `pipeline policy`      | Validate, inspect, sign, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`, `sign`).                                     |

## Diagnostics and maintenance

| Command                  | Description                                                                                                |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `pipeline doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `pipeline browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `pipeline browser open`  | Open a URL in the thread's built-in browser or the default browser; Linux terminals use it as `BROWSER`.   |
| `pipeline trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `pipeline triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the Pipeline triage playbook.              |
| `pipeline feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
