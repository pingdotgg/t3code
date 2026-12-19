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
- **CLI host**: Run `t3 up --lan` (background service) or `t3 serve --lan` (foreground), then run `t3 pair` to generate a QR code / pairing URL (`t3code://pair` opens directly in the desktop app).
- **Hosted web app (`app.t3.codes`)**: Requires an HTTPS endpoint (T3 Connect or Tailscale HTTPS). For plain HTTP on a LAN, open the direct pairing URL in a local browser or pair from the desktop/mobile app. For custom CAs on Android, install the CA certificate in Android security settings.
- **Session lifetime**: Paired devices stay signed in while active; sessions unused for 30 days must re-pair.

### Reach one machine several ways

A host can have multiple routes (LAN, Tailscale, VPN, public URL, SSH, T3 Connect). T3 Code automatically learns LAN and Tailscale routes when network access is enabled, connects over the fastest working route, and switches back to higher-priority routes when you return home. On Android, connections follow the saved order. For example, placing LAN and Tailscale above T3 Connect gives both direct routes time to respond before the app tries the relay. Reorder or add routes in **Settings → Environments** (**Add route**).

Routes T3 Code finds for a machine you added through T3 Connect still sign in through T3 Connect, so they stop working if T3 Connect is unreachable. To make one independent, choose **Pair directly** on that route while you are connected through T3 Connect. The button appears only when the machine runs a T3 Code version that supports it; update the machine if you don't see it. The host then lists this device under **Sharing & access** like any paired device, and you can revoke it there. Signing out of T3 Connect, or switching accounts, removes these routes from the device.

### Tailscale HTTPS

Join both devices to a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled (on Linux, grant [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)).

- **Desktop**: Enable **Settings → Sharing & access → Tailscale HTTPS**. In WSL-only mode, sign in to Tailscale on Windows and keep WSL localhost forwarding enabled.
- **CLI**: Run `t3 serve --tailscale-serve` or `t3 pair --tailscale` (use `--tailscale-serve-port` if 443 is taken; remove with `tailscale serve --https=443 --set-path=/ off`).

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

## GitHub Codespaces

### Run a project in a dedicated GitHub Codespace

1. Sign in under **Settings → Environments → Codespaces**. From the project's composer, choose **Run on → Add GitHub Codespace**. Choose a machine and confirm. GitHub checks out the repository's default branch. Each Codespace belongs to one T3 project.
2. Choose **Pair with Tailscale**. Authorize the new node on your existing tailnet, then return to T3 and choose **Pair with Tailscale** again. Your device needs to be on the same tailnet with access to the node. MagicDNS and HTTPS certificates must be enabled.
3. In **Settings → Providers**, choose the **GitHub Codespace** environment and sign in to the providers you want. Set up MCP on that environment using the provider's native authorization or a supported repository-scoped Codespaces secret.
4. Choose **GitHub Codespace** in the composer, then choose **Current checkout** or **New worktree**. If you have more than one, T3 numbers them. Wait for the thread to appear on the remote environment before closing the laptop.

To pair your phone, open **Settings → Sharing & access**, select the **GitHub Codespace**, and create a pairing link. Scan its QR code from the phone while Tailscale is connected. With the Mac off, the phone connects directly over Tailscale while the Codespace is running. To leave work running, close T3 and keep the Codespace running. To pause compute, finish active turns and choose **Stop** in Codespaces settings. Restart the same Codespace from a reachable T3 controller with GitHub access. GitHub's idle timeout and 12-hour runtime limit still apply. [GitHub Codespace lifecycle](https://docs.github.com/en/codespaces/about-codespaces/understanding-the-codespace-lifecycle)

Threads and worktrees survive a stop or rebuild under `/workspaces`. A stop interrupts active work. Reconnect to the same thread and check its status before resuming. Deletion or expiry removes the saved data.

T3 loads repository skills and nonsecret tool configuration from the Codespace checkout. Reference API keys by environment variable name and grant access only to the project repository. Provider and MCP OAuth grants follow their native stores. A grant that expires or a credential store outside `/workspaces` can require sign-in again. [Repository-scoped Codespaces secrets](https://docs.github.com/en/codespaces/managing-your-codespaces/managing-your-account-specific-secrets-for-github-codespaces)

### Run project tools on a workspace computer

In **Settings → Environments → Codespaces**, create a blank computer or connect an existing one, then attach your project. Select it under **Cloud computers** in **Run on** before sending the first message. Previously shared computers still open their existing projects. In browser VS Code, find the project's files under `/workspaces/{project_name}`.
Rename, rebuild, or change a computer's machine size from the same settings
section. Stop the computer before changing its machine size. Rebuilding can
remove files outside `/workspaces` and affects every project on the computer.

Choose a project in the same settings section, then choose **Prepare project**.
The first connection copies the project's current committed branch and Git
history from your T3 host. Commit local changes first. A GitHub origin is optional.
Reconnecting preserves the remote checkout and any uncommitted remote changes.
If you removed a project from T3, add the same local folder again and select
its Codespace in **Run on** to reconnect to the existing checkout.
Choose **New worktree** to give a thread its own branch and checkout on the
selected computer. Worktrees, file edits, terminals and checkpoints stay there;
your host's worktree directory setting applies only to local work.
Worktree setup and settle scripts run there too. Automatic cleanup follows the
same rules for local changes and submodules as local projects.
To open a remote worktree in an external editor, use VS Code or VS Code Insiders
with the GitHub Codespaces extension.

The **Run on** picker lists the project's computers and unassigned computers
added in settings. Stopped computers stay
visible with a **Start** button. Start resumes the existing computer and its
files. Choose the host or a Codespace before creating a thread. That choice stays
fixed for the thread. The same project can have host and Codespace threads running
at once. Switching a draft between prepared computers does not move existing threads.
Scheduled and webhook tasks that create fresh threads have their own **Run on**
choice. Tasks that post into an existing thread keep that thread's computer.

A devcontainer is optional. When present, T3 attempts its lifecycle setup commands
with memory, process and CPU limits. If the computer cannot enforce those limits,
or setup fails, your project files remain available and T3 reports what needs
manual setup. Container images and features need manual setup.
Choose **Don't warn again for this project** to hide setup notices. Restore them
with **Show setup warnings** in the project's settings.

Use **Prepare cloud setup** in project settings to open instructions for your
agent. Review and send the draft when ready. It preserves existing draft text
and asks the agent to prepare setup without rebuilding the Codespace or
running an unrestricted dependency installation.

Your T3 host keeps thread history, the agent and provider login. It must stay
online with GitHub CLI signed in:

```sh
gh auth refresh -h github.com -s codespace
```

You can also choose **Sign in for Codespaces access** in Codespaces settings,
then enter the displayed code on GitHub. Existing GitHub permissions are retained.
If your host uses a token from Settings or its environment, add Codespaces
permission to that token instead.

Remote execution supports Claude Code and Codex 0.160.1 or later in the main
checkout or a worktree. No provider sign-in is required in the Codespace.
Commands, file browsing, terminals, Git and checkpoints use its filesystem.
Preview URLs are forwarded privately through your T3 host. Other providers are
not supported for this execution target.
The thread's **Servers** section shows the Codespace's CPU and memory usage and
servers running in its checkout. Open or stop those servers there. Servers
without a known thread owner appear as workspace servers.

Claude uses remote tools for reading, searching, editing and shell commands.
The agent reads skills and their text references from your T3 host through
`host_skills_list` and `host_skills_read`. Host skill paths do not exist in the
Codespace. A skill's scripts still need the runtime and accounts they use.
Native Claude subagents and background shell commands are unavailable.
Use the project terminal for persistent commands such as development servers.

For an MCP tool that needs your host, ask the agent to use `host_mcp_list` and
`host_mcp_call` with that server and tool. Each call uses the host connection;
other MCP tools keep their existing execution location. This bridge currently
requires an active Codex or Claude session. Claude may omit tool descriptions and input schemas; provide known arguments
when requesting a call. Other providers keep their native MCP tools.
Host MCP calls require a full-access thread in Default mode.

Finish or stop active turns on a Codespace before stopping, rebuilding or deleting it.
Host threads can keep running.
Stopping affects every project on that computer. Agents cannot stop, rebuild or
delete a computer shared with other projects; use Settings for those actions.
Local and remote edits are not
copied back automatically. Commit and push changes to use them in another checkout. Checkpoint refs belong to the checkout where they were captured.
Private repository pushes may require granting that Codespace access to the
repository through GitHub.

GitHub may charge for compute and retained storage. Deleting a computer removes
all its projects and unpushed files. Local thread history remains. Creation uses
a 30-minute idle timeout and one-day retention.

Web, desktop and mobile control computers through your T3 host's normal
connection. No separate pairing is needed. Agent management must be enabled in
Codespaces settings and is available only to full-access agents.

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

A **No project** thread continues in its own new folder under **No project** on the other machine. Update T3 Code on both machines first. The folder can contain up to 10,000 files and folders and must fit in a 50 MiB transfer. Files excluded by `.gitignore`, `.env` files and their variants, and `node_modules` stay behind. The move stops if the folder contains links, special files, nested Git repositories, or names with colons or backslashes. If the other machine treats two names as the same file, the move also stops. In both cases the original thread stays active.

A Git checkout continues in a new worktree of the project with the same repository. After either kind of move, the copy here becomes read-only with a way to open it there.

If the thread's branch is already checked out on the other machine, that checkout is left alone and the new worktree starts without a branch, on the thread's commit. Scheduled tasks that send to the thread stay on this machine and turn off the next time they run, so create them again on the other machine. Ignored files such as `.env` stay behind, and a move larger than 50 MB asks you to push the branch first. A long conversation arrives with its most recent messages. Submodules are checked out on the other machine from their remotes according to its worktree submodule setting (a move with uncommitted submodule or parent gitlink changes is refused if that setting is **Skip**—commit the parent gitlink change or choose another submodule setting on the other machine), so commit and push any changes inside a submodule first; run `git submodule init -- <path>` there if you later run Git submodule commands in the moved worktree.

If the other machine's branch is not checked out there and has commits this one lacks, the move is refused and nothing changes on either side. Outside **No project**, the thread's folder must be a Git repository with at least one commit.

Update T3 Code on both machines before moving a thread with Git LFS files or subagent branches. Stage any renames, copies or deletions of LFS files before moving. Commit and push new or changed LFS content first. LFS files inside a submodule cannot move.

Git LFS files arrive as pointers. To download their contents, the other machine needs Git LFS installed and a trusted LFS endpoint. If the agent cannot verify the endpoint, it will ask you to confirm it before downloading.

Let subagents finish or stop them before moving. Their threads stay on the original machine. The conversation brings their tasks and last reports, with shorter summaries for older tasks when space is limited.

If a subagent’s separate checkout has only pushed commits that the thread’s branch lacks, the report gives the remote commit. Unpushed work travels as a branch named `t3code/moved/…`. Its last commit includes any uncommitted changes. If the staged version differed, the preceding commit preserves it. These branches travel with the thread on later moves. The report lists work left behind, for example when a checkout contains unpushed LFS files or the bundle would exceed 50 MB.

If the other machine has one of these subagent branches checked out at a different commit, the move is refused. Switch that worktree to another branch before you try again.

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
