# Custom frontend

The desktop app can load its interface from a folder or a local dev server instead of the copy it ships with. Your backend, threads, settings, sign-ins, and connected environments stay exactly as they are. Only the UI changes.

Use it to:

- Try an agent's web changes against your real projects and threads, in the app you already use.
- Run your own fork of the T3 Code UI every day.

This page is written so you can hand it to a coding agent: "Read `docs/user/custom-frontend.md` and set up a custom frontend from this checkout."

> **Trust**: The interface runs with the app's full access to your machine, including your connected environments and terminals. Load only code you trust, from a server you trust. Plain `http://` to another machine is unencrypted unless it goes over Tailscale, so others on that network could change what loads.

## Before you start

You need a checkout of the T3 Code repository (usually your fork) with dependencies installed (`vp i`; see the [development guide](../operations/00_development.md)).

**Match your app's version.** The UI talks to the backend bundled with your desktop app. If your checkout is newer or older than the app, changes to the wire format can break parts of the UI in confusing ways. Find your version under **About T3 Code** and base your branch on that release's tag:

```sh
git fetch --tags
git switch -c my-ui v<your-app-version>
```

When the app updates, rebase your branch onto the new tag.

## Option 1: Build into a folder (recommended)

Fast at runtime, and closest to what ships. The app watches the folder and reloads the window after each build.

From the repository root:

```sh
cd apps/web
vp build --watch
```

This writes to `apps/web/dist`. The first build takes about half a minute; later rebuilds are faster. Then point the app at the absolute path of that folder, as shown in [Switch frontends](#switch-frontends).

An agent can run a one-off `vp build` after each change instead of `--watch`. The window reloads after each build either way.

## Option 2: Dev server with hot reload

Edits show up instantly without a reload. Expect the app to feel slower than a build: dev mode serves unbundled code.

```sh
cd apps/web
HOST=127.0.0.1 PORT=5799 vp dev
```

Then point the app at `http://127.0.0.1:5799`. Pick any free port.

`HOST` is required: it pins the hot-reload connection to that address. Without it, the page loads but edits do not appear until you reload.

The dev server can run on another machine, such as the one your agents work on. Set `HOST` to that machine's Tailscale or LAN address and point the app at it, for example `HOST=100.101.102.103 PORT=5799 vp dev` and `http://100.101.102.103:5799`. `*.ts.net` names work too. Other hostnames must be added to `T3CODE_DEV_ALLOWED_HOSTS` (comma-separated) (Vite rejects unknown hosts).

## Switch frontends

- **Menu**: **View → Use Custom Frontend…** opens a dialog where you paste a dev server URL or choose a build folder, then choose **Trust and Use**. While a custom frontend is active, the View menu shows its source and **Restore Bundled Frontend** switches back.
- **Command line**: Launch the app with `--custom-frontend=<folder or URL>`. If the app is already running, it switches the open window in place. `--custom-frontend=bundled` switches back.

  ```sh
  # macOS (use your app's name, e.g. "T3 Code (Nightly)")
  open -n -a "T3 Code" --args --custom-frontend="$PWD/apps/web/dist"
  open -n -a "T3 Code" --args --custom-frontend=http://127.0.0.1:5799
  open -n -a "T3 Code" --args --custom-frontend=bundled
  ```

  On Windows and Linux, run the app's executable with the same flag.

The choice persists across restarts until you switch back.

## When something breaks

- **Dev server stopped or folder not built yet**: The window shows **Custom frontend unavailable**. Start the server or finish the build, then choose **Try again**, or choose **Use bundled frontend**.
- **The UI crashes**: The error page has a **Use bundled frontend** button.
- **The window is blank or stuck**: Use **View → Restore Bundled Frontend**, or relaunch with `--custom-frontend=bundled`.

## Keep these as they are

The app loads your build at its own `t3code://app` address and relies on a few things in `apps/web`. If you change them, the custom frontend stops loading or stops reaching the backend:

- **`index.html` at the root of the output folder**, with assets referenced from `/` (Vite's default `base`).
- **How the UI finds the backend.** On desktop, `apps/web/src/environments/primary/target.ts` asks the app for the backend address (`desktopBridge`). Don't replace it with a fixed URL, and don't set `VITE_HTTP_URL` or `VITE_WS_URL`.
- **The desktop bridge contract** (`DesktopBridge` in `packages/contracts/src/ipc.ts`). The bridge comes from the installed app, not your build, so new bridge methods do nothing until the app ships them.
- **Hash routing on desktop.** Reloads keep your place because routes live in the URL hash.
- **The router's error page** (`RootRouteErrorView` in `apps/web/src/routes/__root.tsx`). Keep its **Use bundled frontend** button so a broken build always has a way back.
- **The Use Custom Frontend dialog** (`apps/web/src/components/desktop/CustomFrontendDialog.tsx`). The menu item opens whatever your build shows for it, so keep it if you want to switch sources from the menu.

For T3 Connect sign-in in a source build, copy `.env.example` to `.env` at the repository root before building. It holds the same public identifiers as official builds.

## Limits

- Desktop app only. The web app at `app.t3.codes` and the mobile apps always use their own UI.
- Native menus and system dialogs still come from the app.
