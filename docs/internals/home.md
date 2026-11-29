# Home

Home is one agent thread per hub that acts with the user's reach across every
project and connected environment. User guide:
[Home](../user/home.md).

## Where it runs and who may act

- Home runs on one server, the hub: the desktop's local server, or a headless
  server started with `T3CODE_HOME_ENABLED=true` (`ServerConfig.homeWorkspaceRoot` is
  present on either). Clients drive the first connected environment whose Home
  is on, falling back to one that offers it, so a hosted web app or another
  desktop can drive Home on another machine. A desktop advertises the root even
  with Home off, which is why "on" wins over "offers". Every advertised Home
  folder is kept out of project pickers: an agent started there acts as Home.
- Its state lives in `ServerSettings.home` so every client gets it with the
  settings stream. Clients cannot patch it: the WebSocket settings update drops
  `home`, and only the Home RPCs and Home's own tools write it.
- The grant is "this thread is `home.threadId`", read on every MCP call in
  `mcp/homeRouting.ts`. Turning Home off or starting fresh revokes the old
  thread's reach at once, then holds its queue (`queue.hold`, under the
  orchestrator's thread lock) and interrupts its active run. Fleet operations
  check the grant again right before they act. No credential carries it.
- Home threads are always full-access. The MCP mode check stops a caller from
  acting on a thread broader than itself, and approvals need the widest mode.
  Every change Home makes, local or relayed, is checked on the hub with
  `readHomeChangeCaller`: a live Home run in full-access/default mode. A user
  who switches Home to plan mode makes it read-only everywhere.
- Home never launches into its own folder. That folder's AGENTS.md tells the
  agent it is Home, so Home must name a project or pass `scratch:true`.
- Home thread ids start with `home:` so any client can label Home's messages
  without knowing which environment sent them.

## Reaching other environments

Every server runs `FleetService`, which executes a fixed set of operations with
the user's reach: no calling-project limit, no deletes. Home's tools call it in
process for the hub, and through `fleet.invoke` everywhere else.

The hub has two routes, chosen per call in `home/FleetBroker.ts`:

- **A desktop window relays.** The hub cannot use the window's credentials: T3
  Connect tokens are bound to a non-extractable renderer key, SSH sessions mint
  per connect, and desktop sessions lack `access:write` to mint narrower ones.
  So the renderer registers with `fleet.connect` and its current list of
  environments, runs each request with `fleet.invoke` over its existing
  connection, and answers with `fleet.respond`. The newest registration wins.
  On macOS the window hides instead of closing while Home is on.
- **A peer link.** An environment no window reaches is called over the hub's
  [peer link](05_remote.md#peer-links) to it, through `t3_fleet_invoke`, a
  tool listed only to peer links that runs the same `FleetService` operation.
  This is what lets a headless hub run Home.

Consequences:

- `fleet.invoke` needs only `orchestration:operate`, which already grants
  everything it does. Older peers without it fail with `environment_unavailable`.
- Results cross both routes untyped and are decoded on the hub per operation
  (`FleetResults`), so the renderer and the peer's tool stay dumb pipes.
- The receiving side of a link checks only the link: a full-access link, and
  full-access/default limits for a change, approvals included. The hub has
  already checked that a live Home run asks, as it does before a window relays.
  A full-access link can already launch a full-access thread, so refusing
  approvals over it would protect nothing.

## Watches

Home is woken by watched thread changes, not by polling. Watches live in
`ServerSettings.home`. Threads Home launches are watched automatically with
reason `launched`.

On desktop the renderer evaluates watches, because it already streams thread
shells from every environment. It uses the same transitions as desktop
notifications (`components/home/homeWatch.ts`), batches events briefly, and
reports them with `fleet.reportWatchEvents`. A headless hub has no such stream
from its peers, so `home/HomeWatcher.ts` polls every 15 seconds instead. It
reads each watched thread by id and takes status, `archived` and `settled` from
that one snapshot. A watch ends only when the thread says so (or its
environment says it does not exist), after any completion or question the same
snapshot earned. `watchAll` lists unsettled threads only to find ones nobody
watches, and a list never ends a watch: pages are separate snapshots of a
newest-first offset cursor, so a thread that moves between them goes missing,
and the list has no archived flag. A thread missing from a list keeps its state
until four lists in a row miss it. Every read has its own timeout, and a failed
or timed-out read keeps that thread's previous state, so one slow peer cannot
stall local wake-ups. `HomeService.report` drops unwatched events, ends watches
on settle or archive, and sends one message into Home's thread with
`mode: "auto"`, which steers an active turn or queues behind it.

Two traps in the watch diff. On desktop, archived threads leave the shell list
instead of showing `archivedAt`, so a watched thread missing from a live
environment's list counts as ended; a cached or offline list proves nothing.
And watching everything may already hold a silent baseline for a thread when its
launch watch arrives, so a launch watch added while the app runs compares the
thread with an empty state the first time it sees it.

The hub picks the id of every thread Home launches, with the
`home-launched:` prefix, and saves the launch watch before the launch starts.
While Home is on, clients skip notifications for prefixed threads. The prefix
travels with the thread, so this does not depend on settings reaching the
client before the thread does; separate streams give no such order.
