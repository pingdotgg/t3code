# T3 Browser Bridge (Zen / Firefox MV3)

A local WebExtension that connects a Zen Browser (or Firefox ≥ 140) profile to a T3 Code
server. The agent opens and drives pages inside an isolated container instead of a server-side
browser.

## Build and load

```sh
cd apps/browser-extension
vp run build
```

For development, load the unpacked build temporarily:
In Zen or Firefox: `about:debugging` → **This Firefox** → **Load Temporary Add-on…** → pick
`apps/browser-extension/dist/manifest.json`. The extension stays loaded until the browser
restarts; rebuild and click **Reload** after code changes.

## Package and sign for permanent install (AMO Unlisted)

Both Zen Browser (by default) and standard Firefox Release reject unsigned `.xpi` packages with
`prevented this site from installing an unverified add-on`. To produce a permanently installable
`.xpi` without listing publicly on AMO, sign it through Mozilla's unlisted channel:

1. Generate API credentials at [Mozilla Add-ons Developer Hub](https://addons.mozilla.org/developers/addon/api/key/)
   (`AMO_JWT_ISSUER` and `AMO_JWT_SECRET`).
2. Build, package, and sign (set a unique `EXTENSION_VERSION` on each submission to AMO, and
   optionally `EXTENSION_GECKO_ID` if you use a custom fork add-on ID):

```sh
cd apps/browser-extension
EXTENSION_VERSION=0.1.0 vp run build
vp run package:xpi
AMO_JWT_ISSUER="user:..." AMO_JWT_SECRET="..." vp run sign:xpi
```

`vp run sign:xpi` submits `dist/t3-browser-bridge.xpi` to AMO API v5 (`channel=unlisted`), waits
for automated signing, verifies `META-INF/mozilla.rsa`, and writes
`dist/t3-browser-bridge-signed.xpi`. Drag that file into Zen or Firefox (or open it via
`about:addons` → **Install Add-on From File…**) for a permanent install.

> Local Zen-only fallback without AMO signing: Zen compiles with `MOZ_REQUIRE_SIGNING=false`, so
> setting `xpinstall.signatures.required` to `false` in `about:config` lets Zen install an unsigned
> `dist/t3-browser-bridge.xpi`. Standard Firefox Release does not honor that preference.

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
AMO_JWT_ISSUER="..." AMO_JWT_SECRET="..." vp run sign:xpi
```
