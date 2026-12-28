# CLI reference (`cabricode`)

The `cabricode` command runs and manages CabriCode servers, background services, remote access, threads, workflows, and diagnostics. Run `cabricode --help` or `cabricode <command> --help` for full flags.

See [Install CabriCode](./install.md#command-line) for installation.

## Running and connecting

| Command                                | Description                                                                                                                           |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `cabricode [path]` / `cabricode start` | Start a foreground server and open the web app (optionally in a project directory).                                                   |
| `cabricode serve`                      | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                          |
| `cabricode app [path]`                 | Open a directory as a project/thread in the running desktop app.                                                                      |
| `cabricode up`                         | Interactive setup for remote access (CabriCode Cloud and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `cabricode connect`                    | Manage CabriCode Cloud (`cabricode connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).              |
| `cabricode status`                     | Show how other devices can reach this host (`--json`).                                                                                |
| `cabricode pair`                       | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                         |

## Background service and updates

| Command                      | Description                                                                                                                                         |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cabricode service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `cabricode update [version]` | Update `cabricode` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                             |
| `cabricode install`          | Install this version as the `cabricode` command. To install the background service, run `cabricode service install`.                                |
| `cabricode uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.cabricode/userdata` and `service.env`).                                 |

## Threads, projects, and workflows

| Command              | Description                                                                                                                                                                                                                                                 |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cabricode thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `settle`, `unsettle`, `list`; supports `--wait`, `--json`, `--worktree`, `--local`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-t3-thread). |
| `cabricode project`  | Manage projects on the host (e.g. `cabricode project add <path> --track <folder>`).                                                                                                                                                                         |
| `cabricode workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                                                      |

## Environments, auth, themes, and policy

| Command                 | Description                                                                                                                                                                                  |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cabricode environment` | Name this environment on every device (`cabricode environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `cabricode auth`        | Manage pairing codes, sessions, and CabriCode Cloud device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                  |
| `cabricode theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                          |
| `cabricode policy`      | Validate, inspect, sign, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`, `sign`).                                      |

## Diagnostics and maintenance

| Command                   | Description                                                                                                |
| ------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `cabricode doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `cabricode browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `cabricode browser open`  | Open a URL in the thread's built-in browser or the default browser; Linux terminals use it as `BROWSER`.   |
| `cabricode trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `cabricode triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the CabriCode triage playbook.             |
| `cabricode feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
