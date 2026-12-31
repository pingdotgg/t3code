# CLI reference (`dume`)

The `dume` command runs and manages Dum-E servers, background services, remote access, threads, workflows, and diagnostics. Run `dume --help` or `dume <command> --help` for full flags.

See [Install Dum-E](./install.md#command-line) for installation.

## Running and connecting

| Command                      | Description                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `dume [path]` / `dume start` | Start a foreground server and open the web app (optionally in a project directory).                          |
| `dume serve`                 | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`). |
| `dume app [path]`            | Open a directory as a project/thread in the running desktop app.                                             |
| `dume up`                    | Interactive setup for remote access plus background service (`--lan`, `--no-lan`, `--yes`).                  |
| `dume status`                | Show how other devices can reach this host (`--json`).                                                       |
| `dume pair`                  | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                |

## Background service and updates

| Command                 | Description                                                                                                                                         |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dume service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `dume update [version]` | Update `dume` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                  |
| `dume install`          | Install this version as the `dume` command. To install the background service, run `dume service install`.                                          |
| `dume uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.dume/userdata` and `service.env`).                                      |

## Threads, projects, and workflows

| Command         | Description                                                                                                                                                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dume thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `settle`, `unsettle`, `list`; supports `--wait`, `--json`, `--worktree`, `--local`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-dume-thread). |
| `dume project`  | Manage projects on the host (e.g. `dume project add <path> --track <folder>`).                                                                                                                                                                                |
| `dume workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                                                        |

## Environments, auth, themes, and policy

| Command            | Description                                                                                                                                                                             |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dume environment` | Name this environment on every device (`dume environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `dume auth`        | Manage pairing codes, sessions (`pairing create`, `session list/revoke/issue`).                                                                                                         |
| `dume theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                     |
| `dume policy`      | Validate, inspect, sign, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`, `sign`).                                 |

## Diagnostics and maintenance

| Command              | Description                                                                                                |
| -------------------- | ---------------------------------------------------------------------------------------------------------- |
| `dume doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `dume browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `dume browser open`  | Open a URL in the thread's built-in browser or the default browser; Linux terminals use it as `BROWSER`.   |
| `dume trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `dume triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the Dum-E triage playbook.                 |
| `dume feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
