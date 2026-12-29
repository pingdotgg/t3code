# Custom frontends on desktop

Try an agent’s UI changes in your everyday T3 Code window, or use a build of your own fork. Switching frontends reloads the window. Your servers and running agents keep working, and the desktop app keeps its connections and preferences. Save any unsent work first.

> **Only use code you trust.** A custom frontend runs with your desktop permissions. It can read conversations, access connected environments and run commands. That includes changes made later by agents and other contributors. Use custom frontends at your own risk. See the [limits on T3 Tools’ liability](https://t3.codes/terms-of-service#liability).

## Watch your agent’s edits live

If your agent is editing T3 Code on the same machine as your desktop app, paste this into its thread.

```text
I want to see your UI edits live in my running T3 Code desktop app.
Reuse the Vite server for the worktree you're editing, or start one
with `vp run dev:web` from that worktree's root. Don't start a backend.
As soon as Vite is ready, run `t3 frontend use <Local URL>` to switch
my app to it, and keep Vite running while you work. If that command is
missing or can't reach the app, send me the URL to paste into
View → Use Custom Frontend… instead. If the app asks me to compare a
fingerprint, send me the one from the Vite terminal and wait for me.
```

**If you’re an agent following this guide**, only switch the app when the user asks for it. If `t3 frontend` is missing or can’t reach the app, send the URL with instructions to open **View → Use Custom Frontend…** in the desktop app, paste the URL, and choose **Trust and Use** if the user trusts the checkout. If the app asks the user to compare a fingerprint, `t3 frontend use` waits for their answer. Run it in the background and send them the fingerprint from the server terminal. This happens for [Tailscale or LAN](#connect-over-tailscale-or-a-lan) addresses, and when a different checkout now runs at your saved localhost address.

## Choose a frontend

Open **View → Use Custom Frontend…** in the desktop app. On Windows and Linux, tap **Alt** to show the menu. Paste a development server URL or a build folder path, then choose **Trust and Use**. T3 Code remembers this choice on this device.

- **Live edits** — In a compatible T3 Code checkout, run `vp run dev:web` and paste the **Local** URL. React and CSS changes usually appear without a page reload. Changes outside a component can reload the whole window.
- **Built files** — Paste the full path to the folder containing `index.html`, such as `~/projects/t3code/apps/web/dist`, or choose **Browse…**. T3 Code watches the folder and reloads when the build changes.

Use a checkout compatible with your desktop app and servers. The URL option requires T3 Code’s Vite plugin. For other build tools, use a build folder.

## Switch from the command line

Run these on the same machine as the desktop app, while it’s open. You can also ask an agent running there to do it for you.

```sh
t3 frontend use http://127.0.0.1:5733     # A development server
t3 frontend use ~/projects/t3code/apps/web/dist   # A build folder
t3 frontend status
t3 frontend restore                       # Back to the bundled frontend
```

`t3 frontend use` switches right away for build folders and `localhost` or `127.0.0.1` servers. T3 Code still asks you to compare the fingerprint for a new server at any other address, including this device’s own LAN or Tailscale address, or when the server at your saved address has a new identity.

## Run your own fork

Check **About T3 Code** for your installed version. If there’s a matching release tag, start your branch from that tag. The installed app supplies the desktop bridge and local server, so a newer frontend can expect features they don’t have yet. When the app updates, [bring your fork up to date](#keep-your-fork-up-to-date).

Follow the [development guide](../operations/00_development.md) to set up Vite+. Start the build from the root of your checkout.

```sh
vp i
cd apps/web
vp build --watch
```

After the first build, choose **View → Use Custom Frontend…** and browse to `apps/web/dist` or paste its absolute path. Leave the command running to rebuild on edits. For a one-off build, use `vp build` without `--watch`.

Keep these parts of the web app intact when customizing it.

- Put `index.html` at the root of the build folder and keep asset URLs relative to the origin, such as `/assets/app.js`. Desktop serves the files at its own `t3code://app` address.
- Keep desktop hash routing so reloading a thread returns you to that thread.
- Let the desktop bridge supply the backend address. Leave `VITE_HTTP_URL` and `VITE_WS_URL` unset. Check that the installed app supports any new bridge methods before calling them.

## Keep your fork up to date

Bring your fork up to date whenever T3 Code updates, or when you want upstream changes. Copy the version from **About T3 Code** and paste this into an agent thread in your fork.

```text
Update my T3 Code fork to match the desktop app I have installed,
version <paste version>, following "Keep your fork up to date" in
docs/user/custom-frontends.md. Keep my changes, and tell me about any
conflicts you resolved before I reload.
```

**If you’re an agent following this guide**, work in the fork’s checkout.

1. Add `https://github.com/pingdotgg/t3code.git` as the `upstream` remote if it’s missing, then run `git fetch upstream --tags`.
2. The release tag is `v` followed by the installed version, such as `v0.1.16-nightly.20261208.5905`. If no such tag exists, stop and tell the user. Their app may be a local or preview build.
3. Commit or set aside uncommitted work, then rebase the fork’s branch onto the tag with `git rebase <tag>`. Resolve conflicts by keeping the fork’s intent while adopting upstream’s new APIs. Never push to `upstream`.
4. Run `vp i`, then `vp run check`, and fix any errors the rebase introduced.
5. Rebuild the way the user runs their fork. For a build folder, run `vp build` in `apps/web`, or restart `vp build --watch`. The window reloads when the new `index.html` lands. For `vp run dev:web`, restart Vite. The window reconnects on its own.
6. Report the new tag, the conflicts you resolved and anything left for the user to check.

## Use your existing T3 Connect sign-in

The desktop app keeps your sign-in when you switch frontends. If your frontend has no T3 Connect settings, it uses the public settings bundled with the desktop app. This works with both `vp run dev:web` and a build folder. You can leave `.env` alone.

If your fork configures its own deployment, supply the full set of Clerk and relay settings, and use a desktop build configured for that deployment too. The installed app only allows sign-in scripts from its own Clerk deployment. T3 Code keeps the two deployments separate. Older frontends need a rebuild from a version that supports desktop defaults.

## Connect over Tailscale or a LAN

On the other machine, run `vp run dev:web --share` for Tailscale and use the HTTPS address of the shared web server. For a trusted LAN, run `vp dev --host <LAN-IP>` from `apps/web` and use the **Network** address. Only expose a development server to people you trust. Prefer HTTPS or Tailscale. Plain HTTP leaves source code and hot reload traffic visible to the network.

Paste the server’s root URL, without a path, pairing code or query string. Compare the fingerprint shown by T3 Code with the one printed in the development server’s terminal. Cancel if they differ. A new identity at a saved address needs your approval again.

## Switch back or recover

**View → Restore Bundled Frontend** clears your saved choice. The desktop app owns this menu, so you can use it even if the custom page is blank or stuck. `t3 frontend restore` does the same from a terminal.

If the current build disappears, the window reloads when `index.html` returns. You can also choose **Try again** after fixing a failed load. Both the load error page and the app’s crash screen offer **Use bundled frontend** to switch back.

If the development server stops, the window keeps the last page it loaded. T3 Code reloads it when the same checkout's server is back. Restarting Vite therefore doesn't drop you back to the bundled frontend. If the saved source is missing or its identity changes at startup, the app also opens with the bundled frontend. The **View** menu still shows the saved source. Once it’s available, reopen **Use Custom Frontend…** and confirm the prefilled value, or restart T3 Code.
