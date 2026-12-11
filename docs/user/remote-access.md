# Remote access

Drive T3 Code from your phone, browser (`app.t3.codes`), or another desktop app while your agents run on a host computer or server. The host must stay awake and running while you work.

## T3 Connect (recommended)

T3 Connect links your host to your other devices without router port-forwarding.

- **Desktop host**: Open **Settings → Sharing & access**, sign in, and turn on **T3 Connect** (note: closing the desktop app's last window stops its local server—use the [background service](./background-service.md) for unattended access).
- **CLI / headless host**: Run `t3 up` (or `t3 connect` / `t3 up --connect --lan --yes` for non-interactive scripts) and complete the printed sign-in link on any device. Check status with `t3 status [--json]`.
- **Other devices**: Sign in to the same T3 Connect account. Every environment on the account is added and connects by itself. To leave one out on a device, switch it off or remove it in **Settings → Environments**. A removed environment stays removed on that device until you add it again or sign out.

### Add a machine without signing in on it

On the machine you want to add, run this command with a verified email address on your T3 account. Check the address carefully. Whoever owns it can approve the request and control this machine.

```sh
t3 connect --for you@example.com
```

Save the code the command prints. You can close the terminal. Within 7 days, open your account menu → **T3 Connect** on a signed-in device. Check that the code matches before you approve the machine. The background service connects it automatically.

Run `t3 connect request status` to check progress or `t3 connect request cancel` to withdraw the request. If setup fails after the machine uses your approval, run the command again and approve the new code.

### Name your environments

Environments use their machine's name. To rename one on every device, choose **Rename…** from its menu in **Settings → Environments**, run `t3 environment name "Big Box"` on the host, or set `"environmentName"` in its `userdata/settings.json`. Connected devices show the new name right away.

### Approve new devices

By default, any device signed into your T3 Connect account can connect. Turn on **Require approval for new devices** in **Settings → Sharing & access** on the host so new devices must present a short code (valid 10 minutes) that you approve from an existing device or via `t3 auth connect-device approve <code>`. Revoke devices anytime in **Settings → Sharing & access** or `t3 auth connect-device revoke <code>`.

### More machines with T3 Chat

Free T3 Connect accounts can link up to **3 host machines** (phones and browsers don't count). Link a paid T3 Chat account from your account menu → **T3 Chat → Link T3 Chat** to raise the limit to **10** (Pro) or **100** (Premier).

## Pair over a LAN or private network

- **Desktop host**: Enable **Settings → Sharing & access → Network access** (restarts desktop) and create a one-time pairing link.
- **CLI host**: Run `t3 up --lan` (background service) or `t3 serve --lan` (foreground), then run `t3 pair` to generate a QR code / pairing URL (`t3code://pair` opens directly in the desktop app). If Tailscale HTTPS is also on, use `t3 pair --no-tailscale` for the LAN address.
- **Hosted web app (`app.t3.codes`)**: Requires an HTTPS endpoint (T3 Connect or Tailscale HTTPS). For plain HTTP on a LAN, open the direct pairing URL in a local browser or pair from the desktop/mobile app. For custom CAs on Android, install the CA certificate in Android security settings.
- **Session lifetime**: Paired devices stay signed in while active; sessions unused for 30 days must re-pair.

### Reach one machine several ways

A host can have multiple routes (LAN, Tailscale, VPN, public URL, SSH, T3 Connect). T3 Code learns available LAN and Tailscale routes, connects over the fastest working route, and switches back to higher-priority routes when you return home. On Android, connections follow the saved order. For example, placing LAN and Tailscale above T3 Connect gives both direct routes time to respond before the app tries the relay. Reorder or add routes in **Settings → Environments** (**Add route**).

Routes T3 Code finds for a machine you added through T3 Connect still sign in through T3 Connect, so they stop working if T3 Connect is unreachable. Before you turn off the T3 Connect tunnel, choose **Pair directly** on the Tailscale route on each device you want to keep connected. The button appears only when the machine runs a T3 Code version that supports it; update the machine if you don't see it. The host then lists this device under **Sharing & access** like any paired device, and you can revoke it there. Signing out of T3 Connect, or switching accounts, removes these routes from the device.

### Tailscale HTTPS

You can pair over Tailscale without a T3 account or LAN access. Connect both devices to the same tailnet. Enable [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) for that tailnet.

**Desktop host**

1. Open **Settings → Sharing & access** and turn on **Tailscale HTTPS**. Leave **Network access** off if you only want Tailscale.
2. Select **Restart and enable**. T3 Code returns to this page after the restart.
3. Select **Pair device**, choose the permissions, and select **Show QR code**. Scan the code with T3 Code on the other device, or copy the link and open it there.

In WSL-only mode, sign in to Tailscale on Windows and keep WSL localhost forwarding enabled.

**Connect several desktops to each other**

1. Turn on **Tailscale HTTPS** on all the computers first. Use the same Tailscale account on each.
2. On one computer, choose **Find computers** beside **Tailscale HTTPS**. Check the machine names, then choose **Connect all**. Leave the window open.
3. Repeat on the other computers within 5 minutes. Each pair connects as soon as both sides approve. With three computers, approve once on each and each desktop saves the other two.

Both sides get standard access, including files and terminal commands. To remove a computer’s access, revoke its session under **Sharing & access → Authorized clients** on the host. Each direction is separate. Agents still need [linked environments](#link-another-environment) to work across machines.

Discovery checks your own online, untagged devices on the same tailnet. It checks HTTPS on ports 443, 8443 and the port this desktop uses. Use **Pair device** for other ports, shared or tagged computers, a single phone connection, one-way access, or different permissions.

**Pair a phone with several computers**

1. On a desktop that already connects to the other computers, open **Settings → Sharing & access → Tailscale HTTPS → Pair phone with all**.
2. On your phone, join the same tailnet. In T3 Code, open **Add environment**, scan the QR code, check the addresses and tap **Connect all**.
3. Compare the codes on the two screens. If they match, select **Approve phone** on the desktop within 5 minutes. If they differ, cancel and start again.

The list includes up to eight online computers that have Tailscale HTTPS ready and let this desktop grant standard access. A computer in WSL-only mode cannot join a batch from another desktop, because its Windows desktop manages Tailscale HTTPS. Start the batch on that Windows desktop or pair it separately. If an older connection to a computer is missing, pair that computer again or use **Pair device**. If the phone already knows a computer at a different address, it normally learns the HTTPS address from that computer. If it does not, use **Add route** on that saved computer. The phone can read and change files, run terminal commands and pair devices. To remove access, revoke the phone under **Authorized clients** on each computer. Use **Pair device** for a different set of permissions.

**CLI host**

Run `t3 up --tailscale` on the host. Scan the QR code or open the one-time link on the other device. Run `t3 pair` for each additional device. Scripts and runs with `--yes` skip the QR code.

- Run `t3 status` to see the HTTPS address or what needs attention. The first certificate can take a moment. The host must be able to reach its own MagicDNS name. If it does not use [Tailscale DNS settings](https://tailscale.com/docs/features/client/manage-preferences), you can enable them with `tailscale set --accept-dns=true`.
- Use a dedicated HTTPS port. If another app uses port 443, run `t3 up --tailscale --tailscale-serve-port 8443`. On desktop, set the port under **Advanced**.
- If Linux denies access to Tailscale Serve, run `sudo tailscale set --operator=$USER` as the user who runs T3 Code. This [grants that user control of Tailscale](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission). T3 Code retries automatically.
- To stop sharing over Tailscale HTTPS, run `t3 up --no-tailscale` or turn off **Tailscale HTTPS** on the desktop host. If Tailscale is offline, start it and retry so T3 Code can verify that the route is gone. Other routes and paired devices keep their settings.
- If you changed Tailscale profiles, T3 Code can turn off sharing on the current profile and keep the old route’s local port reserved. To finish cleanup, switch back to the old profile and restart T3 Code or run `t3 up --no-tailscale` again.

For a foreground server, run `t3 serve --tailscale-serve`. On a server that does not manage Tailscale, `t3 pair --tailscale` creates a persistent Serve route. Remove that route with `tailscale serve --https=443 --set-path=/ off`, using the port you chose.

### Balance new threads across machines

On web and desktop with 2+ connected machines, enable **Settings → Environments → Load balancing** (per client) to auto-select a host for new threads in shared projects. Set each machine to **Prefer**, **Normal**, **Less often**, or **Manual only**.

### Machines that are often offline

T3 Code learns which machines stay online. A machine that is online less than 22 hours on most days, such as a laptop, counts as often offline after two days of use. While another machine is connected or connecting, mobile loads without waiting for it and does not report it as failing to connect. Load balancing picks it only when no other machine can take the thread, also while it is online. There is no setting.

## Desktop-managed SSH

In the desktop app, open **Settings → Environments → Add environment → SSH** and enter a host or SSH alias (e.g. `user@example.com`). T3 Code downloads its runtime to `~/.t3/runtime` on the Linux or Apple Silicon macOS host, starts or reuses a server, and manages port forwarding automatically.

- Provider CLIs must be on a non-interactive login shell's `PATH` (check with `ssh user@example.com 'sh -lc "command -v claude codex"'`).
- For 2FA/Duo hosts on macOS/Linux, enable SSH `ControlMaster` in `~/.ssh/config` and open a terminal SSH session first.
- Revoke unused SSH sessions in **Settings → Sharing & access** or `t3 auth session revoke <id>`.
- If you open the T3 Code app on the host itself while a server started over SSH uses the host's default T3 home, the app stops that server and uses the home, and the SSH environment reconnects to the app's server. This interrupts work running on that server. A server from a newer T3 Code version is left running, and the app explains how to stop it.

## Browser on a remote environment

Browser tabs belong to the host environment so you and your agents share them from any device.

- **Streaming & local loading**: Web and mobile stream tabs from the host. In the desktop app, tabs you open for a remote environment load locally while routing `localhost` requests to the host over the **preview tunnel** (so element picker and annotations work locally).
- **Port forwarding (desktop)**: Forward any remote host port to your local `localhost` via the thread's **Servers** list or **Forwarded ports** in the command palette (`Cmd/Ctrl-click` forwards and opens in your browser).
- **Open on this device (mobile)**: Tap **Open on this device** on a streamed `localhost` tab or long-press a `localhost` link in chat for native touch scrolling.
- **Disable preview tunnel**: Turn off **Settings → Sharing & access → Preview tunnel** on the host (or via [managed policy](./managed-policy.md#other-capabilities)) to disable port forwarding and **Open on this device** (streamed tabs continue working).
- **Take control**: Click **Take control** before typing into an agent's tab, and release control when done.
- **Local servers**: T3 Code lists listening ports from your terminals and agents as `http://localhost:<port>` (set a script's **Preview URL** for HTTPS or subpaths). Disable discovery with `T3CODE_PORT_DISCOVERY=0`.

### Browser host setup

The first server browser tab downloads ~120 MB headless Chromium (shared with [HTML renders](./html-renders.md)). On Ubuntu 23.10+ or minimal Linux containers, run the one-time setup command on the host:

```sh
sudo t3 browser setup
```

This installs an AppArmor profile for Chrome's sandbox plus missing libraries and fonts. Never run the T3 server as root (Chrome's sandbox rejects root); if sandboxing is impossible on your host, set `T3CODE_SERVER_BROWSER_SANDBOX=0` in the server environment and restart.

## Link another environment

Link two T3 Code machines so agents on one can launch, message, delegate to, and manage threads on the other.

1. On the source machine, open **Settings → Environments → Linked environments → Link** (or drag from one machine's `+` to another on the Environments map, or run `t3 environment link <address> --pairing-code <code> --access <mode>`). Use **Link several…** or `--from <file>` for batch linking. Update both machines first: older versions refuse links unless **Settings → Labs → Linked environments** is on (or `"linkedEnvironmentsEnabled": true` in `userdata/settings.json`).
2. Links are one-way (tick **Also link … back** for two-way) and do not chain. Links expire after 30 days of inactivity and can be revoked in **Settings → Sharing & access** or **Forget**.

- **Access boundary**: Agents never get more permissions on the target than the link's access level or their own thread mode. Below Full access, linked agents can only modify threads they started and skip project setup scripts.
- **Delegation**: Agents can target a linked machine with `delegate_task`, or ask you to link an unlinked machine via an in-thread approval card.

### Read a linked machine's threads

Open a delegated task or thread link on a linked machine to follow it live (read-only) in the right panel without pairing your client directly. Click **Connect to interact** to pair and take action (one-click if the link has Full access and you can manage access). Files, images, and HTML renders stay on the remote machine until you connect directly.

### Continue a thread on another machine

A thread can move to a linked machine with its conversation and its code: commits you have not pushed, uncommitted edits and new files. Choose **Continue on another machine** from the thread's menu or the command palette (the thread's long-press menu on mobile), then pick the machine. The thread has to be idle.

You can also tell the agent to move it, for example "I need to wrap up, move this to my VPS". The agent can only ask: a card in the thread lets you pick the machine and confirm, or decline. Once you accept, the agent finishes its reply, then the thread moves and picks up where it said it would. Sending a message before then cancels the move.

If you choose a machine this app is connected to and it still needs a link, you can set up that link from the move card. If the project is missing, choose **Add project and move** to clone it on the destination as part of the move.

The thread continues there in a new worktree of the project with the same repository, and the copy here becomes read-only with a way to open it there. Scheduled tasks that send to the thread stay on this machine and turn off the next time they run, so create them again on the other machine. Ignored files such as `.env` stay behind, and a move larger than 50 MB asks you to push the branch first. A long conversation arrives with its most recent messages. Submodules are checked out on the other machine from their remotes according to its worktree submodule setting (a move with uncommitted submodule or parent gitlink changes is refused if that setting is **Skip**—commit the parent gitlink change or choose another submodule setting on the other machine), so commit and push any changes inside a submodule first; run `git submodule init -- <path>` there if you later run Git submodule commands in the moved worktree.

If the other machine's branch has commits this one lacks, the move is refused and nothing changes on either side. A thread whose folder is not a Git repository with at least one commit cannot move.

Update T3 Code on both machines before moving a thread with Git LFS files or subagent branches. Stage any renames, copies or deletions of LFS files before moving. Commit and push new or changed LFS content first. LFS files inside a submodule cannot move.

Git LFS files arrive as pointers. To download their contents, the other machine needs Git LFS installed and a trusted LFS endpoint. If the agent cannot verify the endpoint, it will ask you to confirm it before downloading.

Let subagents finish or stop them before moving. Their threads stay on the original machine. The conversation brings their tasks and last reports, with shorter summaries for older tasks when space is limited.

If a subagent’s separate checkout has only pushed commits that the thread’s branch lacks, the report gives the remote commit. Unpushed work travels as a branch named `t3code/moved/…`. Its last commit includes any uncommitted changes. If the staged version differed, the preceding commit preserves it. These branches travel with the thread on later moves. The report lists work left behind, for example when a checkout contains unpushed LFS files or the bundle would exceed 50 MB.

Over a link with less than full access, the thread arrives limited the way that link's delegated work is: it runs at most in the link's mode, and its agent cannot change your other threads there or use that machine's links. Moving it from an app that is also connected to the other machine lifts this. Otherwise open the thread there and choose **Make it a normal thread**.

## Manage or revoke access

Manage pairing links and active client sessions in **Settings → Sharing & access** or via `t3 auth --help`.

- **Scoped tokens**: Pass `--scope <scope>` (repeatable) to `t3 pair`, `t3 auth pairing create`, or `t3 auth session issue` to restrict permissions (e.g. `orchestration:read`, `source-control:write`, `filesystem:read`, `filesystem:write`, `terminal:operate`, `relay:configure`). Re-pair with a fresh link to change an existing client's scopes.
- **Deregister from T3 Connect**: Open your account menu → **T3 Connect → Deregister** (or `t3 connect unlink` / `t3 connect logout` on CLI hosts). Idle tunnels are automatically cleaned up after 5–10 minutes offline and recreated on reconnect (hosts on older versions offline for 7+ days need an update first).
- Treat pairing URLs and codes as passwords—never paste them into logs or screenshots.

## Desktop app as a remote only

Switch off **Settings → Environments → Local environment** in the desktop app to run with no local server, WSL backend, or incoming connections while continuing to drive remote hosts (if a local background service uses the same T3 home, **Open in** still works locally).

## Troubleshooting

See [T3 Connect troubleshooting](./t3-connect-troubleshooting.md) for step-by-step connection diagnostics, and [Outside agents](./outside-agents.md) for MCP connections.
