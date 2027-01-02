# Remote access

On the host, [install and sign in to an agent](./install.md#providers) and keep the computer awake. Install the [mobile app](./install.md#mobile-app), use [app.t3.codes](https://app.t3.codes) or open T3 Code on another desktop.

## T3 Connect

1. On the host, sign in under **Settings → Sharing & access** and enable **T3 Connect**. On a server run `t3 up` as your normal user, choose T3 Connect and follow the printed sign-in link on any device. Verify with `t3 status`.
2. Sign in to the same account on the other device. Check **Settings → Environments** for the host. If it fails, open [Details](./t3-connect-troubleshooting.md).
3. Keep the desktop app open or install the [background service](./background-service.md) for unattended use. On Windows and Linux with a system tray, **Settings → Labs → Keep running in tray** lets you close the last window.

### Add a machine without signing in on it

Run `t3 connect --for you@example.com` on the new host. **Verify the address first. Its owner can take control of this machine.** In your signed-in account menu → **T3 Connect**, compare the code with the terminal before choosing **Add machine**. Use `t3 connect request status` or `t3 connect request cancel`. Repeat if expired.

Rename a host in **Settings → Environments** or run `t3 environment name "Big Box"`.

### Approve new devices

By default any device signed into your account can connect. Enable **Require approval for new devices** in **Settings → Sharing & access**. Approve the code within ten minutes from an existing device or run `t3 auth connect-device approve <code>` on the host.

### More machines with T3 Chat

Free T3 Connect accounts can link up to **3 host machines** (phones and browsers don't count). Link a paid T3 Chat account from your account menu → **T3 Chat → Link T3 Chat** to raise the limit to **10** (Pro) or **100** (Premier).

## Pair over a LAN or private network

No account required. Only use plain HTTP on a trusted network. **Keep pairing links and codes private.**

1. On desktop enable **Settings → Sharing & access → Network access**, restart and create a one-time pairing link. On a CLI host use `t3 up --lan` or `t3 serve --lan` in the foreground, then `t3 pair`.
2. On the phone add an environment and choose **Scan QR code** or paste the link, then connect. On a computer open the pairing URL. For plain HTTP use the direct URL since [app.t3.codes](https://app.t3.codes) needs HTTPS.
3. After 30 days of inactivity, pair again. For a lost link, [revoke it and any unknown sessions](#manage-or-revoke-access) before making another.

### Reach one machine several ways

Desktop and mobile prefer direct LAN or Tailscale routes when reachable. **Even with T3 Connect, an automatic LAN route can use unencrypted HTTP.** On untrusted networks, turn off desktop **Network access** or [bind the background service to loopback](./background-service.md#local-network-access).

On a trusted network, allow T3 Code through Windows Firewall if prompted. In **Settings → Environments**, use **Add route** or reorder routes. A route discovered through Connect still depends on that login. Choose **Pair directly** while connected for independent authentication. Signing out or switching accounts removes Connect routes from this device.

### Tailscale HTTPS

Join both devices to a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled (on Linux, grant [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)).

- **Desktop**: Enable **Settings → Sharing & access → Tailscale HTTPS**. In WSL-only mode, sign in to Tailscale on Windows and keep WSL localhost forwarding enabled.
  It stays with the tailnet you turned it on for: on another one it pauses, and it comes back when you switch back. If you turned it on before T3 Code remembered the tailnet, the one in use when you first start the updated app counts. To use it on the other tailnet instead, turn it off and on there. The route on the first tailnet stays until you switch back and remove it with the command below.
- **On a CLI host** running T3 Code, run `t3 pair --tailscale`. Scan the QR code with your phone. This can set up a persistent Tailscale Serve route. To choose another HTTPS port, add `--tailscale-serve-port 8443`. To remove the route, run `tailscale serve --https=443 --set-path=/ off` with the port you used. You can also start T3 Code with `t3 serve --tailscale-serve`.

Ask a coding agent on the host to run `t3 pair --tailscale --check --json` first. This checks the running server, Tailscale and the HTTPS route without changing settings or creating a link. Read `ready`, `reason` and `next` to see what to do. If `willConfigureServe` is true, pairing will set up or update the route.

For a private script, `t3 pair --tailscale --json` creates a one-time link and returns its expiration time. Both `pairingUrl` and `appLink` contain a secret. Keep the output out of agent transcripts and logs.

#### Pair your own devices without a QR code

Use this on a computer where you trust local users and software. The service must listen only on loopback, with Tailscale Serve as its HTTPS proxy. If a service also listens on your LAN, keep using QR pairing or set `T3CODE_HOST=127.0.0.1` in `service.env` and restart it. Changing that setting disables direct LAN access. Use the same personal Tailscale account on every device. Tagged machines and other users on your tailnet cannot claim a place.

```sh
t3 service install --tailscale --auto-pair 3 --discover
```

On each device, open **Add environment → Tailscale**. Select the computer or enter its full Tailscale HTTPS address. Check the address against your terminal and confirm pairing. This grants standard device access, including the ability to run commands. Keep the host terminal open for nearby discovery. You can omit `--discover` when you know the address or use the desktop peer list.

The example allows three distinct devices in five minutes. Choose 1–100. Each Tailscale device can claim once. If setup is interrupted after confirmation, that place may already be used. To open a fresh window on a running service, use `t3 pair --tailscale --auto-pair 3` (optionally `--ttl 10m`, up to one hour). This replaces any previous window.

Run `t3 pair --auto-pair-status` to see remaining places or `t3 pair --stop-auto-pair` to close pairing early. Both accept `--json`. Already paired devices stay connected. To revoke a session, go to **Settings → Sharing & access**.

#### Find a nearby host

Add `--discover` to `t3 pair --tailscale` or `t3 service install --tailscale` on a trusted network. In **Add environment**, select **Tailscale**. On mobile, allow local network access and confirm the computer’s full address. Desktop can also list online peers from your tailnet. Enter the HTTPS address manually if a network blocks discovery.

The host advertises its Tailscale name, address and port over local multicast DNS for up to five minutes. The announcement never includes a pairing code. Press Ctrl+C to stop advertising. The service and any unexpired invitation stay active.

#### Pair several devices with one invitation

Run `t3 service install --tailscale --devices 3` in a private terminal on the host to start the service and show one QR code. If the service is already running, use `t3 pair --tailscale --devices 3`. Scan the code on each device. Anyone who can reach the host and has the code can use it, so keep it private.

The default is one pairing. Choose 1–100 with `--devices`. Each accepted exchange uses one place, even when pairing the same device again. The invitation expires after five minutes or when it runs out of uses. For a different duration, use `t3 pair --tailscale --devices 3 --ttl 10m` (up to one hour for multiple uses). Run `t3 pair` with the same options for a fresh invitation.

Run `t3 auth pairing list` to see how many uses remain. To close an invitation early, run `t3 auth pairing revoke <id>`. Already paired devices stay signed in until you revoke their sessions separately in **Settings → Sharing & access**.

### Balance new threads across machines

On web and desktop with 2+ connected machines, enable **Settings → Environments → Load balancing** (per client) to auto-select a host for new threads in shared projects. Set each machine to **Prefer**, **Normal**, **Less often**, or **Manual only**.

## Desktop-managed SSH

Choose **Settings → Environments → Add environment → SSH** and enter a host or SSH alias. For Duo or 2FA on macOS/Linux enable SSH `ControlMaster` and connect from a terminal first.

- On Linux x64/arm64 or Apple silicon macOS, the host downloads its runtime using `curl` or `wget` and `tar`. Without internet, preinstall the exact `t3` version requested on the host's `PATH` or use a previously cached matching release. Check `ssh user@host 'sh -lc "t3 --version; command -v claude codex"'`.
- Opening desktop on the host can replace the SSH server using the same T3 home and interrupt work. Revoke sessions under **Sharing & access**.

## Browser on a remote environment

On desktop use **Servers** or **Forwarded ports** in the command palette to forward a remote port to localhost. On mobile long-press a localhost link or choose **Open on this device**. Turning off **Settings → Sharing & access → Preview tunnel** on the host disables both. Streamed tabs still work.

### Browser host setup

The first streamed tab downloads about 120 MB of Chromium. On minimal Linux or Ubuntu 23.10+, run `sudo t3 browser setup` once to install libraries, fonts and the sandbox profile. Run T3 Code itself as a regular user.

## Link another environment

To let agents work across machines, open **Settings → Environments → Linked environments → Link** on the source. Select the target and access level. Links are one-way unless you choose **Also link … back**. They don't chain and expire after 30 idle days.

The link and thread permissions both limit access. Below Full access, agents can modify only threads they start and skip project setup scripts. Prefer HTTPS or Tailscale. For a private LAN IP over plain HTTP, put the exact IP in `NO_PROXY` to keep credentials out of proxies. An encrypted link won't fall back to plain HTTP.

### Read a linked machine's threads

Open a remote thread link to follow it read-only. Choose **Connect to interact** for files or actions.

### Continue a thread on another machine

Update both machines. Finish or stop subagents. On an idle thread choose **Continue on another machine** from the menu (long-press on mobile), select the destination and confirm. Choose **Add project and move** to clone a missing project.

The original becomes read-only. Recent messages travel with the thread. Recreate scheduled tasks on the destination.

- **Git** needs a commit. A new worktree receives unpushed commits, edits and new files. Ignored files stay behind. Push first for transfers over 50 MB. An already checked-out branch gives you a detached checkout. A divergent destination branch can block the move.
- Commit and push submodule edits and changed Git LFS content first. Commit parent gitlink changes or avoid **Skip** on the destination. Stage LFS renames, copies and deletions. LFS files arrive as pointers and need Git LFS and a trusted endpoint. LFS inside submodules can't move.
- **No project** allows 10,000 entries and 50 MiB. Ignored files, `.env` variants and `node_modules` stay behind. Links, nested repositories, special files and incompatible names can block transfer.
- Subagent threads stay behind. If one resumes after a usage limit, its result goes to the moved thread. When that machine is off, T3 Code keeps trying for about a week and then says so in the copy left behind. Check the report for leftover work and `t3code/moved/…` branches. If limited by the link, open the destination and choose **Make it a normal thread** to lift those restrictions.

## Manage or revoke access

In **Settings → Sharing & access** filter to the intended host first. Changes can affect every displayed environment. Revoke unused links and each session for a lost device. **Sign out all other clients** also ends unused pairing links and incoming machine links.

Use `t3 pair --scope orchestration:read` to limit access. Repeat `--scope` for additional permissions. Re-pair to change them. **Account → T3 Connect → Deregister** or `t3 connect unlink` removes the host from Connect. Separately paired devices retain access.

For remote-only desktop use, disable **Settings → Environments → Local environment**.

## Guest links

Enable **Settings → Labs → Guest links** and T3 Connect on the online host. Choose **Share with guest** in the thread menu. The link works in one browser for 24 hours without sign-in.

**Guests see messages, files, reasoning and command output.** They can't browse the workspace or answer approvals. Review each proposed message and attachment before choosing **Send** (runs with the thread's permissions) or **Dismiss**. Choose **Stop sharing** in the thread or **Settings → Sharing & access → Shared threads** to revoke.

## Mobile notifications

Sign in to Connect on the phone and each host. Direct pairing alone doesn't deliver push alerts. Enable **Settings → Sharing & access → Publish agent activity** on each host (shares titles, models and status with the relay) and **Settings → Notifications → Device Notifications** on the phone.

While you use T3 Code on a computer, a finished turn waits up to two minutes before your phone alerts. Reading the thread on any device first skips the alert. Approvals, questions and failures always alert right away. To alert for finished turns right away too, turn off **Hold phone alerts while you're at your computer** in **Settings → General** on a computer or **Settings → Notifications** on the phone. It applies to every connected environment that publishes activity, and appears after you reconnect to one that just started publishing.

Ordinary alerts are muted in the foreground. Android needs Google Play services. Reopen after a force-stop and check system **Agent alerts**. Enable **Live Activity Updates** on iOS, **Agent Live Updates** on Android 16+ or **Ongoing Agent Activity** on older Android.
