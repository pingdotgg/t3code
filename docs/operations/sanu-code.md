# Sanu Code

Sanu Code is this fork, built from source to run beside an installed T3 Code. It keeps its own
data in `~/.sanucode`, so the installed app, its database, and its connections stay untouched.

## Set up

Install `vp` ([Install vp](../../README.md#install-vp)), clone the fork, and run in the checkout:

```sh
vp i
./scripts/sanucode install
```

This links `sanucode` and its alias `sn` in `~/.local/bin` to that checkout, so `git pull` also
updates the command. `sn help` lists every command. Sanu Code runs on the Node version pinned in
`package.json`, even when a Node version manager such as nvm selects another one.

| Command     | Does                                                                                           |
| ----------- | ---------------------------------------------------------------------------------------------- |
| `sn build`  | Builds the Sanu Code app (macOS)                                                               |
| `sn update` | Installs that build in `/Applications` and restarts Sanu Code                                  |
| `sn app`    | Opens the desktop app straight from the checkout                                               |
| `sn`        | Opens the web app at `http://localhost:5733`. Open the `pairingUrl` it prints once per browser |

The app, `sn app`, and `sn` share their data and port, so run one at a time. `sn app` and `sn` run
only while their command does; keep its terminal open while you need it, including from your phone.

## The Sanu Code app

`sn build` makes Sanu Code a regular Mac app with its own name, data, and port, and `sn update`
installs it beside T3 Code in `/Applications`. The build needs Rust and the Xcode Command Line Tools, names anything
missing, and takes several minutes. Sanu Code can stay open while it builds, but `sn` and `sn app`
cannot, because the build replaces the dependencies they run on. Keep the Clerk keys from
`.env.example` out of your `.env`: with them, Sanu Code shows a T3 Connect sign-in that cannot
finish.

In the installed Mac app, choose **Sanu Code → Build Latest**. The app builds the fork’s
`main` branch in a temporary folder, leaving your checkout and running threads alone. A private
build reuses its bundled Markdown editor. Click the build item again to find the log.

Choose **Restart Now**, **When Threads Finish**, or **Later**. Waiting includes queued local
work and threads waiting for your input. You can choose **Cancel Scheduled Restart** from the
same menu. **Restart & Update** reopens the prompt. Save your work first, including anything
running in local terminals. Independent remote servers keep running.

The menu requires the build tools above and `tmux`. It stages its build separately from
`sn build`. To install a build from your checkout instead, run `sn build`, then `sn update`. `sn update` quits Sanu Code, installs
the build, and opens the app again, so an agent in Sanu Code can run it as its last step; its turn
ends when the app quits. It needs `tmux` (`brew install tmux`) and logs to
`~/.sanucode/update.log`. The app is unsigned, so macOS may ask again for permissions such as
folder access after each update. Once you use the app, stop using
`sn app`: each encrypts saved connections with its own key, so neither can read the other's. If
saved connections stop loading or saving, quit Sanu Code, rename
`~/.sanucode/userdata/connection-catalog.json`, and pair them again.

The app leaves the `t3` command and `t3code://` links to T3 Code. Links that return through one,
such as a pairing link opened in a browser or the end of a ChatGPT sign-in, open T3 Code. Paste
pairing links into Sanu Code instead.

## Move over from T3 Code

`sn import` replaces Sanu Code's data with a copy of the installed T3 Code's projects, threads,
settings, keybindings, and display preferences. It saves the previous Sanu Code data in
`~/.sanucode/backup` and refuses to run while Sanu Code is open.

1. Let running threads in T3 Code finish.
2. Quit and reopen T3 Code once. It closes inactive agent sessions on start, and the import skips
   any thread whose session is still open.
3. Quit Sanu Code, then run `sn import`. It prints the threads each project received. Skipped
   threads stay readable in T3 Code.

Treat the import as a one-time move: running it again later replaces everything you did in Sanu
Code. It does not bring sign-ins, paired phones and machines, scheduled tasks, or secrets.
Reconnect devices as described below.

## Connect your phone

Sanu Code has no T3 Connect, because official builds carry the relay configuration and a build
from source does not. Phones and other machines reach it over your local network or Tailscale.

1. Open the Sanu Code app or `sn app`, open **Settings → Sharing & access**, and turn on
   **Network access**. The app restarts.
2. Create a pairing link with an address your phone can reach, such as your computer's Tailscale
   address.
3. In the mobile app, open **Settings → Environments → Add environment** and scan the QR code.

Pair from the desktop app, which lists your computer's network addresses. The paired phone also
reaches `sn`, whose server listens on every interface at the same port. Plain HTTP works over
Tailscale. For HTTPS, enable HTTPS certificates for your tailnet, then use `sn --share --built`.

## Connect other machines

For each machine running T3 Code that you want to control from Sanu Code:

1. Let it accept network connections: run `t3 up --lan` on a command-line host, or turn on
   **Network access** in its desktop app.
2. Run `t3 pair` on that machine.
3. In Sanu Code, open **Settings → Environments → Add environment** and paste the link. If its
   address is not reachable from your computer, replace the host with the machine's Tailscale
   name or address and keep the port.

This adds a new sign-in on that machine, and T3 Code's existing connection keeps working. Features
unique to this fork only work on machines that run Sanu Code.

## Day to day

- Update with `git pull` in the checkout, then run `sn build` and `sn update`, or restart `sn`.
- Keep T3 Code installed as a fallback, but never run agents in the same worktree from both apps.
- Once you stop using T3 Code, remove its environment from your phone and other clients.

## Run a production server on Linux

Use a checkout dedicated to the server. It needs systemd user services, Tailscale and
[vp](../../README.md#install-vp). Install vp in its default location, `~/.vite-plus/bin` or
`~/.local/share/vite-plus/bin`, then run these commands as the user who owns the projects.

```sh
./scripts/sanucode install
sn build
sn up
sn status
sn pair
```

The Linux build bundles the production server and web client. It installs dependencies exactly
as the lockfile pins them and needs the checkout and those dependencies at runtime. The user
service listens only on the machine's Tailscale IPv4 address, on port 5733. Paste the pairing
URL into **Settings → Environments → Add environment** on the Mac. Run `sn pair` again for each
additional device. From a Mac, `ssh your-host '~/.local/bin/sn pair'` also works.

The service starts at login. To start at boot and stay up after logout, enable lingering with
`loginctl enable-linger "$USER"`. Inspect logs with `journalctl --user -u sanucode.service`.
To update, finish active turns, run `sn down`, pull the latest changes, then run `sn build`
and `sn up`. `sn build` runs only once the service has fully stopped and no other Sanu Code
server uses `~/.sanucode`; a crashed server does not block it. `sn up` installs the current
service file and restarts the service, so it always runs the latest build.
The service has no automatic updates. `sn down` stops it and disables startup.

Sanu Code uses its own `~/.sanucode` directory. Starting the service leaves an existing
`t3code.service` and its projects untouched. The desktop import above skips some thread
families. Keep the original data if you need full history.

## Workspace view

Chat opens by default. In a project on desktop or the web, choose **Workspace** in the title
bar or command palette. Use **Go to file** to find a document. Open two files and choose
**Split editor** to work side by side. **Focus mode** hides the surrounding panels.
Choose **Chat** to return to the conversation.

The project menu shows the machine and folder. Each location remembers its own tabs and
layout on this device. The **Agent** panel lists conversations in that checkout. Its file
chip adds a link to the active file to ordinary messages. Turn the chip off to leave the
link out. The agent keeps the thread’s usual permissions.

**Open reference** displays a read-only file from this device alongside your work. It
stays local unless you choose **Attach to agent**, which adds a copy to the draft.
Reopen the reference after reloading the app.

## Optional Markdown editor

For a private build, pass an absolute path to a trusted, self-contained browser ES module
that implements the [editor contract](../../apps/web/src/document-editor.d.ts).

```sh
SANU_EDITOR_PATH=/absolute/path/to/editor.js vp run dev
```

Leave the variable unset for public builds. The module runs with the app’s privileges and
ships to every client served by that build, including remote browsers. Keep the module,
build output, caches, and source maps private. No module is downloaded at runtime.

With the module bundled, writable Markdown files up to 128 KiB open in **Sanu Writer** by
default. Choose **T3 Viewer** under **Settings → General → File viewer → Markdown editor**
to use source and rendered preview by default. The file toolbar switches editors for the
current file. Line links, explicit previews and unsupported documents open in T3 Viewer.
Formatting can normalize edited Markdown. Saving uses the file’s existing environment and
permissions.

**Document chat** sends the current document, selection, optional additional context,
instruction, and up to six previous exchanges to the chat completions URL you enter.
Use an OpenAI-compatible endpoint that permits requests from your app’s origin. HTTPS
and local loopback HTTP are supported. Loopback refers to the client machine. The client
sends no credentials and follows no redirects. The model gets no workspace tools. Use
**Quote selection in composer** to bring a passage into your regular coding thread instead.
