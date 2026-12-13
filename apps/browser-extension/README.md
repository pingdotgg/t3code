# T3 Browser Bridge (Zen / Firefox MV3)

A local WebExtension that connects a Zen Browser (or Firefox ≥ 139) profile to a T3 Code
server. The agent opens and drives pages inside an isolated container instead of a server-side
browser.

## Build and load

```sh
cd apps/browser-extension
vp run build
```

In Zen: `about:debugging` → **This Firefox** → **Load Temporary Add-on…** → pick
`apps/browser-extension/dist/manifest.json`. The extension stays loaded until the browser
restarts; rebuild and click **Reload** after code changes.

`vp run package:xpi` writes `dist/t3-browser-bridge.xpi` for a permanent local install.

## Pair

1. In T3 Code's **Sharing & access**, create a one-time pairing code that includes the
   `browser-bridge:connect` permission.
2. Open the extension popup, enter the T3 server URL (for example `https://t3.example.com` or
   `http://127.0.0.1:3773`) and the pairing code, then **Connect**.
3. The extension exchanges the code for a bearer token and mints short-lived WebSocket tickets
   for the bridge itself. It never reads cookies; the `cookies` permission exists only so
   `tabs.create` can target a container.

## Create the `T3 Agent` container

Click **Create T3 Agent container** in the popup. This creates a Firefox container named
`T3 Agent` and authorizes it for the bridge. Only checked containers are advertised to T3 Code,
and operations aimed at any other container are refused locally.

Use **Pause all agent operations** (the kill switch) to stop new requests immediately and abort
in-flight ones. The domain denylist adds sites the agent may never open.

## Development

```sh
vp run check apps/browser-extension
vp run test
vp run build
vp run package:xpi
```
