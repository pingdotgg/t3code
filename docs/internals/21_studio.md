# Studio

Studio embeds the web builds of storytold's Craft apps (PhotoCraft, VectorCraft, FigCraft,
FilmCraft, SoundCraft, PdfCraft; Apache-2.0 and MIT) as tabs in a thread's right panel and in a dedicated
`/studio` window, on web and desktop. The mobile apps have no Studio. The server-scoped Labs setting `studioEnabled` (on by default) gates all of it:
the surface, the RPCs, the agent tools and the routing guidance agents get. The install RPC refuses
while it is off. The app route does not read the setting: it keeps serving builds already
installed, which is harmless because they are public files.

## Where the apps come from

- **One mirror, pinned builds.** Builds come from our public mirror `Truly-Free-Inc/hub-studio`:
  release `<app>-v<version>`, asset `<app>-web-<version>.zip`. Each app's version is pinned in the
  catalog in [studio.ts](../../packages/contracts/src/studio.ts); a Hub release decides which build
  every server runs, never upstream. The mirror is public so the server downloads without
  credentials.
- **Mirror zips are not always upstream's bytes.** A zip may be repackaged to fix a build, as
  PhotoCraft 0.24.6 was for its snippets path. Don't "restore" a pin to upstream's asset without
  checking why the mirror differs. A future sync bot vets upstream releases and bumps pins; until
  then, a bump is a reviewed catalog change plus a mirror release.
- **Download on first open, never from the public route.** The first open of an app is an
  authenticated RPC that downloads and unpacks the pinned build into the server's state directory
  ([StudioBundles.ts](../../apps/server/src/studio/StudioBundles.ts)). The app route serves only
  files of a build that finished installing at the pinned version, so an unauthenticated request
  can never start a download or reach an older build.

## Instrument packs

Free SoundFont and SFZ packs for SoundCraft come from the same mirror, listed in its
`packs-catalog-v1/catalog.json` ([StudioPacks.ts](../../apps/server/src/studio/StudioPacks.ts)).

- **The mirror, not the catalog, names the download.** The server builds each URL from the mirror,
  the pack's `tag` and its `asset`, never the catalog's `url`, so `T3CODE_STUDIO_MIRROR_URL` covers
  packs too. The catalog is cached for an hour, and a stale copy is kept while GitHub is unreachable.
- **Installed means verified.** A pack is refused past the catalog's `sizeBytes` (and past 512 MiB
  whatever the catalog says) or on a sha256 mismatch, and nothing is published. A finished pack
  lives in `studio/packs/<id>/<version>/` with a manifest (its catalog entry) and a marker holding
  its sha. A new sha in the catalog means a new install. An SF2's licence files are release assets
  of their own, verified and kept beside it, because FluidR3's MIT notice must travel with the file.
  An SFZ zip carries its own.
- **Same exposure as app files.** Only an agent's call starts a download; the pack route serves only
  finished installs from disk. Like the app route, it is unauthenticated, sends the sandbox CSP and
  `Access-Control-Allow-Origin: *`, and caches immutably, because the packs are public files and the
  version is in the path.
- **Downloads outlive the call.** A download runs in a fiber the service owns, so a caller that
  stops waiting wastes nothing. `studio_open_app` waits at most 40 s, then reports the bytes so far
  and asks for another call. The window then has 240 s to fetch the pack, and the tool's audit
  timeout leaves room for both.
- **Pack types only from packs.** `.zip` is a generic type, so `.sf2` and `.sfz.zip` are not in
  `importExtensions`. The window adds them only for a pack request (`packImports`), fetched from the
  pack route and nowhere else. The pinned SoundCraft predates `soundfont.load` and `sfz.load`, and
  its host `open` only reports a failure after the window has answered, so on that pin a pack
  import reads as done but loads nothing. Packs need the SoundCraft pin that adds instruments.
- **Credits read the disk.** Studio's Credits dialog lists each installed pack's attribution from
  its manifest, verbatim. GeneralUser GS's provenance note is UI copy keyed on its id, because the
  catalog has no field for it.

## Isolation

Craft code, and every document it parses, is untrusted. SECURITY.md's row for preview pages and
renders applies: it must never run script in the Hub's origin or reach Electron IPC. So every response of the app
route, whatever its file type and including 404s, carries CSP `sandbox`
([StudioHttp.ts](../../apps/server/src/studio/StudioHttp.ts)), and the Hub's iframe repeats the
same flags as its `sandbox` attribute. A page gets an opaque origin with no access to the Hub's
origin, session or desktop bridge, whether it is framed in the Hub, opened directly, or a file
(an SVG, `INDEX.HTML` on a case-insensitive disk) the frame was navigated to.

What that costs, and the traps it sets:

- **Upstream's host bridge can't work.** Craft's `?host=parent` mode expects a same-origin parent.
  The server rewrites each `index.html` into page-host mode (`data-host="page"`) and injects a
  relay script ([studioRelay.ts](../../apps/server/src/studio/studioRelay.ts)) that forwards the
  canvas `CustomEvent`s and `window.<app>.request` calls over `postMessage`. If an upstream build
  changes its canvas id or drops `</body>`, the rewrite refuses and the route answers 404 rather
  than serving an app with no bridge.
- **Origins don't identify the frame.** Messages from the app arrive with origin `"null"`, and the
  Hub must post to it with target `"*"`. The Hub accepts a message only when its `source` is its
  own iframe's `contentWindow` and it carries the nonce the Hub put in the frame URL's fragment
  (`#studio-nonce=`), since the frame can be navigated to a page that is not the app
  ([studioHost.ts](../../apps/web/src/components/studio/studioHost.ts)); the relay accepts only
  its parent, from the Hub origin named in `?hub=`. Never relax either check to an origin test.
- **A reload is announced by the relay, not by `load`.** The relay posts `hello` first, and the
  Hub resets the frame's connection there; a reloaded app can be `ready` before the frame's `load`
  event fires. A page that loads without a `hello` is reset at `load`, so the document and
  sign-in are not sent to it again ([studioFrameSession.ts](../../apps/web/src/components/studio/studioFrameSession.ts)).
- **Storage goes through the Hub.** An opaque origin has no `localStorage` or IndexedDB. Don't fix
  that by dropping the sandbox or adding `allow-same-origin`. Instead the relay installs its own
  `window.localStorage`, holding items the Hub keeps per app in its own storage
  ([studioAppStorage.ts](../../apps/web/src/components/studio/studioAppStorage.ts)). The Hub sends
  them in reply to `hello` and saves the page's `storage-set` writes, capped at 256 KB per app.
  `localStorage` is synchronous, so the rewrite makes Trunk's inline module script await the items
  before the app starts. If they don't arrive within a few seconds, the relay installs nothing,
  and the app reports the missing storage itself. Writes made into a memory copy would otherwise
  be lost silently. Preferences are per Hub browser profile, so they don't follow the user to
  another device, and two windows of one app overwrite each other's writes. IndexedDB, the Cache
  API and cookies stay unavailable.
- **Cross-origin assets.** The sandboxed page's module, wasm and worker fetches are cross-origin
  to the server, so app files carry `Access-Control-Allow-Origin: *`. That is safe only because
  the route serves public builds and nothing tied to a session; keep it that way.

## Ownership and sharing

A Studio tab belongs to the thread that created it: its scope (`studioTabScope`) is the owner's
thread key and the tab's surface id, so the app, its session in `studioStore` and its connection
are the owner's wherever the tab is shown. Sharing puts a copy of the surface, with the same id and
an `owner` field naming the owner's thread key, in another thread's panel
([rightPanelStudioSharing.logic.ts](../../apps/web/src/rightPanelStudioSharing.logic.ts)). Both
show the one running app. The copies are the only record of who a tab is shared with, so closing a
copy stops sharing with that thread, and every close path in `rightPanelStore` takes out copies
whose owner no longer holds the tab. Sharing stays within one environment, because a tab's app
answers only its owner's environment. Ownership and sharing persist with the right panel; the
running app is per window.

A thread's panel may show a tab shared with it, but a new document or a different app never goes
into a copy: both the user's open paths (`openStudioTab`) and an agent's `open` switch to a tab the
thread owns, or add one. Closing a copy never asks about unsaved work, since the owner's app keeps
running.

## Keep-alive layer

An app runs only in a mounted iframe, and moving an iframe in the DOM reloads it and loses unsaved
work. So each started tab's app lives in one window-level layer
([StudioKeepAlive.tsx](../../apps/web/src/components/studio/StudioKeepAlive.tsx)), mounted in
`AppRoot` beside the hosted browser pages, for as long as its owner holds the tab. A thread's panel
renders only a slot for the selected Studio tab; the app is laid over the slot's box with a fixed
position that follows `observeResize`, window resize and sheet transitions, the same triggers as
`BrowserSurfaceSlot`, and never a per-frame loop. Without a slot the app is hidden with
`visibility`, keeping its last box, so switching threads, tabs or the thread that shows a shared
tab never reloads it. Layer items are sorted by scope so adding or closing one never moves another.

A hidden app draws no frames, and most apps answer their page API only from
`requestAnimationFrame`: PhotoCraft, VectorCraft, FigCraft and FilmCraft time out on every agent
call to a tab no panel shows (SoundCraft and PdfCraft have their own pump; see PdfCraft below).
So while an agent call to a tab is in progress (`holdStudioAgentWork`, held by the dispatcher
around an open's wait, an import and a request), the layer draws that tab at `opacity: 0.001`
instead of hiding it. Measured in Chromium: `visibility: hidden`, a box outside the viewport or
clipped to a pixel stops the frame, `opacity: 0` throttles it to about one answer a second, and
being covered by the page slows it within seconds. 0.001 changes no 8-bit pixel and keeps full
speed. Never leave unshown tabs drawing between calls: idle is free only while hidden. A file an
import or open posts is read at the app's next frame: when the tab is next shown or called.

A whole window stops drawing too when it is covered or minimized, or is a background browser tab.
On desktop, a window holds background throttling off (`studio-agent`) while any of its agent calls
is in progress. A browser tab can't be kept running, so a window whose timer fires while the page
is hidden says so, and `refusals.ts` keeps that reason in the agent's timeout error.

A tab starts when a slot first shows it or an agent opens it, not when a persisted panel is
restored, so startup doesn't boot every saved app. A tab started before any slot showed it lays out
in a fixed fallback box. A thread pop-out can't show the layer's frame, so its slot offers the way
back to the main window, as hosted browser pages do.

Popping out to the dedicated `/studio` window starts a fresh app instance (a separate page with its
own client); nothing moves across, so save before popping out. The chosen app is remembered per
tab; the open document is not ([studioStore.ts](../../apps/web/src/components/studio/studioStore.ts)).
That page skips the services that must run once per app (hosted browsers, agent-opened previews,
notifications, app-wide notices, composer-draft writers, migrations, the main window's Studio agent
hosts and the keep-alive layer), decided once from its launch URL with `isStudioWindowPage`: the draft store is
persisted but not synced between windows, so a second writer overwrites the main window's drafts.
Gate any new one the same way in [appInit.tsx](../../apps/web/src/appInit.tsx) or
[AppRoot.tsx](../../apps/web/src/AppRoot.tsx). On desktop its preload reports the `studio` window
slot, so it keeps its own split layout.

## Saves

A Save arrives in the browser as bytes. The client trades a write it is allowed to make (the
filesystem write scope, checked on the RPC) for a signed URL that expires in minutes and is bound
to one workspace path and an exact size, then posts the bytes there
([StudioSave.ts](../../apps/server/src/studio/StudioSave.ts)). The write goes through
`WorkspaceFileSystem.writeBinaryFile`, so it gets the same workspace checks as a text save.
Large documents never travel over the WebSocket.

A save asks the user first unless it is a plain Save of the open document, or an agent's export.
An agent's export is any save that arrives while an agent's call to the tab runs, or within a few
seconds after it, that is neither a Save As nor the open document itself. Apps hand over what a
command wrote at their next frame, after answering, hence the grace. It is written unasked beside the document with
`keepExisting`, so it never replaces a file: the server writes under the first free name
("film (2).mp4") with `O_EXCL`. FilmCraft marks no save as an export, so the name decides. A
save the user starts during an agent's call is treated the same way, and that is accepted. Saves stop at 512 MB, and at 50 MB unless the
request arrives on a direct route (`isDirectRouteRequest`: LAN or Tailscale, not T3 Connect or a
public proxy), because a relay or tunnel has its own body limit.

## Agent control

The apps run only in a browser, so agent control runs in a client, not the server. Every Hub
window with Studio on, main or Studio window, connects to the server's `StudioAutomationBroker`
([StudioAutomationBroker.ts](../../apps/server/src/studio/StudioAutomationBroker.ts)) as a host,
one per environment, and reports every tab it runs with its owner thread and the threads it is
shared with (`StudioHostStatus`). With no main Hub window open, agents can't add a tab, and the
error says so.

Routing is by calling thread, never by what a window shows. A request goes only to a host running
a tab the caller owns or that is shared with it; within the window, the dispatcher
([studioAutomationDispatch.ts](../../apps/web/src/components/studio/studioAutomationDispatch.ts))
picks among those tabs with `studioTabScope` (the selected one, else the most recent showing the
app) and checks reachability again. No tab for the caller is an error, never another thread's tab.
`open` with no such host goes to the main window that most recently reported focus (a server-side
sequence), which adds a tab owned by the caller in its own panel and starts it in the keep-alive
layer, even while the user views another thread. `studio_get_status` lists only the caller's own and
shared tabs. An agent's thread is used as is, not the panel a side chat borrows, so its tabs are
its own.

### Studio windows

A dedicated Studio window is a host too, for its one tab (tab id: its `studio-window:<w>` scope),
and reports `window: true`. It has an owner thread only when the user gives it one: opening it
from a thread's Studio makes that thread the owner, and the window's header sets, changes, shares
or clears it. An agent can never claim a window. Ownership and sharing are stored in local storage
by the window's `w` id ([studioWindowOwner.ts](../../apps/web/src/components/studio/studioWindowOwner.ts)),
not in the URL and not in `thehub:studio:v1`, whose whole blob every window rewrites from memory.
Only the opener, before the window exists, and then the window itself write its record, so a
reload keeps it. A window with no owner reports no tab, so nothing routes to it, and the broker
never sends a window `open`'s fallback, since a window can't add a tab. For the same reason an
`open` that would replace the document or app of a window only shared with the caller goes to a
tab the caller owns; `import`, and showing it as it is, stay on the window. The window page is
shell-less, so its host holds the thread shells and projects that `saveTo` and `import` read for
the caller's workspace. On desktop it is already a trusted renderer with the preload; the host
needs only the environment's WebSocket, as in the main window.

When several hosts hold a tab the thread can reach (a tab and a window, or the same tab in two
main windows), the broker picks the host it last sent that thread's `open` or `request` to, while
that host still holds a tab for it; else a focused Studio window; else a main window by focus. So
an agent keeps working where it last did, even after the user moves focus, until that host stops
holding a tab for the thread or closes.

An agent opens only workspace-relative paths, checked in both the tool and the window, because the
document is read through an asset that also takes absolute paths. A path is relative to the calling
thread's workspace, also when the tab is shared from another thread.

An app's host `open` decides by file type whether it replaces the document or adds the file to it
(SoundCraft imports audio and MIDI as a new track). The catalog's `importExtensions` records the
types an app adds, and `studio_open_app`'s `import` is allowed only for those: it sends the bytes
through the caller's tab already showing that app, without touching the tab's document or the
dirty guard. Sending any other type down that path would replace unsaved work behind the guard.

`import` also takes a chat attachment (`attachment`, in place of `path`), named as the agent's
`[Attached file "…"]` line shows it, or by id. The tool looks it up among the calling thread's own
message attachments, the same membership test `t3_thread_send_attachments` applies, before
anything is read or sent, so an attachment another thread sent into this one counts and one only
in another thread never does. Never resolve one by parsing the thread segment of its id: it is
lowercased and cut short. The broker request carries the attachment's id and name, not a path,
and the window reads it through an `attachment` asset URL it mints like a workspace file's. The
name, not the stored file, decides the type in the tool and the window and is the name the app
receives, so the check and the app always see the same type
([attachmentImport.ts](../../apps/server/src/mcp/toolkits/studio/attachmentImport.ts)).

Capabilities differ by app and version: some builds take the files bridge (open and save project
files), some expose the page API (`window.<app>`, which agents drive), some both. Hosts report what
the open app actually answered (`files`, `api` in `StudioTabStatus`), and what agents are told
should come from that report. Never assume a capability from the app's name.

An import takes an `idempotencyKey`. The window, which does the import, adds the file once per
thread and key, and answers a retry with the first call's result, even while the first still
runs, so a retry after a timeout never adds the file twice. The window forgets a failed import, and
the keys don't survive a reload.

`studio_run_command` is an exception to the MCP house standard's REVIEW-08: it has no
confirmation step and no idempotency key. The commands are live edits in an app the user is
watching, with the app's own undo, so whether a save, export or close is appropriate is left to
the agent. Its annotations say so honestly (`destructiveHint: true`, `idempotentHint: false`), and
a timed-out call says it may still have run. Decided by the product owner on 2026-12-22.
`studio_open_app` and `studio_list_packs` keep `openWorldHint: false` although they download: they
fetch only from our own mirror, which is what the standard's TOOL-08 asks for.

A batch (`commands`) runs server-side, one broker request per item, against one deadline that
leaves room inside the tool's audit timeout, so the agent always gets the counts back rather than a
bare timeout. Every item routes by the calling thread like any request, so a batch never leaves the
caller's own or shared tabs. `appId` on a command is checked twice: by the broker against the
caller's tabs in the window it routes to, before sending, and by that window against the tab it
picks. Don't move the check into the tool by matching `hosts`: it can pass while the request goes
to another window or tab.

When an app refuses a command, the tool keeps the app's text and adds advice only where it helps
([refusals.ts](../../apps/server/src/mcp/toolkits/studio/refusals.ts)). An unknown command or a
missing object costs at most one read (`engine.commands` or `document.inspect`) on the same route
and `appId`, inside what is left of the call's deadline; a refusal that already names alternatives
costs none. Never run a suggested command or retry a write to recover: the tool only names real
ids from that read. Window and frame timers answer as refusals, so their wording is classified as
a timeout, never as bad parameters.

Saves the user makes in an app ask first: every Save As, export or write to a new name. An agent's
`studio_run_command` `saveTo` doesn't ask. Those are plain output files, and the agent can already
write the workspace with its own tools. Decided by the product owner on 2026-12-28. The apps have no
file system, so `saveTo` takes the file a command returns as `dataBase64`, and the window that ran
it writes it through the same signed-save flow as the app's own exports (`registerStudioFileWriter`
in [studioConnections.ts](../../apps/web/src/components/studio/studioConnections.ts)). The server
keeps the path inside the thread's workspace and caps the size; a file with that name is replaced.
The bytes stay in the window; the agent gets a marker and the outcome. If the call has timed out
before the write starts, nothing is written.

## PdfCraft

Our PdfCraft build (Truly-Free-Inc/pdfcraft `hub-studio-bridge`) differs from the other apps in ways
the Hub can't see from its catalog entry:

- **Its UI channel can't edit text.** Upstream's `window.pdfcraft` maps to `ui.*`, which runs menu
  commands by id with no parameters. The fork answers `engine.commands`, `engine.execute` and
  `document.inspect` itself, by lending the window's session to PdfCraft's automation tools
  (`text_extract`, `comment_add`, `form_fill`, …) for one call, so edits land in the open document
  with its undo. Tools that take a file path or open, close or create documents are left out (a
  page has no file system); `file.save` and other registry ids still go through `ui.command`.
- **An open adds a tab.** PdfCraft keeps every PDF the Hub sends in a tab of its own, while the Hub
  tracks one document per Studio tab: the last one opened. A save is matched to that document by
  name, so saving an earlier PDF asks where to write it instead of overwriting the later one.
- **Hidden tabs answer through a pump.** Like SoundCraft, the fork runs the app's logic from a
  `MessageChannel` while the iframe draws no frames, so opens, `engine.*`, saves and the dirty
  report work in a hidden tab. A frame never painted leaves egui's 10,000-point default screen, so
  a window capture can't work there: `ui.screenshot` in a tab that has drawn no frame answers with
  page 1 of the active document rendered by `page_render`, with a `note` saying so. The Hub now
  draws a hidden tab while an agent call is in progress (Keep-alive layer above), so this fallback
  and the pump matter mostly where a window can't draw at all.

## FigCraft sign-in

The company fork of FigCraft signs in to the company FigCraft server. The Hub gets its credential
through TruSphere, using the server's Team Relay binding, and hands it to the app over the relay
(`studio.figcraftSession`, then the `sign-in` relay message). Only the company build (a `-tf.`
version, `studioAppSignsIn`) gets the token; an upstream FigCraft build is never signed in.
