# S3 Code dev in sandboxes

Each branch gets its own sandbox (profile `s3dev` on Spandrel's sbx control plane) running `vp run dev`. This machine only shows the result: sbx forwards the sandbox's dev web port to a loopback port here, and a browser tab on that port is the branch's whole app, server and UI.

## Use it

```sh
sbx up NAME -p s3dev --branch BRANCH --no-open   # make or wake it; prints "web: http://localhost:PORT"
```

The dev server starts on boot in the Rex pane `dev` (`vp i && T3CODE_BUNDLED_DEV=1 vp run dev` in `/work/t3code`) and takes a minute or two after a fresh clone. Then mint a pairing link for the local port and open it once per browser profile:

```sh
WEB=$(sbx url NAME --json | jq -r '.urls[] | select(.name == "web").url')
sbx run NAME -- bash -lc "cd /work/t3code && node apps/server/src/bin.ts auth pairing create --dev-url http://127.0.0.1:5733 --base-url ${WEB/localhost/127.0.0.1}"
```

The pairing URL the dev server prints in its pane names port 5733, which is right only when that was free here. Session cookies are named per environment, so tabs for several sandboxes stay signed in side by side.

- The forward is a background `sbx ssh-forward NAME` that `sbx up` starts. Started from an agent's shell it can be cleaned up with that shell; if the local port stops answering while the sandbox is awake, run `sbx -p s3dev ssh-forward NAME` in a terminal of your own.
- Watch or restart the dev server: the `dev` pane, from Rex (`rex.app_relaunch` is off for this profile, so add the host by hand) or `ssh sbx-NAME`.
- Agents in the dev server use the sandbox's own `claude` / `codex` sign-ins, or `Replay (dev)`.
- Sleep: the pane does not keep a sandbox awake (`sleep.ignore = ["pane:dev"]`), an open tab does (`port:web`). `sbx up NAME` wakes it again; `sbx rm NAME` when the branch is done.

## From a phone or a teammate's browser

`s3dev` has sbx's gateway on: each sandbox's dev server is also at `https://NAME.sbx.spandrelresearch.com` (`sbx url NAME` prints it). Opening it signs in with Spandrel (anyone on the control plane's people list, `sbx team add EMAIL`), wakes the sandbox if it sleeps, and the first visit per browser goes through a T3 pairing link the gateway makes in the sandbox, so there is no second sign-in. Everyone who opens it shares the same dev server with full access, and S3 Connect is not offered there (the sandbox has no relay settings).

- Sign out: `/__sbx/sign-out`. Pair again (say after revoking the browser in T3's Settings → Access): `/__sbx/enter`.
- The pane runs the web client in bundled dev mode (`T3CODE_BUNDLED_DEV=1`, as `--share` does): unbundled, the app is thousands of module requests, which takes about a minute through the gateway. A page loads in roughly 8–20 s, most of it Vite compiling route chunks on demand. UI edits rebuild and reach the open page; server edits restart the server and the app reconnects.

## Limits

- The loopback forward exists only on the machine that ran `sbx up`; the gateway is the way in from anywhere else. The native mobile app cannot pass the browser sign-in.
- Electron-only code (desktop main process, IPC) still runs locally with `vp run dev:desktop`.

## The profile

`s3dev` was made with `sbx profile add s3dev --like s3code --control`, so it shares `s3code`'s GitHub token and sizing; its own settings are `sandbox.ports` (web 5733), `repo.t3code` panes, `sleep.ignore`, `rex.enabled`, and `sandbox.image` (build-essential and Vite+, with `vp` and Node linked into `/usr/local/bin`). `sbx profile settings s3dev` shows them; image changes reach new sandboxes only. `s3code` and the upstream-sync sandbox are untouched.
