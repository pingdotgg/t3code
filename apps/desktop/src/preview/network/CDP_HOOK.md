# E10 — CDP capture/override hook points (design only)

No `Manager.ts` code is changed here. This records the exact places a future
integration should hook, as read from the current checkout.

## Why there is a conflict

`apps/desktop/src/preview/CdpRelay.ts` opens with: `Electron allows one debugger
per webContents; share the manager's attachment.` The manager's single
`BrowserControlSession` (`Manager.ts`, `interface BrowserControlSession`) holds
`wc.debugger` plus an `onMessage(event, method, params)` callback. Playwright and
the server reach that same debugger through `CdpRelay` virtual sessions
(`apps/server/src/preview/DesktopBrowserChannel.ts`); they do not own a second
attachment. Chromium DevTools is different: it takes a real debugger owner, so
Electron cannot give it and the manager a session at the same time.

Guard evidence in `Manager.ts`:

- `ensureControlSession` fails with `PreviewAutomationDevToolsOpenError` when
  `wc.isDevToolsOpened()` and with `PreviewAutomationDebuggerAttachedError` when
  `wc.debugger.isAttached()` (near `if (wc.isDevToolsOpened())`, line ~1105).
- `openDevTools` calls `detachControlSession(wc.id)` before
  `wc.openDevTools({ mode: "detach" })`, and registers `devtools-closed` to call
  `restoreControlSession` (near `export const openDevTools`, line ~2325).
- `PreviewMoreMenu.tsx` exposes this as the optional `actions.openDevTools`
  menu item (near `readonly openDevTools?: () => void`, line 40).

Resolving the conflict (multiplex CDP clients over the manager's session, or
proxy DevTools through a T3-owned panel) is explicitly **out of scope** for this
deliverable.

## Capture hook — `initializeControlSession`

In `Manager.ts`, `createControlSession` → `initializeControlSession` (line
~1173) is where the module attaches:

```ts
wcDebugger.on("message", onMessage);
wcDebugger.on("detach", onDetach);
wcDebugger.attach("1.3");
```

1. Extend the existing `handleDebuggerMessage(method)` / `onMessage` pair (line
   ~1139, ~1144) to route `Network.*` and `Fetch.requestPaused` params to
   `recordEvent(tabId, event)`. `params` is `Record<string, unknown>`, so decode
   fields defensively. `tabIdForWebContents(webContentsId)` (line ~1048) maps the
   Electron id to the tab key used by the registry.
2. Immediately after `wcDebugger.attach("1.3")` in `initializeControlSession`,
   send `Network.enable` on the **same** `control.debugger`. Send `Fetch.enable`
   only while at least one override exists for that tab, and refresh its URL
   patterns when overrides change. Both domains must be re-sent on every
   re-attach: `restoreControlSession` (line ~2623, reached after
   `devtools-closed` and in `ensureControlSession` there) and
   `recoverDetachedControlSession` (line ~2669) are the two paths already used to
   restore `Emulation.setEmulatedMedia`; the network hook belongs alongside them.
3. Map CDP events to the pure store: `Network.requestWillBeSent` →
   `recordRequest({ id: requestId, url, method, startTimeMs: timestamp * 1000,
   status: null, durationMs: null, resourceType, error: undefined })`;
   `Network.responseReceived` → `updateRequest(id, { status })`;
   `Network.loadingFinished` → `updateRequest(id, { durationMs: (timestamp -
   startTime / 1000) * 1000 })`; `Network.loadingFailed` →
   `updateRequest(id, { error: errorText, durationMs })`.
4. Use `createNetworkInspectionRegistry()` from
   `apps/web/src/components/preview/network/networkState.ts` conceptually as the
   desktop-owned registry (or port the same pure logic into a desktop-local
   module — cross-app imports are not wired today). Key by tab id. On tab
   destruction the `wc.once("destroyed", ...)` path (line ~2161) calls
   `detachControlSession`; dispose the tab's registry entry there, **not** on
   navigation or refresh. Keep request-log clearing explicit in the panel.

## Override hook — `Fetch.requestPaused`

In the same `onMessage` dispatcher, when `method === "Fetch.requestPaused"`:

1. Look up `matchingOverride(tabId, request.url)` from the tab-scoped store.
2. On a hit, call `control.debugger.sendCommand("Fetch.fulfillRequest", {
   requestId, responseCode: status, responseHeaders: [{ name: "Content-Type",
   value: contentType }], body: Buffer.from(body).toString("base64") })`.
3. On a miss, call `Fetch.continueRequest({ requestId })` via that same debugger.
   Exactly one of the two must be called per paused request: leaving a request
   paused stalls both the panel and any Playwright automation riding the shared
   debugger (`CdpRelay`). Gate `Fetch.enable` on `overrides.length > 0` and
   `Fetch.disable` when the last enabled override is removed to keep interception
   off the hot path. Do not use a second `wc.debugger.attach()` for this.

## Data path to the panel

`apps/web/src/components/preview/previewBridge.ts` reads
`window.desktopBridge?.preview`. A future integration needs: a contract type +
bridge event carrying `NetworkInspectorTabSnapshot` (`./types.ts`), desktop
publishing from the registry above, and a menu item / surface toggle next to
`actions.openDevTools` in `PreviewMoreMenu.tsx` to mount
`NetworkInspectorPanel`. The panel is presentational: it takes requests,
overrides and add/remove/toggle callbacks as props and owns no bridge or CDP
code. Its `onAddOverride` etc. should call back into the tab registry so the
desktop `Fetch.enable` patterns are refreshed.

## Persistence contract

Overrides survive a page refresh because the registry lives outside the webview
and its `clearRequests()` deliberately leaves `overrides` untouched. They are
scoped to one tab: `registry.session(tabIdA)` and `registry.session(tabIdB)` are
distinct objects, and `registry.dispose(tabId)` drops only that tab's entries.
