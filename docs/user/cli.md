# CLI reference (`t2`)

The `t2` command runs and manages T2 Code servers, background services, remote access, threads, workflows, and diagnostics. Run `t2 --help` or `t2 <command> --help` for full flags.

See [Install T2 Code](./install.md#command-line) for installation (`curl -fsSL https://t2.codes/install.sh | sh`, `irm https://t2.codes/install.ps1 | iex`, or `npx @t2code/cli@latest`).

## Running and connecting

| Command                  | Description                                                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `t2 [path]` / `t2 start` | Start a foreground server and open the web app (optionally in a project directory).                                              |
| `t2 serve`               | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                     |
| `t2 app [path]`          | Open a directory as a project/thread in the running desktop app.                                                                 |
| `t2 up`                  | Interactive setup for remote access (T2 Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `t2 connect`             | Manage T2 Connect (`t2 connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).                     |
| `t2 status`              | Show how other devices can reach this host (`--json`).                                                                           |
| `t2 pair`                | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                    |

## Background service and updates

| Command               | Description                                                                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t2 service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `t2 update [version]` | Update `t2` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                    |
| `t2 install`          | Install this version as the `t2` command. To install the background service, run `t2 service install`.                                              |
| `t2 uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.t2/userdata` and `service.env`).                                        |

## Threads, projects, and workflows

| Command       | Description                                                                                                                                                                                                                                          |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t2 thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `settle`, `unsettle`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-t2code-thread). |
| `t2 project`  | Manage projects on the host (e.g. `t2 project add <path> --track <folder>`).                                                                                                                                                                         |
| `t2 workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                                               |

## Environments, auth, themes, and policy

| Command          | Description                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t2 environment` | Name this environment on every device (`t2 environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `t2 auth`        | Manage pairing codes, sessions, and T2 Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                |
| `t2 theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                   |
| `t2 policy`      | Validate, inspect, sign, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`, `sign`).                               |

## Diagnostics and maintenance

| Command            | Description                                                                                                |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `t2 doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `t2 browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `t2 browser open`  | Open a URL in the thread's built-in browser or the default browser; Linux terminals use it as `BROWSER`.   |
| `t2 trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `t2 triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the T2 triage playbook.                    |
| `t2 feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
