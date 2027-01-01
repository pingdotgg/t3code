# Remote access

Drive CabriCode from your phone, browser, or another desktop app while your agents run on a host computer or server. On the host, [install and sign in to an agent](./install.md#providers). The host must stay awake and running while you work.

## CabriCode Cloud (recommended)

CabriCode Cloud is a server that you or your organization hosts. There is no public one: [set up your own](./self-hosting.md), then [point your apps at it](./self-hosting.md#point-your-apps-at-the-cloud). Without one, pair over [your local network or Tailscale](#pair-over-a-lan-or-private-network).

It links your host to your other devices without router port-forwarding. When a device can reach the host over your LAN or Tailscale, the desktop and mobile apps connect directly instead, which is faster and allows attachments up to 2 GB. This needs no setup. On Windows, allow CabriCode when Windows Firewall asks.

- **Desktop host**: Open **Settings → Sharing & access**, sign in, and turn on **CabriCode Cloud**. Closing the desktop app's last window stops its local server unless you turn on **Settings → Labs → Keep running in tray** on Windows or Linux; then CabriCode keeps running in the system tray until you choose **Quit** from the tray icon. Use the [background service](./background-service.md) for unattended access.
- **CLI / headless host**: As your normal user, run `cabricode up` (or `cabricode connect` / `cabricode up --connect --lan --yes` for non-interactive scripts) and complete the printed sign-in link on any device. Check status with `cabricode status [--json]`.
- **Other devices**: Sign in to the same account, in an app or at your cloud's address in a browser. Every environment on the account is added and connects by itself. If one fails, open [Details](./t3-connect-troubleshooting.md). To leave one out on a device, switch it off or remove it in **Settings → Environments**. A removed environment stays removed on that device until you add it again or sign out.

On Linux, **Keep running in tray** needs a desktop with a system tray. Without one, closing the window quits CabriCode.

While CabriCode is hidden in the tray, it can still notify you when a thread finishes or needs you. If notifications are off, choose **Turn on notifications** next to the setting.

### Add a machine without signing in on it

On the machine you want to add, run this command with the email address of your CabriCode Cloud account. Check the address carefully. Whoever owns it can approve the request and control this machine.

```sh
cabricode connect --for you@example.com
```

Save the code the command prints. You can close the terminal. In the CabriCode desktop app, click the CabriCode Cloud notification to review the request. The machine supplies its own name. Only select **Add machine** if the code matches the one you saved. The background service connects it automatically.

Closing the notification, selecting **Not now**, or rejecting a request mutes join notifications for this account on this desktop for 24 hours. Requests made during that time stay silent. To turn off these notifications, go to **Settings → General → Notifications → CabriCode Cloud join requests**.

To review pending requests on any signed-in device, open your account menu → **CabriCode Cloud**. Requests last up to 7 days and can expire earlier if the list fills up. If your request disappears before you approve it, run the command again and compare the new code.

Run `cabricode connect request status` to check progress or `cabricode connect request cancel` to withdraw the request. If setup fails after the machine uses your approval, run the command again and approve the new code.

### Name your environments

Environments use their machine's name. To rename one on every device, choose **Rename…** from its menu in **Settings → Environments**, run `cabricode environment name "Big Box"` on the host, or set `"environmentName"` in its `userdata/settings.json`. Connected devices show the new name right away.

### Approve new devices

By default, any device signed into your CabriCode Cloud account can connect. Turn on **Require approval for new devices** in **Settings → Sharing & access** on the host so new devices must present a short code (valid 10 minutes) that you approve from an existing device or via `cabricode auth connect-device approve <code>`. Revoke devices anytime in **Settings → Sharing & access** or `cabricode auth connect-device revoke <code>`.

### Give other people access

An owner or admin of your organization can let others in it use one machine. In the administration dashboard, open **Environments**, choose the machine, and add a grant for one person, everyone with a role, or a team:

- **Connect**: read the machine's threads.
- **Operate**: also run turns, terminals, and commands, and change files. Give it only to people you would let use the computer itself.
- **Admin**: also change the machine's settings and providers.

Each grant lasts until you revoke it, or for the **Duration** you pick. Your organization can set a maximum.

To share with the same people more than once, make a team in **Organizations → Teams**. Whoever you add to it later gets the team's machines too, and whoever you remove loses them.

Revoking a grant ends the sessions it gave on the machine, or as soon as it is online again. If your organization is suspended, none of its machines can be reached through the cloud until the suspension ends. Agents keep running, and LAN and Tailscale pairings keep working.

## Pair over a LAN or private network

No account required. Only use plain HTTP on a trusted network. **Keep pairing links and codes private.**

- **Desktop host**: Enable **Settings → Sharing & access → Network access** (restarts desktop) and create a one-time pairing link.
- **CLI host**: Run `cabricode up --lan` (background service) or `cabricode serve --lan` (foreground), then run `cabricode pair` to generate a QR code / pairing URL (`cabricode://pair` opens directly in the desktop app).
- **Phone**: Add an environment and choose **Scan QR code** or paste the link, then connect.
- **Your cloud's web app**: Requires an HTTPS endpoint (CabriCode Cloud or Tailscale HTTPS). For plain HTTP on a LAN, open the direct pairing URL in a local browser or pair from the desktop/mobile app. For custom CAs on Android, install the CA certificate in Android security settings.
- **Session lifetime**: Paired devices stay signed in while active; sessions unused for 30 days must re-pair. If you lose a link, [revoke it and any unknown sessions](#manage-or-revoke-access) before making another.

### Reach one machine several ways

A host can have multiple routes (LAN, Tailscale, VPN, public URL, SSH, CabriCode Cloud). CabriCode learns LAN and Tailscale routes from any host that has CabriCode Cloud or network access on. It reconnects over the route that worked last, then moves to a higher-priority route once that one is connected, so switching never interrupts your session. Reorder or add routes in **Settings → Environments** (**Add route**).

**Even with CabriCode Cloud, an automatic LAN route can use unencrypted HTTP.** On untrusted networks, turn off **Network access** in the desktop app or [bind the background service to loopback](./background-service.md#local-network-access).

Routes CabriCode finds for a machine you added through CabriCode Cloud still sign in through CabriCode Cloud, so they stop working within an hour if CabriCode Cloud is unreachable. To make one independent, choose **Pair directly** on that route while you are connected through CabriCode Cloud. The button appears only when the machine runs a CabriCode version that supports it; update the machine if you don't see it. The host then lists this device under **Sharing & access** like any paired device, and you can revoke it there. Signing out of CabriCode Cloud, or switching accounts, removes these routes from the device.

### Tailscale HTTPS

Join both devices to a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled (on Linux, grant [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)).

- **Desktop**: Enable **Settings → Sharing & access → Tailscale HTTPS**. In WSL-only mode, sign in to Tailscale on Windows and keep WSL localhost forwarding enabled.
- **CLI**: Run `cabricode serve --tailscale-serve` or `cabricode pair --tailscale` (use `--tailscale-serve-port` if 443 is taken; remove with `tailscale serve --https=443 --set-path=/ off`).

### Balance new threads across machines

On web and desktop with 2+ connected machines, enable **Settings → Environments → Load balancing** (per client) to auto-select a host for new threads in shared projects. Set each machine to **Prefer**, **Normal**, **Less often**, or **Manual only**.

### Machines that are often offline

CabriCode learns which machines stay online. A machine that is online less than 22 hours on most days, such as a laptop, counts as often offline after two days of use. While another machine is connected or connecting, mobile loads without waiting for it and does not report it as failing to connect. Load balancing picks it only when no other machine can take the thread, also while it is online. There is no setting.

## Desktop-managed SSH

In the desktop app, open **Settings → Environments → Add environment → SSH** and enter a host or SSH alias (e.g. `user@example.com`). CabriCode downloads its runtime to `~/.cabricode/runtime` on the Linux (x64 or arm64) or Apple Silicon macOS host, starts or reuses a server, and manages port forwarding automatically.

- The host downloads the runtime with `curl` or `wget`, and unpacks it with `tar`. Without internet, install the exact `cabricode` version it asks for on the host's `PATH` first, or use a matching release it has already downloaded.
- Provider CLIs must be on a non-interactive login shell's `PATH` (check with `ssh user@example.com 'sh -lc "command -v claude codex"'`).
- For 2FA/Duo hosts on macOS/Linux, enable SSH `ControlMaster` in `~/.ssh/config` and open a terminal SSH session first.
- Revoke unused SSH sessions in **Settings → Sharing & access** or `cabricode auth session revoke <id>`.
- If you open the CabriCode app on the host itself while a server started over SSH uses the host's default CabriCode home, the app stops that server and uses the home, and the SSH environment reconnects to the app's server. This interrupts work running on that server. A server from a newer CabriCode version is left running, and the app explains how to stop it.

## Browser on a remote environment

Browser tabs belong to the host environment so you and your agents share them from any device.

- **Streaming & local loading**: Web and mobile stream tabs from the host. In the desktop app, tabs you open for a remote environment load locally while routing `localhost` requests to the host over the **preview tunnel** (so element picker and annotations work locally).
- **Port forwarding (desktop)**: Forward any remote host port to your local `localhost` via the thread's **Servers** list or **Forwarded ports** in the command palette (`Cmd/Ctrl-click` forwards and opens in your browser).
- **Open on this device (mobile)**: Tap **Open on this device** on a streamed `localhost` tab or long-press a `localhost` link in chat for native touch scrolling.
- **Disable preview tunnel**: Turn off **Settings → Sharing & access → Preview tunnel** on the host (or via [managed policy](./managed-policy.md#other-capabilities)) to disable port forwarding and **Open on this device** (streamed tabs continue working).
- **Take control**: Click **Take control** before typing into an agent's tab, and release control when done.
- **Local servers**: CabriCode lists listening ports from your terminals and agents as `http://localhost:<port>` (set a script's **Preview URL** for HTTPS or subpaths). Disable discovery with `T3CODE_PORT_DISCOVERY=0`.

### Browser host setup

The first server browser tab downloads ~120 MB headless Chromium (shared with [HTML renders](./html-renders.md)). On Ubuntu 23.10+ or minimal Linux containers, run the one-time setup command on the host:

```sh
sudo cabricode browser setup
```

This installs an AppArmor profile for Chrome's sandbox plus missing libraries and fonts. Never run the CabriCode server as root (Chrome's sandbox rejects root); if sandboxing is impossible on your host, set `T3CODE_SERVER_BROWSER_SANDBOX=0` in the server environment and restart.

## Link another environment

Link two CabriCode machines so agents on one can launch, message, delegate to, and manage threads on the other.

1. On the source machine, open **Settings → Environments → Linked environments → Link** (or drag from one machine's `+` to another on the Environments map, or run `cabricode environment link <address> --pairing-code <code> --access <mode>`). Use **Link several…** or `--from <file>` for batch linking. Update both machines first: older versions refuse links unless **Settings → Labs → Linked environments** is on (or `"linkedEnvironmentsEnabled": true` in `userdata/settings.json`).
2. Links are one-way (tick **Also link … back** for two-way) and do not chain. Links expire after 30 days of inactivity and can be revoked in **Settings → Sharing & access** or **Forget**.

- **Access boundary**: Agents never get more permissions on the target than the link's access level or their own thread mode. Below Full access, linked agents can only modify threads they started and skip project setup scripts.
- **Encryption**: Prefer HTTPS or Tailscale. For a private LAN IP over plain HTTP, put the exact IP in `NO_PROXY` to keep credentials out of proxies. An encrypted link won't fall back to plain HTTP.
- **Delegation**: Agents can target a linked machine with `delegate_task`, or ask you to link an unlinked machine via an in-thread approval card.

### Read a linked machine's threads

Open a delegated task or thread link on a linked machine to follow it live (read-only) in the right panel without pairing your client directly. Click **Connect to interact** to pair and take action (one-click if the link has Full access and you can manage access). Files, images, and HTML renders stay on the remote machine until you connect directly.

### Continue a thread on another machine

A thread can move to a linked machine with its conversation and its code: commits you have not pushed, uncommitted edits and new files. Choose **Continue on another machine** from the thread's menu or the command palette (the thread's long-press menu on mobile), then pick the machine. The thread has to be idle.

You can also tell the agent to move it, for example "I need to wrap up, move this to my VPS". The agent can only ask: a card in the thread lets you pick the machine and confirm, or decline. Once you accept, the agent finishes its reply, then the thread moves and picks up where it said it would. Sending a message before then cancels the move.

If you choose a machine this app is connected to and it still needs a link, you can set up that link from the move card. If the project is missing, choose **Add project and move** to clone it on the destination as part of the move.

A **No project** thread continues in its own new folder under **No project** on the other machine. Update CabriCode on both machines first. The folder can contain up to 10,000 files and folders and must fit in a 50 MiB transfer. Files excluded by `.gitignore`, `.env` files and their variants, and `node_modules` stay behind. The move stops if the folder contains links, special files, nested Git repositories, or names with colons or backslashes. If the other machine treats two names as the same file, the move also stops. In both cases the original thread stays active.

A Git checkout continues in a new worktree of the project with the same repository. After either kind of move, the copy here becomes read-only with a way to open it there.

If the thread's branch is already checked out on the other machine, that checkout is left alone and the new worktree starts without a branch, on the thread's commit. Scheduled tasks that send to the thread stay on this machine and turn off the next time they run, so create them again on the other machine. Ignored files such as `.env` stay behind, and a move larger than 50 MB asks you to push the branch first. A long conversation arrives with its most recent messages. Submodules are checked out on the other machine from their remotes according to its worktree submodule setting (a move with uncommitted submodule or parent gitlink changes is refused if that setting is **Skip**—commit the parent gitlink change or choose another submodule setting on the other machine), so commit and push any changes inside a submodule first; run `git submodule init -- <path>` there if you later run Git submodule commands in the moved worktree.

If the other machine's branch is not checked out there and has commits this one lacks, the move is refused and nothing changes on either side. Outside **No project**, the thread's folder must be a Git repository with at least one commit.

Update CabriCode on both machines before moving a thread with Git LFS files or subagent branches. Stage any renames, copies or deletions of LFS files before moving. Commit and push new or changed LFS content first. LFS files inside a submodule cannot move.

Git LFS files arrive as pointers. To download their contents, the other machine needs Git LFS installed and a trusted LFS endpoint. If the agent cannot verify the endpoint, it will ask you to confirm it before downloading.

Let subagents finish or stop them before moving. Their threads stay on the original machine. The conversation brings their tasks and last reports, with shorter summaries for older tasks when space is limited.

If a subagent’s separate checkout has only pushed commits that the thread’s branch lacks, the report gives the remote commit. Unpushed work travels as a branch named `t3code/moved/…`. Its last commit includes any uncommitted changes. If the staged version differed, the preceding commit preserves it. These branches travel with the thread on later moves. The report lists work left behind, for example when a checkout contains unpushed LFS files or the bundle would exceed 50 MB.

If the other machine has one of these subagent branches checked out at a different commit, the move is refused. Switch that worktree to another branch before you try again.

Over a link with less than full access, the thread arrives limited the way that link's delegated work is: it runs at most in the link's mode, and its agent cannot change your other threads there or use that machine's links. Moving it from an app that is also connected to the other machine lifts this. Otherwise open the thread there and choose **Make it a normal thread**.

## Manage or revoke access

Manage pairing links and active client sessions in **Settings → Sharing & access** or via `cabricode auth --help`.

The page covers every environment at once. It lists each client once, with when it last connected to each environment, followed by the pairing links still open. Pick one environment at the top on web and desktop, or in the filter on mobile, to see only that one; on web and desktop this also shows what belongs to that computer, such as network access and its MCP address.

The switches below, such as **Require approval** and the managed tunnel, change every environment shown that allows it. A switch is off and says "Mixed" while environments differ; turning it on turns it on everywhere. Most phones can turn a tunnel off but not on again, so the app asks first.

Open a device to revoke it on every environment shown that lists it and that you can manage. **Sign out all other clients** signs out every client except this one, ends unused pairing links, and breaks the links other machines have to these environments. The app names any environment where a client may still have access, so you can try again there. Clients that only look alike stay separate sessions, because CabriCode can't tell whether they are the same device. If a device you revoke is also listed as a separate client, revoke that one too.

- **Scoped tokens**: Pass `--scope <scope>` (repeatable) to `cabricode pair`, `cabricode auth pairing create`, or `cabricode auth session issue` to restrict permissions (e.g. `orchestration:read`, `source-control:write`, `filesystem:read`, `filesystem:write`, `terminal:operate`, `relay:configure`). Re-pair with a fresh link to change an existing client's scopes.
- **Deregister from CabriCode Cloud**: Open your account menu → **CabriCode Cloud → Deregister** (or `cabricode connect unlink` / `cabricode connect logout` on CLI hosts). Separately paired devices keep their access.
- Treat pairing URLs and codes as passwords—never paste them into logs or screenshots.

## Guest links

Share one thread with someone who has no account. They follow it live in their browser, and each message they send waits for your approval.

1. On the host, turn on **Settings → Labs → Guest links** and CabriCode Cloud, and keep the host online.
2. Choose **Share with guest** in the thread menu and send the link to one person. It works in one browser for up to 24 hours without sign-in.
3. Review each message and attachment the guest sends before choosing **Send** (it runs with the thread's permissions) or **Dismiss**.

**Guests see messages, files, reasoning and command output.** They can't browse the workspace or answer approvals. To revoke a link, choose **Stop sharing** in the thread or under **Settings → Sharing & access → Shared threads**. Your organization can [limit guest links](./self-hosting.md#5-invite-your-team) or turn them off.

## Mobile notifications

CabriCode Cloud doesn't send push notifications, so your phone gets no alerts or Live Activity updates from it while the app is closed. Open the app to see which threads need you.

## Desktop app as a remote only

Switch off **Settings → Environments → Local environment** in the desktop app to run with no local server, WSL backend, or incoming connections while continuing to drive remote hosts (if a local background service uses the same CabriCode home, **Open in** still works locally).

## Troubleshooting

See [CabriCode Cloud troubleshooting](./t3-connect-troubleshooting.md) for step-by-step connection diagnostics, and [Outside agents](./outside-agents.md) for MCP connections.
