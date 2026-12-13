# Dev container

`.devcontainer/` provides a Linux development environment matching CI, with `vp`, Rust, and the GitHub CLI installed and workspace dependencies prepared before you attach. Open the repo in VS Code ("Reopen in Container") or create a GitHub Codespace.

## What works

- `vp run dev` (open the printed pairing URL through the forwarded web port; in browser Codespaces, pass the forwarded origin via `T3CODE_DEV_ALLOWED_ORIGINS` if rejected).
- Linux CI checks: focused `vp test run <files>`, `vp run check <paths>`, `vp run build:desktop`, and the resource-monitor Cargo build and tests.

## State and caching

`T3CODE_HOME` points at the workspace's gitignored `.t3`. Named Docker volumes hold the pnpm store and root `node_modules` so container rebuilds stay fast and off slow host bind mounts. The host sees an empty `node_modules`; run tooling inside the container.

## Run a T3 project host in Codespaces

Use [the T3 setup flow](../user/remote-access.md#run-a-project-in-a-dedicated-github-codespace) to create and pair a project host. The controller uses GitHub SSH for bootstrap and wake. Each host serves T3 on loopback. Tailscale Serve provides private HTTPS access without a forwarded GitHub web port.

The Codespace needs the standard `/workspaces/<repository>` checkout and a devcontainer that supports GitHub SSH. By default, bootstrap verifies and builds the exact revision embedded in the controller build from the public Saikrishna1876/t3code fork. That revision needs to be available on the fork and include the project-host launcher. The built runtime stays in `/workspaces/.t3-codespace-host` across restarts. For worktree testing, set the controller's remote script path to a compatible launcher already installed in the test container.

For an existing contributor container, opt in with `bash .devcontainer/t3-host.sh start`. Open T3 to pair or use `bash .devcontainer/t3-host.sh pair-tailnet` if you joined the tailnet independently. The contributor devcontainer resumes an opted-in host on start. Other containers restart the host when the controller runs **Start Codespace** or **Retry setup**.

Thread data lives in `/workspaces/.t3-codespace-host/t3` and survives stop and rebuild. Provider and MCP authorization use their own native stores. For personal testing, install the official Codex or Claude Code CLI in the Codespace and sign in from its terminal with the same provider home T3 uses:

```sh
export CODEX_HOME=/workspaces/.t3-codespace-host/codex
export CLAUDE_CONFIG_DIR=/workspaces/.t3-codespace-host/claude
# Run the login command for the provider you installed.
codex login --device-auth
claude auth login
```

Codex device-code login requires permission in your account or workspace. For Claude, select the installed CLI in **Settings → Providers**. Authorize each OAuth MCP server in its native client. Grants can survive when the provider stores them under its persistent home. A container keyring, expired grant, or revoked grant can require sign-in again. Use [repository-scoped Codespaces secrets](https://docs.github.com/en/codespaces/managing-your-codespaces/managing-your-account-specific-secrets-for-github-codespaces) for supported API-key variables. Keep provider homes, session files, and secret values out of Git.

## Out of scope

- Windowed Electron development and mobile native builds (Xcode / Android SDK) are host-only; headless desktop bundles and static checks run in the container.
- `vp run dev --share` requires Tailscale, which is not provisioned here.

## Prebuilds

Codespaces prebuilds bake in `onCreateCommand` and `updateContentCommand` automatically. Note that prebuild snapshots exclude named caching volumes, so a prebuild-first workflow may prefer dropping the volume mounts. Outside Codespaces, push a prebuilt image with:

```bash
devcontainer build --workspace-folder . --push true --image-name <registry>/t3code-devcontainer:latest
```
