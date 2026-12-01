# Remote access

Drive Cove Code from your phone, browser, or another desktop app while your agents run on a host computer or server. The host must stay awake and running while you work.

## Cove Connect

Cove Connect makes an environment available to your other devices without setting up router forwarding. It uses your own [control panel](../operations/02_connect-setup.md) and end-to-end encrypted libp2p tunnels; there is no vendor-operated relay or account service.

In the desktop app on the host, open **Settings → Sharing & access**, sign in, and enable **Cove Connect** for that environment.

For a command-line host, run:

```bash
cove up
```

It asks how your other devices reach the machine: Cove Connect, the local network, or both. Choose Cove Connect and follow the sign-in instructions. It then runs Cove Code as a [background service](./background-service.md). `cove connect` is the same as `cove up --connect`. Run `cove up` again to change your choice, and `cove status` to see it.

Instead of the background service, you can keep the desktop app running with its local environment enabled. Closing the desktop app's last window stops its local server. Saving your sign-in alone does not start a server or make the machine reachable.

On your other device, choose **Sign in to Cove Connect** and enter your operator's **Control panel address**, such as `https://cp.example.com`. Your client remembers it and gets the sign-in provider, available environments, and relay addresses from that panel. To use a different panel, sign out and enter its address the next time you sign in.

When connecting through a control panel for the first time, run `cove connect peer-id` on the host and compare the result with the ID shown on your device. Confirm a match to remember that host. The device tries a direct encrypted connection and can use the relay when the networks prevent it.

Over SSH, the CLI prints a browser link and a short code. Open the link on any device, confirm the code matches, and approve. The CLI continues on its own, so you do not need to forward an OAuth callback port.

Cove Connect renews access credentials when needed without disconnecting a healthy connection. Pull request diffs and provider settings keep working after the previous credential expires. A failed renewal affects that request; it does not disconnect an otherwise healthy conversation.

A self-hosted control panel has no per-account machine limit. Phones and browsers that connect to a host do not count as hosts.

### Approve new devices

By default, any device signed in to your control panel can open a linked machine. To require approval instead, turn on **Require approval for new devices** with the Cove Connect settings in **Settings → Sharing & access** on the host, or when you first set up Cove Connect. Then someone who takes over your account cannot reach the machine from a new device without your approval.

A new device waits and shows a code such as `K7QM-2XFD`. Approve it from a device that is already connected, using the prompt or **Settings → Sharing & access**. Check that the code matches the one on the waiting device. On a headless host, run `cove auth connect-device list` and then `cove auth connect-device approve K7QM-2XFD`. A request expires after 10 minutes, and the device asks again when it retries. Deny keeps that device out until its request expires.

Each device is approved once. Revoke it from **Cove Connect devices** in the same settings page, or with `cove auth connect-device revoke <code>`. With approval on, it has to ask again. With approval off, it can connect again on its own, so revoking in the app offers to turn approval on first. Devices that connected through Cove Connect while approval was off stay approved and appear in that list for you to review. A device that has not connected since you updated Cove Code asks for approval like a new one. Older apps cannot show the code, so update them before you turn approval on.

### Scripts and agents

`cove up` asks nothing when you name a choice: `--connect`, `--lan`, or their `--no-` forms. Choices you do not name keep their settings, and `--yes` takes the defaults. Without a terminal:

- Cove Connect sign-in prints a URL and a code. Approve it on any device.
- A needed restart runs without asking, and stops running agent turns.
- With nothing set up and no choice named, `cove up` stops and names the flags.

`cove status --json` prints the settings. `cove up --help` lists every flag with examples.

## Pair over a LAN or private network

Use direct pairing when the other device can reach the host's network address.

On a desktop host, open **Settings → Sharing & access**, enable **Network access**, then create a pairing link using an address the other device can reach. Changing network access restarts the desktop app. You can turn it off in the same place.

For a command-line host, enable local network access with:

```bash
cove up --lan
```

For a server in a terminal, run `cove serve --lan`. Either way, Cove Code then accepts connections from your local network and tailnet, so a pairing code is all that keeps other devices on them out.

If a server is already running, generate a fresh link without restarting it:

```bash
cove pair
```

Scan the QR code on your phone or paste the pairing URL into **Add environment** in the receiving app. Connection settings are under **Settings → Environments** on web and desktop, and under **Settings → Environments** on mobile. A loopback address such as `127.0.0.1` reaches only the device opening the link.

On the same Wi-Fi, scan a LAN pairing link once in the Cove mobile app or open it in the desktop app. The app remembers the environment's identity and reconnects over an encrypted libp2p connection without a control panel. If the host changes address, local network discovery finds it again. Both devices need access to the same multicast network for discovery. After you revoke a device's session, use a new pairing link to authorize it again.

A web client can refresh the connection through the original host address if the browser can still reach it. If that address changes, the mobile and desktop apps can find the host by its saved identity on the LAN.

Encrypted pairing in a browser requires the web app to run over HTTPS or localhost with Service Worker support. Opening the web app at an ordinary HTTP LAN address does not meet that requirement. Use an HTTPS web app, or pair in the Cove desktop or mobile app instead. The HTTP address in a LAN pairing link is used for discovery; it does not replace the encrypted connection.

On a computer with the desktop app, you can open the printed `covecode://pair` app link instead. The desktop app asks you to confirm the server address, then adds it.

If your HTTPS endpoint uses a certificate from your own certificate authority, install that CA on Android as a **CA certificate** in its security settings; the Android app then trusts it.

Pairing authorizes that device for future connections. Use a fresh one-time link for each new device; you do not need the original token to reconnect. A device stays signed in while you keep using it, until you revoke it in **Settings → Sharing & access** on the host. One unused for 30 days, or paired with a host older than this release, has to pair again. Links created in Settings can only be copied from the client that created them while its Sharing & access page stays open. If you leave or reload that page, create another link to share.

### Reach one machine several ways

A machine can have more than one route: LAN, Tailscale, another VPN, a public URL, SSH, or Cove Connect. Tailscale shares its `100.64.0.0/10` address range with other VPNs such as Cloudflare WARP, so an address in that range shows as VPN unless the machine confirms it is on Tailscale. To add a route, choose **Add route** in the machine's route list, or next to it in the Cove Connect list. A pairing link for a saved machine is refused when it comes from an address that machine does not have yet; add that address with **Add route** instead. Pairing again over an address the machine already has still works. A new route is placed by speed, in that order, and you can reorder routes at any time.

While connected through Cove Connect or a paired address, Cove Code also learns the machine's current LAN and Tailscale addresses and adds them as routes, so pairing once through Cove Connect is enough to use the LAN at home. When the machine's LAN address changes, for example after it joins another Wi-Fi network, the learned route follows it. The machine must allow network access for its LAN address to be learned: **Network access** in the desktop app, or the [local network](./background-service.md#local-network-access) choice in `cove up`. You can reorder a learned route, but not remove it; it goes away with the route it was learned through, or when the machine stops reporting that address.

Cove Code connects over the first route that answers. Away from home, a LAN address that does not answer is checked briefly and skipped. It is only tried again, after the other routes, if none of them connect. While connected over a later route, Cove Code checks the earlier ones when your network changes, when you return to the app, and every minute, and moves back as soon as one works. A route whose machine refused this device's sign-in is marked **Sign-in refused**; pair that address again with **Add route** to use it.

On web and desktop, select the route count under the machine's name in **Settings → Environments** to see its routes. Drag a route to change the order, or remove it. On mobile, open the machine under **Settings → Environments** and choose **Edit**. Signing out of Cove Connect removes only that route; a machine you can still reach another way stays saved.

Open **Permissions** next to **Routes** in web or desktop, or **Your permissions** in the mobile route details, to see what your current connection can do on that environment. For a remote environment, this is in its route details. Permissions shown there apply only to the route marked **In use**; other routes are not checked. Direct pairing and Cove Connect have separate sessions and may grant different permissions.

### Tailscale HTTPS

Join both devices to the same tailnet. In the desktop app, enable **Tailscale HTTPS** in **Settings → Sharing & access**. Turn it off there to remove that route.

Your tailnet needs MagicDNS and HTTPS certificates enabled; see [Tailscale's HTTPS setup](https://tailscale.com/docs/how-to/set-up-https-certificates). On Linux, Cove Code also needs permission to manage Tailscale; see [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission) for non-root users. If any of these is missing, Cove Code still starts but can't add the HTTPS route.

To start a command-line server with Tailscale HTTPS:

```bash
cove serve --tailscale-serve
```

For an already-running server:

```bash
cove pair --tailscale
```

The pairing link uses an address such as `https://machine.tailnet.ts.net/`. The mapping created by `pair --tailscale` persists across restarts. Remove its default-port mapping with:

```bash
tailscale serve --https=443 --set-path=/ off
```

If that port is already in use, choose another with `--tailscale-serve-port`. See `cove pair --help` for other pairing options.

### Web client

The web client is self-hosted. Run the `ghcr.io/reonokiy/cove-web` image and open it over HTTPS (or localhost), selecting your control panel at sign-in. For remote browsers, serve the container behind an HTTPS reverse proxy so the browser can use the Service Worker required for encrypted environment resources. A plain HTTP LAN page cannot pair securely with a Service Worker; pair in the desktop or mobile app instead. Cove Connect relays encrypted client traffic; it does not provide an application HTTP proxy or convert HTTP to HTTPS.

### Balance new threads across machines

Auto balance is off by default. On web and desktop, enable it in **Settings → Environments → Load balancing** to automatically choose a machine for new threads in projects grouped across connected environments. The section appears once two or more machines are switched on. Each machine starts at **Normal**. Choose **Prefer** to favor it when it has CPU and memory available, **Less often** to reduce its share, or **Manual only** to exclude it from automatic selection. These are preferences, not fixed traffic percentages. Preferences are saved separately in each client.

The composer checks eligible machines when choosing a draft's environment, then keeps that choice stable. Choose **Auto balance** again to check current resources, or choose a specific machine to override it. Choosing a branch or worktree also keeps the draft on that machine. Existing threads stay where they started. If resource checks are unavailable or all eligible machines are full, choose a machine manually to continue. Mobile keeps its manual environment selection.

## Desktop-managed SSH

In the desktop app, open **Settings → Environments → Add environment**, choose **SSH**, and enter a host or SSH alias such as `user@example.com`. Cove Code starts or reuses a server there and opens the port forward for you. Projects, provider credentials, and agent work stay on the remote machine.

The remote host must be Linux or an Apple Silicon Mac with `curl` or `wget`, `tar`, `sha256sum` or `shasum`, and [provider setup](./install.md#providers). The first launch downloads Cove Code's server to `~/.cove/runtime` on the host, so it takes longer than later ones. Provider CLIs must be on the `PATH` of a non-interactive login shell there; check with:

```bash
ssh user@example.com 'sh -lc "command -v claude codex"'
```

Cove Code cannot answer a second sign-in prompt such as a Duo code. On macOS and Linux it can reuse a connection you signed in to in a terminal instead: turn on connection sharing for the host in `~/.ssh/config`, run `ssh <alias>`, then connect. When that connection closes, sign in again in a terminal and retry.

```sshconfig
Host <alias>
  ControlMaster auto
  ControlPath ~/.ssh/cm-%C
  ControlPersist 8h
```

If SSH reconnecting fails after an app update, retry the launch once. Removing the connection stops a server that Cove Code launched; a server that was already running is left alone.

Each desktop app keeps one session on the host for its SSH connection and reuses it when it reconnects. Revoke sessions you no longer use in **Settings → Sharing & access** on the host, or on a headless host with `cove auth session list` and `cove auth session revoke <id>`. A desktop that can still sign in over SSH pairs again on its next connect.

For Antigravity's Google sign-in on a remote host, see [Antigravity sign-in methods](./providers-antigravity.md#sign-in-methods).

## Browser on a remote environment

Browser tabs belong to the environment, so you and your agents see the same tabs from any device. The desktop app shows its own environment's tabs directly. Every other device, and the desktop app for other environments, streams them from the host. Agents keep using them while no device is connected, and `localhost` addresses reach servers on the host.

A tab you open yourself in the desktop app for another environment loads on your computer instead, so the element picker, screenshots, and annotations work as they do locally. Its `localhost` addresses still reach servers on the host, over the connection the app already has, whichever way you connected. If the host cannot be reached, the tab shows a connection error; a `localhost`, `127.0.0.1`, or `[::1]` address never opens a server on your own computer. Other names that point at your computer, such as `/etc/hosts` entries, still do. These tabs ignore your system proxy settings, so they can't reach a host you connect to only through a proxy or over HTTPS with a privately issued certificate. The web app keeps streaming.

The desktop app can also forward a port on the host to your computer, so any app there, such as your own browser, `curl`, or a database client, reaches it at `localhost`. Use the forward button on a server in the thread's **Servers** list, or **Forwarded ports** in the command palette, where you can also type any port number and stop forwards. A forward keeps the host's port number unless that port is taken on your computer, in which case it uses a free one and shows it. Forwards end when you stop them or quit the app. ⌘-click (Ctrl-click on Windows and Linux) on a remote server forwards it and opens it in your browser.

A forwarded port behaves like a server running on your computer: anything on your computer can reach it, including web pages open in your browser, so a forwarded service is exposed the same way a local dev server is. Forwards listen only on your computer's loopback, never on your network. On Linux they accept only apps running as your user; on macOS and Windows, other users signed in to the same computer can reach them too.

On iPhone, iPad, and Android, a tab showing one of the host's `localhost` pages has **Open on this device** in its menu. So does a long press on a `localhost` link in a chat. It opens the page in the phone's own browser view, at the same `localhost` address, so it scrolls and responds to touch natively. Like the desktop app, it never opens a server on the phone itself. The streamed tab stays where it was, and agents keep using it. Each host keeps its own cookies and site data on the phone. On iPhone and iPad the page runs under a stand-in address while the address bar shows `localhost`, so browser features that need a secure page, such as the clipboard or service workers, aren't available there.

All of this rides the host's preview tunnel. Turn off **Settings → Sharing & access → Preview tunnel** on the host to stop other devices from loading its `localhost` pages themselves: port forwarding and **Open on this device** go away, and open tunnels close. Tabs keep working by streaming from the host, so anyone who can use the host's browser tabs can still view its `localhost` pages there. An administrator can also turn it off with a [managed policy](./managed-policy.md#other-capabilities).

The first tab downloads a headless Chrome, about 120 MB, into the Cove home. It is the same browser [HTML renders](html-renders.md) use, so a host downloads it only once. Some Linux hosts need [setup](#browser-host-setup) before it can start.

Agent tabs have separate storage and share a Chromium process. Take control before typing into an agent's tab, then release control when you want the agent to continue. Read-only connections can watch without changing the page.

While you have control, the tab works with your device: text the page copies or cuts goes to your clipboard, a file picker on the page opens your device's picker, and a finished download is offered for you to save. Popups such as sign-in windows open as their own tabs. Downloads stay on the host until the tab closes. Audio does not play on your device.

On a phone, tap the floating preview's corner dot to show its controls, then **Pop into separate window** to keep watching in picture-in-picture over other apps.

### Local servers

The browser lists ports held by processes your terminals and agents started. Cove Code reads which process holds each port and never connects to it, so a listed port opens as `http://localhost:<port>` and might not be a web page. For an HTTPS server or a specific path, set the **Preview URL** on the project script that starts it; Cove Code checks that address and opens it as written.

To stop listing ports, set `T3CODE_PORT_DISCOVERY=0` in the environment that starts the Cove Code server, such as [`service.env`](./background-service.md#configure-the-service-environment) for the background service, and restart it. Script preview URLs still appear.

### Browser host setup

macOS, Windows, and Linux desktops run the browser as is. Some Linux hosts need one-time setup: Ubuntu 23.10 and later block the sandbox the browser runs in, and minimal images and containers lack libraries it loads. When that happens, the server says so at startup, and browser tabs and HTML previews show the command to run on the host:

```sh
sudo cove browser setup
```

The server shows the exact line for how you started it, and keeps your `PATH` when you started it via a downloaded archive and Node is installed only for your user. Where `cove` is not on your `PATH`, such as with only the desktop app installed, it names the full path of the app's own `cove` instead. It allows Chrome's sandbox with an AppArmor profile and installs any missing libraries and system fonts with apt; pages that load without text can mean the host has no fonts. It is safe to run again, and each run reloads the AppArmor profile: run it again if the browser reports a blocked sandbox on a host restored from an image or snapshot, where the profile can be on disk without being loaded. Without `sudo`, it only reports what it would change.

The browser runs in Chrome's sandbox by default. Chrome cannot start that sandbox as root. If your Cove Code server runs as root, run it as a nonroot user to keep sandboxing enabled. `cove browser setup` does not fix this root restriction.

If you need to run as root, or cannot enable the sandbox on your host, set `T3CODE_SERVER_BROWSER_SANDBOX=0` in the **Cove Code server's environment** and restart the server. This disables Chrome's sandbox. For a manual launch:

```sh
T3CODE_SERVER_BROWSER_SANDBOX=0 cove serve
```

For a systemd service, add `Environment=T3CODE_SERVER_BROWSER_SANDBOX=0` under `[Service]` in its configuration, run `sudo systemctl daemon-reload`, then restart your Cove Code service. Setting the variable in an agent's terminal does not change the environment of an already running Cove Code server.

## Connect an outside agent

Claude Code, Codex, ChatGPT, and other agents Cove Code did not start can drive threads on an environment through its MCP server. See [outside agents](./outside-agents.md) for setup.

## Link another environment

Link two Cove Code machines (beta) so agents on one can launch, message, delegate to, and manage threads on the other.

1. Enable **Settings → Labs → Linked environments** on **both** machines (or `"linkedEnvironmentsEnabled": true` in `userdata/settings.json`). On mobile, **Settings → Labs** lists each connected machine.
2. On the machine you will work from, open **Settings → Environments → Linked environments → Link** (or drag from one machine's `+` to another on the Environments map, or run `cove environment link <address> --pairing-code <code> --access <mode>`). The list holds the machines this app knows and those on your control panel. If this app has an address for that machine and is connected to it with a session that manages access there, it makes the pairing code itself; otherwise paste one from that machine's **Settings → Sharing & access**. An address you type always needs a pasted code.
3. Use **Link several…** or `cove environment link --from <file> --access <mode>` for batch linking. Each line is `<address> <pairing-code>`; `--from -` reads standard input, and a rerun leaves existing links alone.
4. Links are one-way (tick **Also link … back** for two-way) and do not chain. Links expire after 30 days of inactivity and can be revoked in **Settings → Sharing & access** or **Forget**.

- **Access boundary**: Agents never get more permissions on the target than the link's access level or their own thread mode. Below Full access, linked agents can only modify threads they started and skip project setup scripts.
- **Delegation**: Agents can target a linked machine with `delegate_task`, or ask you to link an unlinked machine via an in-thread approval card. An address the agent gives that this app does not know for one of your machines also needs a pasted code. Paste one only for an address you trust: the code is sent there.
- A link stays valid while agents use it. One unused for 30 days expires, as does one to a machine on an older Cove Code after 30 days; link again with a new pairing code.
- The link shows up in that machine's **Settings → Sharing & access** like any outside agent. Revoke it there to end it. **Forget** on this machine only removes it here.

An agent can also hand a task to a linked machine with `delegate_task`: it runs there as an ordinary thread, in the project with the same repository (or the one `target.projectId` names), and this thread wakes with its result when it ends, as for any delegated task. It keeps following the task across restarts. If the other machine revokes the link, or the link is removed here, the task fails with that reason.

### Read a linked machine's threads

Open a delegated task or thread link on a linked machine to follow it live (read-only) in the right panel without pairing your client directly. Click **Connect to interact** to pair and take action (one-click if the link has Full access and you can manage access). Files, images, and HTML renders stay on the remote machine until you connect directly.

## Manage or revoke access

On the host, **Settings → Sharing & access** lets authorized administrators create pairing links and revoke client sessions. Revoking an unused link prevents new pairings; revoke a device's session to remove its existing access. Command-line management is available through `cove auth --help`.

When the app connects to more than one environment, choose one at the top of the page. A desktop app with **Local environment** off can manage a background service on the same machine this way, including its Cove Connect link.

A session with an open connection stays listed after its access credential expires.

To choose a token's permissions, pass `--scope` once for each scope you want:

```sh
cove pair --scope orchestration:read --scope relay:read
```

The selected scopes replace the default permissions. The same option works with `cove auth pairing create` and `cove auth session issue`; each command's `--help` lists the available scopes. Without `--scope`, pairing tokens and issued bearer sessions get the standard client permissions, including managing access. Setting up or replacing a Cove Connect link requires the separate `relay:configure` permission. A terminal or a full-access agent on the host can reach those as well, so a client that should not manage access also needs to go without `terminal:operate` and `orchestration:operate`.

To change an existing client's permissions, create a fresh pairing link with the scopes it needs. In a browser opened directly on the environment, open that link to replace the browser's current grant. For mobile or a saved remote environment in web or desktop, use **Add Environment** with the fresh link or code; pairing the same environment replaces its saved grant. Reconnecting alone does not change permissions.

Grouping checkouts does not combine their permissions. Shared project settings require `orchestration:operate` on every member environment; actions on one checkout use that checkout's permissions.

`source-control:write` covers direct Git and pull request changes made from the client: pushing, switching or creating branches, cloning, and removing worktrees. It does not restrict what a task does. Starting a task in a new worktree still creates that branch and worktree with `orchestration:operate`, and the agent it runs can use Git however the environment allows.

Settings changes, provider management, environment maintenance, access management, and Cove Connect preferences can each be granted separately. Setting up or replacing a Cove Connect link requires the administrative `relay:configure` permission. `relay:write` covers preferences and unlinking. New pairings without `--scope` include the standard client permissions. Existing clients keep the permissions they paired with and can stay connected after an update, but newly separated features may require pairing again with the permissions they need. Older clients may show controls that the server denies. Create a fresh pairing link to change a client's permissions.

`filesystem:read` allows browsing host files, opening workspace files, and viewing local changes. Add `filesystem:write` to allow editing files or saving plans to the workspace. These scopes control direct file access from the client.

Some permissions also give a client indirect access. With `terminal:operate`, a client can run commands that read or change any files the server's OS account can access, even when the pairing link omits file permissions. With `relay:configure`, a client can replace the trusted issuer of pairing credentials. Grant these permissions only to clients you trust with those capabilities.

To remove an environment from Cove Connect, open your account menu's **Cove Connect** page, or **Settings → Cove Connect** on mobile, and choose **Deregister**. This revokes its control-plane access even when the environment is offline or has been wiped. When the control panel rejects a host's link, the host shows that it was removed from Cove Connect. To link it again, turn on **Cove Connect** in **Settings → Sharing & access** on web or desktop, or turn on **Live Activity Updates** in **Settings → Notifications** on mobile; if it is already on, turn it off and on again. Either needs a client paired with `relay:read`, `relay:write`, and `relay:configure`. The desktop app's own session and the startup pairing link include all three; a pairing link created in **Settings → Sharing & access** needs `relay:configure` selected. You can also run `cove connect link` on the host and then restart Cove Code there. A command-line host that released its tunnel when it last stopped may link itself again on its next start; run `cove connect unlink` on that host to keep it off. Removing an environment from a device's connection settings only forgets it on that device and doesn't change your control-plane account. A device keeps a saved environment after it's deregistered until you remove it from that device.

When idle tunnel cleanup is enabled, Cove Connect removes a linked environment's tunnel after it stays offline for several minutes. The environment stays linked and keeps the same address. When the host starts again or wakes, Cove Connect creates a replacement tunnel on its own. You do not need to pair again. Cleanup usually runs five to ten minutes after the tunnel goes down.

Cove Connect also removes the tunnel of an environment running an older version of Cove Code once it has been offline for seven days. That environment shows a message asking you to update. Start Cove Code on that computer and update it to the latest version; it reconnects at the same address without pairing again.

On a command-line host, `cove connect unlink` disables exposure while retaining your login; `cove connect logout` also clears that login. Background-service [removal](./background-service.md#manage-the-service) is separate.

Treat pairing URLs and authorization codes as passwords. Do not include them in screenshots, logs, or bug reports.

## Desktop app as a remote only

If a computer should only drive work running elsewhere, turn off its local environment. In the desktop app, open **Settings → Environments** and switch off **Local environment**. Cove Code restarts without a local server: no local agents or terminals run, WSL backends stay off, and other devices can no longer connect to this computer. Your projects, history, and saved connections are kept, and you keep working through pairing, Cove Connect, or SSH. If a [background service](./background-service.md) on this computer uses the same Cove home, the app still treats it as this computer: **Open in** and file reveal for its projects run here, whichever connection you reach it through.

Switch **Local environment** back on in the same place to restart with your previous local settings.

## Troubleshooting

When a Cove Connect connection fails, see [Cove Connect troubleshooting](./t3-connect-troubleshooting.md). It explains each error, where the problem is, and how to fix it. For MCP connections, see [Outside agents](./outside-agents.md).
