# Home

Home is an agent thread on a hub that acts with the user's reach across every
project and connected environment. The user can also create groups: more Homes,
each for one area of work. Every Home has the same reach. Homes differ only in
their folder, their instructions and the threads they watch. User guide:
[Home](../user/home.md).

## Where it runs and who may act

- Homes run on one server, the hub: the desktop's local server, or a headless
  server started with `T3CODE_HOME_ENABLED=true` (`ServerConfig.homeFolders` is
  present on either). Clients drive the first connected environment where a
  Home is on, falling back to one that offers Home, so a hosted web app or
  another desktop can drive Homes on another machine. A desktop advertises the
  folders even with every Home off, which is why "on" wins over "offers".
- Their state lives in `ServerSettings.homes` so every client gets it with the
  settings stream. The default Home is the entry with id `home`. A settings file
  from before groups has a single `home` key, which is read as the default Home
  and replaced by `homes` on the next save. Clients cannot patch Homes: the
  WebSocket settings update drops `homes`, and only the Home RPCs and the Homes'
  own tools write them.
- The grant is "this thread is some Home's `threadId`" (`HomeService.homeOf`),
  read on every MCP call in `mcp/homeRouting.ts`. Turning a Home off or starting
  it fresh revokes only that Home's old thread, at once, then holds its queue
  (`queue.hold`, under the orchestrator's thread lock) and interrupts its active
  run. Fleet operations check the grant again right before they act. No
  credential carries it.
- Home threads are always full-access. The MCP mode check stops a caller from
  acting on a thread broader than itself, and approvals need the widest mode.
  Every change Home makes, local or relayed, is checked on the hub with
  `readHomeChangeCaller`: a live Home run in full-access/default mode. A user
  who switches Home to plan mode makes it read-only everywhere.
- The default Home's folder is `home/` under the base dir. A group's is
  `homes/<id>/`, beside it rather than inside it, because providers also read
  AGENTS.md files in parent folders and a nested group would read "You are
  Home". Removing a group keeps its folder, notes, project and chats, which may
  include chats the user started there. Recreating the same name reuses all of
  them.
- No thread launches into any Home's folder, a removed group's included, and
  every advertised Home folder is kept out of project pickers. `homeFolders` lists every folder under `homes/`, so a removed group's project stays out too. A folder's
  AGENTS.md tells the agent it is that Home, so a Home must name a project or
  pass `scratch:true`.
- Every Home's thread id starts with `home:` so any client can label Home
  messages without knowing which environment sent them. The id does not say
  which Home: settings do.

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
  On macOS the window hides instead of closing while a Home is on.
- **A peer link.** An environment no window reaches is called over the hub's
  [peer link](05_remote.md#peer-links) to it, through `t3_fleet_invoke`, a
  tool listed only to peer links that runs the same `FleetService` operation.
  This is what lets a headless hub run Home.

A window relays to every environment it is connected to, so a window that also
reaches another trust domain (a personal environment beside an engineering hub)
would carry Home across it. `T3CODE_HOME_RELAY_ALLOWED_ENVIRONMENTS` on the hub
draws that line: when set, `FleetBroker` keeps only the listed environments of a
registration, and an empty value relays none. Peer links are not filtered: the
hub's operator configured each one, inside the hub's own trust domain. The value
is read from `HostProcess.Environment`, not `Config`, because Effect's env
provider reads an empty variable as unset, which would turn "relay none" into
"relay all".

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

A Home is woken by watched thread changes, not by polling. Each Home keeps its
own watches in its settings entry. Threads a Home launches are watched by that
Home with reason `launched`, and a chat the user adds to a group is watched with
reason `requested`.

On desktop the renderer evaluates watches, because it already streams thread
shells from every environment. It uses the same transitions as desktop
notifications (`components/home/homeWatch.ts`), batches events briefly, and
reports them with `fleet.reportWatchEvents`. Both paths diff the union of the
watches of every Home that is on (`watchedByAnyHome`), once, so a group adds no
reads. A headless hub has no such stream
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
stall local wake-ups. `HomeService.report` routes events to Homes: each Home
that is on gets one message with the events it watches (or all of them, with
`watchAll`), never an event about any Home's own thread. The message is sent
with `mode: "auto"`, which steers an active turn or queues behind it. Watches
end on settle or archive, only after delivery. A failed wake fails the whole
report so that it is retried, and a Home woken earlier in that report hears the
events twice.

Two traps in the watch diff. On desktop, archived threads leave the shell list
instead of showing `archivedAt`, so a watched thread missing from a live
environment's list counts as ended; a cached or offline list proves nothing.
And watching everything may already hold a silent baseline for a thread when its
launch watch arrives, so a launch watch added while the app runs compares the
thread with an empty state the first time it sees it.

The hub picks the id of every thread a Home launches, with the
`home-launched:` prefix, and saves the launch watch before the launch starts.
Which Home owns the thread is that watch, not the id. While any Home is on,
clients skip notifications for prefixed threads. The prefix
travels with the thread, so this does not depend on settings reaching the
client before the thread does; separate streams give no such order.
