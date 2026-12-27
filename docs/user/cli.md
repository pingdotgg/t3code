# CLI reference (`t3`)

The `t3` command runs and manages T3 Code servers, background services, remote access, threads, workflows, and diagnostics. Run `t3 --help` or `t3 <command> --help` for full flags.

See [Install T3 Code](./install.md#command-line) for installation (`curl -fsSL https://t3.codes/install.sh | sh`, `irm https://t3.codes/install.ps1 | iex`, or `npx t3@latest`).

## Running and connecting

| Command                  | Description                                                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `t3 [path]` / `t3 start` | Start a foreground server and open the web app (optionally in a project directory).                                              |
| `t3 serve`               | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                     |
| `t3 app [path]`          | Open a directory as a project/thread in the running desktop app.                                                                 |
| `t3 up`                  | Interactive setup for remote access (T3 Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `t3 connect`             | Manage T3 Connect (`t3 connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).                     |
| `t3 status`              | Show how other devices can reach this host (`--json`).                                                                           |
| `t3 pair`                | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                    |

## Background service and updates

| Command               | Description                                                                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t3 service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `t3 update [version]` | Update `t3` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                    |
| `t3 install`          | Install this version as the `t3` command. To install the background service, run `t3 service install`.                                              |
| `t3 uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.t3/userdata` and `service.env`).                                        |

## Threads, projects, and workflows

| Command       | Description                                                                                                                                                                                                                                                                                                     |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t3 thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `resume`, `settle`, `unsettle`, `list`; supports `--wait`, `--json`, `--worktree`, `--local`, `--provider`, `--model`, `--option`, `--include-subagents`, `--next-provider`). See [Host scripts](./outside-agents.md#host-scripts-t3-thread). |
| `t3 project`  | Run `t3 project list [--json]` to find project ids and paths on the running host. Add, rename or remove projects with `t3 project add`, `rename` or `remove`.                                                                                                                                                   |
| `t3 worktree` | [Inspect worktrees and remove a checkout](#inspect-and-remove-worktrees) while keeping the branch.                                                                                                                                                                                                              |
| `t3 workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                                                                                                          |

### Inspect and remove worktrees

On a running host, use `t3 worktree list` inside a project or pass `--project` with a project id or path. For a project with several repositories, select a tracked repository with `--cwd`. Both commands support `--json`.

```sh
t3 worktree list --project /code/app --base-branch main
t3 worktree remove /code/checkouts/docs --project /code/app --base-branch main --yes
```

The list shows each checkout's branch, upstream, merge status and any reason it is protected. Merge status uses local Git history. An unknown result means T3 Code could not verify the merge. Review the exact path before using `--yes`. If the branch is unmerged or the result is unknown, removal also requires `--allow-unmerged`.

Removal keeps the branch and refuses protected checkouts, including project roots, dirty or locked worktrees, and worktrees linked to threads. A checkout that changes branch or commit during the operation must be reviewed again.

## Environments, auth, themes, and policy

| Command          | Description                                                                                                                                                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `t3 environment` | Name this environment on every device (`t3 environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`).                                                      |
| `t3 auth`        | Manage pairing codes, sessions, and T3 Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                                                                     |
| `t3 theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                                                                        |
| `t3 fallback`    | Configure provider fallback priority order, quota thresholds, per-device overrides, quota/reset-credit inspection, and explicit reset credit redemption (`setup`, `show`, `set`, `disable`, `reset`, `devices`, `quota`, `redeem-credit`). |
| `t3 policy`      | Validate, inspect, sign, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`, `sign`).                                                                                    |

## Diagnostics and maintenance

| Command                    | Description                                                                                                                                                                            |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `akcode doctor`            | Check agents, Git, networking, mobile tools and runtime. Use `--category vcs` to filter, `--json` for scripts, or `--fix` to start a stopped ADB server. Sign-in commands stay manual. |
| `akcode doctor --database` | Inspect database size and reclaim disk space (`--dry-run`, `--fix`).                                                                                                                   |
| `t3 browser setup`         | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.                                                                               |
| `t3 browser open`          | Open a URL in the thread's built-in browser or the default browser; Linux terminals use it as `BROWSER`.                                                                               |
| `t3 trace summary`         | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                                                                                                         |
| `t3 triage`                | Launch Claude Code, Codex, or Antigravity in your terminal with the T3 triage playbook.                                                                                                |
| `t3 feedback`              | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`).                                                                             |
