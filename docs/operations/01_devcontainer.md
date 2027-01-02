# Dev container

Run `vp run dev` inside the [container](../../.devcontainer/devcontainer.json).
Use the printed pairing URL through the forwarded web port. If Codespaces rejects it,
set `T3CODE_DEV_ALLOWED_ORIGINS` to the forwarded origin and restart.

State lives in the workspace's `.t3`. Named volumes hold dependencies and the pnpm store,
so the host and prebuild snapshots miss them. Use the host for windowed Electron and native
mobile builds. The image omits Tailscale.
