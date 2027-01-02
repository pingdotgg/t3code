# Remote access

Drive AgentVela from your phone, browser, or another desktop app while your agents run on a host computer or server. The host must stay awake and running while you work.

## AgentVela Connect (recommended)

AgentVela Connect runs on your own [`agent-vela-relay`](../operations/02_connect-setup.md) server and links your host to your other devices without router port forwarding or third-party cloud accounts.

- **Desktop host**: Open **Settings → Sharing & access**, enter your AgentVela Connect server URL (such as `https://relay.example.com`), sign in, and turn on AgentVela Connect for that environment (note: closing the desktop app's last window stops its local server unless you turn on **Settings → Labs → Keep running in tray** on Windows or Linux; then AgentVela keeps running in the system tray until you choose **Quit** from the tray icon. Use the [background service](./background-service.md) for unattended access).
- **CLI / headless host**: Run `agentvela up` and choose AgentVela Connect (or `agentvela up --relay` non-interactively; `agentvela relay link --url <relay-url> --token <enroll-token>` links headlessly with a one-time enrollment token minted in Web or Desktop Settings). Check status with `agentvela relay status` or `agentvela status [--json]`.
- **Other devices**: Configure the same server URL, sign in to the same AgentVela Connect account, and pick the environment. In a hosted web UI served by `agent-vela-relay`, signing in lists compatible machines linked to your account automatically.

On Linux, **Keep running in tray** needs a desktop with a system tray. Without one, closing the window quits AgentVela.

While AgentVela is hidden in the tray, it can still notify you when a thread finishes or needs you. If notifications are off, choose **Turn on notifications** next to the setting.

### Approve new devices

By default, any device signed in to your AgentVela Connect account can connect. Turn on **Require approval for new devices** in **Settings → Sharing & access** on the host so new devices must present a short code (valid 10 minutes) that you approve from an existing device or via `agentvela auth connect-device approve <code>`. Revoke devices in **Settings → Sharing & access** or with `agentvela auth connect-device revoke <code>`.

## Pair over a LAN or private network

- **Desktop host**: Enable **Settings → Sharing & access → Network access** (restarts desktop) and create a one-time pairing link.
- **CLI host**: Run `agentvela up --lan` (background service) or `agentvela serve --lan` (foreground), then run `agentvela pair` to generate a QR code / pairing URL (`agentvela://pair` opens directly in the desktop app).
- **Hosted web UI**: When `serve_web_ui = true` on `agent-vela-relay`, your AgentVela Connect server URL serves the web client over HTTPS. Any hosted web client requires an HTTPS endpoint (AgentVela Connect or Tailscale HTTPS). For plain HTTP on a LAN, open the direct pairing URL in a local browser or pair from the desktop/mobile app. For custom CAs on Android, install the CA certificate in Android security settings.
- **Session lifetime**: Paired devices stay signed in while active; sessions unused for 30 days must re-pair.

### Reach one machine several ways

A host can have multiple routes (LAN, Tailscale, VPN, public URL, SSH, AgentVela Connect). AgentVela automatically learns LAN and Tailscale routes when network access is enabled, connects over the fastest working route, and switches back to higher-priority routes when you return home. Reorder or add routes in **Settings → Environments** (**Add route**).

### Tailscale HTTPS

Join both devices to a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled (on Linux, grant [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)).

- **Desktop**: Enable **Settings → Sharing & access → Tailscale HTTPS**. In WSL-only mode, sign in to Tailscale on Windows and keep WSL localhost forwarding enabled.
- **CLI**: Run `agentvela serve --tailscale-serve` or `agentvela pair --tailscale` (use `--tailscale-serve-port` if 443 is taken; remove with `tailscale serve --https=443 --set-path=/ off`).

### Balance new threads across machines

On web and desktop with 2+ connected machines, enable **Settings → Environments → Load balancing** (per client) to auto-select a host for new threads in shared projects. Set each machine to **Prefer**, **Normal**, **Less often**, or **Manual only**.

## Desktop-managed SSH

In the desktop app, open **Settings → Environments → Add environment → SSH** and enter a host or SSH alias (e.g. `user@example.com` or `user@example.com:2222`). Expand **SSH options** to pass an explicit private key (`IdentityFile`) or OpenSSH certificate (`CertificateFile`), and edit saved SSH routes anytime under **Settings → Environments**. AgentVela downloads its runtime to `~/.agentvela/runtime` on the Linux or Apple Silicon macOS host, starts or reuses a server, and manages port forwarding automatically.

- Provider CLIs must be on a non-interactive login shell's `PATH` (check with `ssh user@example.com 'sh -lc "command -v claude codex"'`).
- For 2FA/Duo hosts on macOS/Linux, enable SSH `ControlMaster` in `~/.ssh/config` and open a terminal SSH session first.
- Revoke unused SSH sessions in **Settings → Sharing & access** or `agentvela auth session revoke <id>`.
- If you open the AgentVela desktop app on the host itself while a server started over SSH uses the host's default home, the app stops that server and uses the home, and the SSH environment reconnects to the app's server. This interrupts work running on that server. A server from a newer AgentVela version is left running, and the app explains how to stop it.

## Browser on a remote environment

Browser tabs belong to the host environment so you and your agents share them from any device.

- **Streaming & local loading**: Web and mobile stream tabs from the host. In the desktop app, tabs you open for a remote environment load locally while routing `localhost` requests to the host over the **preview tunnel** (so element picker and annotations work locally).
- **Port forwarding (desktop)**: Forward any remote host port to your local `localhost` via the thread's **Servers** list or **Forwarded ports** in the command palette (`Cmd/Ctrl-click` forwards and opens in your browser).
- **Open on this device (mobile)**: Tap **Open on this device** on a streamed `localhost` tab or long-press a `localhost` link in chat for native touch scrolling.
- **Disable preview tunnel**: Turn off **Settings → Sharing & access → Preview tunnel** on the host (or via [managed policy](./managed-policy.md#other-capabilities)) to disable port forwarding and **Open on this device** (streamed tabs continue working).
- **Take control**: Click **Take control** before typing into an agent's tab, and release control when done.
- **Local servers**: AgentVela lists listening ports from your terminals and agents as `http://localhost:<port>` (set a script's **Preview URL** for HTTPS or subpaths). Disable discovery with `T3CODE_PORT_DISCOVERY=0`.

### Browser host setup

The first server browser tab downloads ~120 MB headless Chromium (shared with [HTML renders](./html-renders.md)). On Ubuntu 23.10+ or minimal Linux containers, run the one-time setup command on the host:

```sh
sudo agentvela browser setup
```

This installs an AppArmor profile for Chrome's sandbox plus missing libraries and fonts. Never run the AgentVela server as root (Chrome's sandbox rejects root); if sandboxing is impossible on your host, set `T3CODE_SERVER_BROWSER_SANDBOX=0` in the server environment and restart.

## Link another environment

Link two AgentVela machines so agents on one can launch, message, delegate to, and manage threads on the other.

1. On the source machine, open **Settings → Environments → Linked environments → Link** (or drag from one machine's `+` to another on the Environments map, or run `agentvela environment link <address> --pairing-code <code> --access <mode>`). Use **Link several…** or `--from <file>` for batch linking. Update both machines first: older versions refuse links unless **Settings → Labs → Linked environments** is on (or `"linkedEnvironmentsEnabled": true` in `userdata/settings.json`).
2. Links are one-way (tick **Also link … back** for two-way) and do not chain. Links expire after 30 days of inactivity and can be revoked in **Settings → Sharing & access** or **Forget**.

- **Access boundary**: Agents never get more permissions on the target than the link's access level or their own thread mode. Below Full access, linked agents can only modify threads they started and skip project setup scripts.
- **Delegation**: Agents can target a linked machine with `delegate_task`, or ask you to link an unlinked machine via an in-thread approval card.

### Read a linked machine's threads

Open a delegated task or thread link on a linked machine to follow it live (read-only) in the right panel without pairing your client directly. Click **Connect to interact** to pair and take action (one-click if the link has Full access and you can manage access). Files, images, and HTML renders stay on the remote machine until you connect directly.

## Manage or revoke access

Manage pairing links and active client sessions in **Settings → Sharing & access** or via `agentvela auth --help`.

- **Scoped tokens**: Pass `--scope <scope>` (repeatable) to `agentvela pair`, `agentvela auth pairing create`, or `agentvela auth session issue` to restrict permissions (e.g. `orchestration:read`, `source-control:write`, `filesystem:read`, `filesystem:write`, `terminal:operate`, `relay:configure`). Re-pair with a fresh link to change an existing client's scopes.
- **Remove a host from AgentVela Connect**: Turn off AgentVela Connect in **Settings → Sharing & access** on the host, or run `agentvela relay unlink` (and `agentvela relay logout` to clear the saved AgentVela Connect login).
- Treat pairing URLs and codes as passwords—never paste them into logs or screenshots.

## Desktop app as a remote only

Switch off **Settings → Environments → Local environment** in the desktop app to run with no local server, WSL backend, or incoming connections while continuing to drive remote hosts (if a local background service uses the same home state directory (`~/.agentvela`), **Open in** still works locally).

## Troubleshooting

See [AgentVela Connect troubleshooting](./t3-connect-troubleshooting.md) for step-by-step connection diagnostics, and [Outside agents](./outside-agents.md) for MCP connections.
