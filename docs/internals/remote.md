# CodeShip linked environments

See [05 · remote](05_remote.md) for the shared architecture and procedures.

## Identity is independent of the route

An environment keeps its ID across server restarts and endpoint changes. Saved
connections are local to a client profile; the server's identity and state are
not. A repository identity can correlate clones across environments, but never
routes work between them. A project and its threads belong to one environment;
an agent reaches another environment's threads only through a peer link.
The canonical key follows the `upstream` remote when one exists, so pull request
features target the repository a fork tracks. A fork also reports its own
`origin`, and clients group and label by that, so a fork never collapses into a
checkout of its upstream. Finding a project's copy on another machine, for a
delegated or shared scheduled task, compares every key each side reports, origin
first: a copy of the fork on a machine without the `upstream` remote reports only
its origin.

## Peer links

A [peer link](../../apps/server/src/peer/PeerLinks.ts) lets one environment's
agents work in another. The linking environment signs in to the other's `/mcp`
as an outside MCP client, with a pairing code from it, and keeps that session's
token in its own secret store. The other environment needs nothing new: it
sees one more OAuth client, lists it in Machines & access, and revokes it there.
Unlinking on the linking side only forgets the token.

- **The Linked environments beta (`linkedEnvironmentsEnabled`) gates both
  sides.** Off on the linking side, `PeerLinks.link`, link requests and
  `PeerForwarding.call`/`links` refuse; `readThread`, `waitForThread` and
  `interruptThread` do not, so a remote task already running still completes
  and can still be cancelled. Off on the receiving side, link registrations are
  refused and link sessions get a 403, which the linking side reports as
  retryable so the task's follower waits rather than failing it.
- **A tool runs in a linked environment when its parameters take
  `OrchestratorMcpEnvironmentTarget`** as `environmentId`.
  [`McpToolAccess.toLayer`](../../apps/server/src/mcp/McpToolAccess.ts) sends
  such a call there once the tool's access declaration has checked the caller,
  so a read-only or ended caller is refused before anything is sent. The
  thread or project the call names is checked where it lives. A tool that acts
  as the calling thread itself cannot take a linked environment.
- **Every forwarded call carries the calling agent's modes** in
  `T3-Mode-Limit`, which the receiving `/mcp` only ever narrows the client's
  approved access with. A plan-mode agent therefore cannot start full-access
  work through a full-access link.
- **A forwarded call also carries the calling agent's demand** in `T3-Demand`,
  so a thread it launches or messages there, and the usage that work incurs,
  count toward the work that asked for it. The receiving `/mcp` takes the
  header only from a link client and only as a well-formed demand id; without
  one (an older peer, or a call made outside any thread) the receiving side
  starts a demand of its own.
- **A call refuses arguments the peer's version does not take**, because an
  older peer's `/mcp` decodes parameters with unknown keys ignored and would
  run the call without them. [`PeerMcpClient`](../../apps/server/src/peer/PeerMcpClient.ts)
  checks the arguments against the input schemas the peer's `tools/list`
  advertises, listed once per session and version and again before a refusal.
  A session renewed after a 404 belongs to a peer that may run other code, so
  the call is checked again in it before it is sent, and a list answered in a
  session replaced meanwhile is neither cached nor grounds for a refusal.
  `unknownArgumentDetails` walks only closed structs, so a new field is caught
  only under a struct; records, `allOf` and untyped values are not checked,
  nor is an argument the peer takes only as JSON text, since `tools/list`
  leaves those forms out: a peer on this version refuses unknown keys inside
  it, and an older one drops them. A top-level argument an older version
  satisfies anyway goes in `ignorableArguments`; a nested one always refuses,
  since leaving it out would still send its object.
- **A descriptor's environment id filters addresses; it does not prove
  identity.** The token goes only to an address that reports the linked id, so
  a LAN address that now reports another machine's never receives it. Anything can
  report any id, though, so only addresses from the user's client count as a
  machine's, and never a loopback one, which names whichever machine opens
  it. An address an agent gives is recorded alone, and
  [`linkRequestTarget`](../../packages/client-runtime/src/linkRequest.ts) names
  a machine for it only when the client already reaches exactly one machine
  there. An address alone never moves an unexpired link to another address.
- **All callers on one side share the link's single session on the other**,
  so idempotency keys are hashed with the caller's namespace before they
  leave. Without that, two agents reusing a key would collide on the far side.
- **Each peer MCP POST has a 75 s deadline**, including reading its response
  body. A missed deadline is recorded as a transport failure and fails as
  `no_answer`, as does an HTTP 5xx answer, which a gateway on the route can give
  after the call ran, so delegated work backs off and retries. When no address
  answers as the linked environment, the call is not sent and fails as
  `unreachable`. Worktree launches have 90 s for Git preflight,
  thread pages and PR guide reads have 2 minutes, repository clones have
  270 s for SSH and HTTPS attempts, scheduled task saves and manual runs have
  3 minutes for prompt-file fetches, and PR guide batches have 5 minutes for
  forge checks. T3 Connect still drops idle requests after about 100 s on
  relay routes. Background settings and scheduled-task reads and claims keep
  their separate 20 s budget. Provider re-checks hold `orchestrator_capabilities`,
  `delegate_task` and `create_threads` for at most one wait piece (50 s) per
  request, however many providers it checks (a role's and its fallback, or one
  per thread). A request that arrives while a provider's check runs waits for
  that check instead of starting another. A slower check finishes in the
  background, and the answer says it is still running.
- **A forwarded wait is split into calls of at most 50 s**, because the
  receiving `/mcp` sends nothing while a wait is open and T3 Connect's edge
  drops idle requests after about 100 s. A link's `terminal_write` instead
  watches a command for at most 50 s, after up to 15 s for a shell it opens to
  start, and the agent reads the rest with its cursor.

**A delegated task can run in a linked environment.** Its child is then an
ordinary thread there, so the parent here records the task without a child
thread of its own (`remoteChild` instead of `childThreadId`). A follower in
[`RemoteDelegation`](../../apps/server/src/peer/RemoteDelegation.ts) waits on
that thread and completes the task with `delegated_task.remote.complete`. That
internal command reuses the parent half of a local finalize, so the parent
wakes the same way. Open remote tasks are followed again at startup, which is
also what keeps restart recovery from treating them as abandoned provider work.
The child there is a top-level thread, so nobody there owns its end state: once
the task holds a completed result, the follower settles it through the same link
(the fence allows the threads a link started). It skips a child with a later run,
a queued message or a pending request, since settling would hide or cancel them,
and a refused settle is left to auto-settlement there. A Stop or cancel here of a
task that already holds its result owes its thread there a stop
(`delegated_task.remote.stop`), which the follower sends, so it reaches there after
any settle request already sent; a settle still reading or backing off is cut short.
A cancel's stop goes under the cancel's own key (`remoteChild.stopKey`), which the
other side records once, so a cancel sent again, or one whose stop lost its answer,
stops nothing that started there since; a Stop here gets a numbered key of its own.
A launch that never reached the peer fails here immediately. Once a launch may have
reached it, even a refusal of a retry cannot rule out a live child. A lost answer
allows a resend with the same key. The receiver serializes matching launches from
the first lookup through admission so the retry can replay the original run.
An unreadable reply sends the follower to the preassigned thread. If the peer's
status stays unreadable, the task fails here with a link to the child and leaves it
running. Only an explicit stop or cancellation should stop that child. It cuts
short launch backoff and still reaches a launch that answers after the first stop
(`delegated_task.remote.stop`, keyed by the launch). The
same request sent again launches nothing and returns the task, also while the first
launch is still being sent or failed here, or after it could not start: `delegate_task`
resolves it to the task first accepted for its key, and of overlapping requests that
both get past that, only the one whose record command commits sends the launch.

A task with `isolation: "worktree"` branches its child's worktree there from the
parent checkout's HEAD commit, passed as a SHA `baseRef` with `startFromOrigin`.
`RemoteDelegation` refuses it here only when this checkout has no Git remote, since
then no machine can fetch the commit. Whether the other machine's remotes hold it,
including a commit that only a tag reaches, is for that machine to say. There
`ThreadLaunchService` fetches a SHA base the checkout lacks from the project's remotes
in order: the receiver’s remote that matched the repository first, then the others.
Without a match hint it starts with the primary remote. A remote that fails, on its credentials
or its network, is passed over. A server that refuses a fetch by SHA is asked again
through the branches and tags it advertises. The launch is refused before any thread is
created only when every remote answered and none has the commit. The refusal names
those remotes, and the parent's task fails with it. When a remote failed and none gave
the commit, the check cannot be sure, so the launch goes ahead and preparation reports
that failure in the thread. A project of another repository cannot fetch it at all, so
when `target.projectId` names one (compared by the identity `t3_project_read` resolves),
the worktree starts from that project's default branch instead. Each side reads that
identity from Git. A read that fails, such as Git timing out, fails the task with its
reason instead of passing for a different repository. This is how a Windows-only test
run happens at an exact commit.

With `worktreeCommit`, the target repository must resolve the requested SHA before
launch. The peer must support the requirement, and uses the SHA even if the
project named by `target.projectId` belongs to a different repository. The task
retains that commit and destination for retries. If the SHA is unavailable,
the peer refuses the launch without creating a checkout.

A review pinned this way is recorded on the delegating side, but only the peer can tell
whether its reviewer's first turn was all that happened in its thread. So the peer's
`t3_thread_wait` reports that turn and what it submitted, and the delegating side decodes the
verdict against its own subject, taking the turn only from the run its launch started and only
when the digest of its instruction matches the task sent, since a queued run's message can be
edited there. The launch passes `reviewHead`, which the peer stores so each turn start checks
the reviewer's checkout against it, as a local pinned review's does. `PeerMcpClient` sends no
argument the peer's `t3_thread_launch` does not list, so against a peer too old to report the
turn the task fails here with an update hint and a review that could not be recorded never starts.

For a delegate pinned with `worktreeCommit`, the launch service waits for the
configured setup action and the standard checkout installer under one 10-minute
deadline. The installer writes its PID to `.t3/setup-running` and publishes
`.t3/setup-done` or `.t3/setup-failed` before removing the running marker. The
installer and launch service share the marker names. The launch stops waiting
on timeout while the setup action retains its terminal. Unpinned delegates
honor the action's async setting.

**Linking both ways is one grant made on the linking side.** A link is one-way: the linking
environment's agents reach the other, not the reverse. When the user also lets the other
machine reach this one, [`PeerLinkBack`](../../apps/server/src/peer/PeerLinkBack.ts) mints a
short-lived pairing code _here_ and sends it over the new link to the other environment's
`t3_link_back` tool, which runs `PeerLinks.link` toward this one. The code never passes through
a client or a log, and one not redeemed, including when the call is interrupted, is revoked. The
caller of the linking side must hold every scope the code grants, as for `/api/auth/pairing-token`.

The trust anchor is the full-access grant, nothing else
([`assertMayLinkBack`](../../apps/server/src/mcp/linkOrigin.ts)). Only a peer link with full access
may call `t3_link_back`: it can already run anything on that machine through its agents, terminal
commands and the `t3` CLI included, so linking back gives it no new power. The environment id the
link declared at registration (`peer_environment_id`, signed into its session as `ple`) is the
link's own claim, open to any client that registers, so it is only a hint that narrows the request
to that one environment; the other side still checks that the address answers as it. Linking back
never replaces a link: when the other side already has a link to that environment id, stored or
expired, it refuses (`PeerLinks.link` with `onlyNew`, checked again by the insert), so a client
claiming another machine's id cannot redirect that machine's link. Re-linking is done by hand.

A link card an agent asked for goes through the same service: `peerLinks.answerRequest` returns
how linking back went only to a client that asked for it. An older server answers with nothing, so
a client treats nothing as "not linked back".

## Shared scheduled tasks sync through clients

A shared scheduled task has the same id on every machine, and each machine
runs its own copy. Clients connected to several environments push newer copies
to machines that are behind
([`scheduledTaskSharing.ts`](../../packages/client-runtime/src/scheduledTaskSharing.ts)).
Links only pull: a link paired below full access may not change scheduled tasks
there, so each machine reads its links' copies through the link-only
`t3_shared_scheduled_tasks` tool and applies them itself
([`SharedTaskPull.ts`](../../apps/server/src/scheduledTasks/SharedTaskPull.ts)).
That tool leaves out copies that exclude the asking machine, and records it as a machine that
receives copies: copies reach machines that link here, not only those this machine links to, so a
task may leave out any machine that pulled from here in the last 30 days or is in the project's
machine order. Any reader may call the tool, so only a peer link whose own environment is the one
it asks for is recorded; otherwise anyone could add a machine that a task may then exclude.

The peer-only `t3_shared_task_activity` lookup reads one shared task by ID.
It returns the latest run start, the latest no-work skip completion and the start
of a check in progress. The scheduler measures intervals from check completion.
Private and missing tasks
give the same empty answer. If the peer lacks this lookup, the CLI reports
it as unavailable and never requests the task list.

- **Highest revision wins, per task.** A machine stamps its own edits with
  `max(now, previous + 1 ms)` and its id, and keeps a stamp it receives as-is,
  so every machine settles on the same copy even with skewed clocks.
  `scheduledTasks.applyShared` ignores anything not newer than what it holds,
  so any number of clients can push at once.
- **Deletes leave a deletion record** that spreads to every machine, including
  ones that never had the task. Without it, a machine that was offline during
  the delete would bring the task back.
- **A machine left out drops its copy without a deletion record**, which would
  otherwise delete the task everywhere.
- **A machine with `followSharedScheduledTasks` off stays out of shared-task
  sync.** `ScheduledTaskService.applyShared` returns `stale` (a literal older
  clients already decode, so they record no sync error) without writing tasks,
  deletions, or machine orders; `sharedCopies` returns empty without recording
  the caller; `SharedTaskPull` skips pulling; and new shared saves on that
  machine are refused. Clients leave it out of shared-task sync and machine
  lists. The setting defaults to `true` and is never shared itself.
- **A client never plans from a list it has not loaded.** An unloaded list
  would read as a machine with no tasks.
- **Projects travel as references:** No project, or a repository's canonical
  key that each machine resolves to its own project.

A **one-machine** task runs each occurrence at most once: when the machines
can't settle who has it, none runs it. Its project's machine order is a synced
record of its own. A machine missing from it stores the order with itself and
its linked machines appended, sorted by id (`defaultScheduledTaskMachineOrder`),
and the change syncs like any order edit, so every machine counts the same
members: the stored order minus the machines the task leaves out, plus the
order's witness (`witnessEnvironmentId`) when it names one in the order. A
witness the task leaves out keeps no copy and never runs it, but still answers
claims; other left-out machines are no members, since they may be job machines
that are often off and would make a quorum harder to reach. Interval
occurrences count from the task's creation, not each machine's last run, so
every machine agrees on when one is due.

Who holds an occurrence is a claim in `scheduled_task_occurrence_claims`, keyed
by task and occurrence time, of which every machine keeps a copy. Each machine
reaches a fixed time at its own local hour, so a fixed time's claims name its
wall-clock time without an offset, which each copy reads in its own zone. A
machine claims on its own copy, then on each member's through the link-only
`t3_claim_scheduled_task_occurrence` tool, and runs only while it holds a
quorum of the members' copies (`holdsQuorum`): more than half the votes, or
exactly half including the tie-breaker's copy. Each member has one vote; the
witness has two and is the tie-breaker, otherwise the first member is. Two
groups that can't reach each other can't both hold a quorum, so the occurrence
runs once while a quorum reach each other and on no machine otherwise: with
every link down among three or more members and no witness, or with two members
and the first down, each machine records it skipped, `unconfirmed`. With an
always-on witness and two others, the witness alone, or either other with it,
holds a quorum, and the two others without it never do. The tool writes, so a
read-only link can't record a claim.

The claim rule is `SCHEDULED_TASK_CLAIM_PROTOCOL`. A machine that answers on
another protocol is left the occurrence (`other_version`), but one it can't
reach can't be seen, and a machine that predates the witness counts votes
without it, so across a split the two sides could both run. An order therefore
carries a witness only when every other machine in it answered, for that write,
with a protocol that counts the witness (`unconfirmedWitnessSupport`). A save
asks the machines that are new to the witness and refuses on any it can't
confirm, and checks again in its transaction, so a machine that joined the order
meanwhile is refused too. A machine that adds itself to an order keeps the witness,
but one that also adds machines linked to it, and a carried order that gains
machines, can't wait on the network, so they drop the witness.
Save-time checks can't see a later downgrade: a machine confirmed at write time
that later runs an older version and is cut off from every newer machine can
still run the task alongside them. An older machine still passes the order on
without the witness at the same revision, so a machine that applied such a copy
fills the witness in from one that has it, and clients prefer that copy.

A claim is a compare-and-set. A machine takes a free copy for itself, or one
held by the machine it names in `replaces`: a third machine's copy once the
holder's own copy agreed, and the holder's own copy once the holder gave that
occurrence up (recorded it skipped, `unconfirmed`, `ran_elsewhere` or `other_version`,
or for memory or usage after it claimed) or its run of it failed after reaching a
chat and nobody stopped it. It hands on only
a copy it holds. Age never frees a claim: a holder still claiming or starting
its run looks idle to the machines watching it, and only its own copy knows. A
run cut off before its chat was recorded may have started one, so its failure
frees nothing. A machine without a majority hands what it took to a holder
ahead of it in the order, never behind, so two machines never hand copies to
each other, then watches that holder; seeing no other holder, it releases its
own copy.

Every machine waits its rank times a grace period, asks the machines in the
order (`list_scheduled_tasks`, which also finds a run started without a claim,
such as one on an older version), then claims. The check decodes only the
fields it reads, and only the asked task's entry, so a version that changes any
other field never hides its run. The answer also names the machine's
`SCHEDULED_TASK_CLAIM_PROTOCOL`, raised with every change to how occurrences are
checked, claimed or settled: machines on different protocols can each decide an
occurrence is theirs, and one from before the number runs it outside the claims.
A peer on a different claim protocol can hold the task outside the local
claims. A machine that sees that protocol difference, or a tool-result
failure with verified application version skew, records `other_version`
and names the peer. An unreadable reply without a version comparison leaves
the peer unchecked. A machine that cannot
be reached is left to the claims, which is what lets a later machine take over
from one that is off. Every recheck
while watching asks all the machines again, not only the one watched, since
another may hold a run outside the claims by then. The link listing keeps the
unreadable version as `versionWarning`, in memory, until a listing or a call
sees that machine on another version, and keeps it while it does not answer: a later
readable answer clears `lastError` but not the skew, since the next call may
fail the same way. A peer's last run, no-work skip
and running check each name the occurrence they serve, in the claims' form, and
count only for that occurrence or a later one: a machine that took the previous
occurrence over late starts its run inside this one's window, so start time
cannot tell them apart. A run started by hand or by a webhook serves no
occurrence. Only a peer that names none, on an older version, is judged by
start time, from half an interval before the occurrence (at most 12 hours, and
12 hours for a fixed-time or one-time task). A
machine that finds the occurrence held or running watches that machine, asking
again each grace
period until the run ends or the next occurrence is due (12 hours for a
one-time task), and takes over once the holder's copy agrees. Silence is not an ended run: a busy or restarting machine
misses calls, so a holder that dies mid-run or before it starts costs that
occurrence. A run a restart cut off reports working while its continuation is
pending. Every machine behind a run watches it, so when it ends only the
nearest takes over at once; the others wait their place and ask again, which
finds that machine's new claim. A Stop from the user or an agent leaves an
interrupt request on the run, so its `lastRun` says `stopped` and other machines
treat it as settled. A usage-limit stop that auto-resume later continues still
counts as not finishing.

The majority holds only among members every machine counts. Machines that
count different members can each hold a majority of their own count, and both
run the occurrence. That window lasts until an order change has reached every
machine: a few minutes, and longer when it passes through a machine between
two that don't link to each other. A retired machine left in the order still
counts, so remove it from the order. Waits and watches live in memory; claims
are kept for 30 days, past every watch of their occurrence, since a slow
machine may still ask about an older one after a newer one is claimed. After a
restart, `next_run_at` may hold a check time, so the occurrence is recovered
from the schedule (the latest aligned slot or fixed time at or before it)
before asking. The restarted machine loses the watch, so it asks and claims
again.

A [run condition](../user/project-settings.md#check-before-running) answers
beside `lastRun`, never through it: `lastRun` stays the last real run, because
a linked machine's task list shows it as "Last run". While the command runs, the
task lists `checkingSince`, which a later machine reads as still working. An
occurrence the check skipped is in `lastSkipped`, which counts as finished when
it falls in the occurrence's window; the later machine records `ran_elsewhere`
with that check, so its history says the machine found no work. A machine on an
older version reads only `lastRun`, so it runs an occurrence a newer machine
ahead of it skipped: an extra run, never a missed one. The skip and its run
record are one write, since the record is the evidence other machines read.

A machine judges memory, usage and repo capacity before it claims, so one that
can't start the run leaves the occurrence to the next. A run condition needs no
model, so a task with one claims and runs its check even while its accounts are
out of usage, and judges usage only once the check found work, with memory and
repo capacity again. Judging usage first would let a limited machine skip every
check it holds, and a check-only task, whose check never finds work, would leave
no record of the occurrence anywhere. A holder that skips after the check gives
the occurrence up, so the next machine takes it over.

Clients otherwise read a machine only through their own connection to it. The
exception is a linked machine's task list, which its owner wants to see while that
machine is offline and which no client can fetch then. Each machine stores the last
`list_scheduled_tasks` answer from every link and serves it read-only as
`scheduledTasks.subscribeLinked`
([`LinkedScheduledTasks.ts`](../../apps/server/src/scheduledTasks/LinkedScheduledTasks.ts)).
A failed ask keeps the stored list and records why, and removing a link drops its
list. Clients show only machines they can't read live, and change nothing through it.

## Shared settings follow links

A machine with `followSharedSettings` on keeps the settings in
[`MACHINE_SHARED_SETTING_KEYS`](../../packages/contracts/src/sharedSettings.ts) the same
as the other machines that follow. It serves its versions through the link-only `t3_shared_settings`
tool and pulls its links' every five minutes
([`SharedSettingsPull.ts`](../../apps/server/src/sharedSettings/SharedSettingsPull.ts)), so a
machine that was off when a change was saved catches up, and machines that are not linked to each
other converge by passing versions on. This is not the list in `client-runtime`'s
`sharedSettings.ts`, which only decides which writes a client sends to every connected machine now.

- **The group is the machines that follow, connected or not.** Once any machine is known to follow,
  from live or cached config, a client saving a shared key for all machines sends it only to
  followers; with none connected it saves nothing, since a non-follower must never take it and
  nothing would pass it on. With no follower known it is a plain bulk edit. Web and mobile plan this
  with one function (`planSharedSettingsWrites` in `client-runtime`'s `sharedSettings.ts`). A
  machine that does not follow refuses a stamped write, so racing a client that thought it still
  followed cannot change it through sharing.
- **Following is the trust decision.** A follower takes versions from any linked machine that also
  follows, over its own links, whatever the link's access level, the way shared scheduled tasks sync
  ([`SharedTaskPull.ts`](../../apps/server/src/scheduledTasks/SharedTaskPull.ts)). Turning on
  Follow shared settings is what grants that.
- **A server stamps a change, not a device, where it can.** The client saves the change first on
  one connected follower that serves `server.shareSettings` (capability `shareSettings`; the edited
  machine when it does), which merges it into that machine's values and stamps it by its clock under
  the settings lock, then sends the returned stamp and values to the other followers. A follower
  without the capability gets that stamp with the values in its patch, the only shape it reads.
  While no connected follower has it, during a rollout, the client stamps the change by its own
  clock and sends every follower the whole values, as clients before `server.shareSettings` do. A
  server allows such a client stamp only 30 seconds ahead of its clock, against five minutes for a
  server's, since a device's clock is the one that runs fast and a stamp ahead outranks every change
  the group makes meanwhile. The server cannot tell a server's relayed share from a client's
  forgery; a client with settings write access is trusted with settings either way. Watermarks use
  server clocks, so a device with a wrong clock cannot order a change before or after one it did
  not see.
- **One stamp means one value, passed on as sent.** A version is the key's whole value, never a
  patch, and the server replaces the key with it (`SettingsWritePlan.replace`) instead of merging.
  A machine stores and serves the JSON it received and decodes it only to apply it, so a build
  that does not know a field, or a managed policy, cannot shrink the value it passes on under the
  same stamp. A version this build cannot read at all (a key it does not know, or a value such as a
  newer enum member) is kept pending and served, so a chain of mixed versions still carries the
  change, and it applies once an update here can read it; at most 64 unknown keys are kept. A key
  this build knows to belong to one machine is never taken or passed on, and neither is a key in
  `RETIRED_SHARED_SETTING_KEYS`, whose stored versions the server drops when it starts; without
  that list, a key removed from sharing would be passed between machines forever.
- **Ordering is per key, checked under the settings write lock** (`SettingsWriteHooks.prepare`).
  Each key records its last shared version and, for writes made on this machine alone, a local
  watermark (time and this machine). A version newer than both applies. One newer than the shared
  version but older than the local change is stored and served without applying, so it still
  reaches machines only this one links to, and since it is never pending, nothing applies it here
  later; a setting an administrator locks here is passed on the same way. Pulled versions, pending
  retries and stored versions recheck following under the same lock. Taking another lock around
  `updateSettings` would invert that order and deadlock.
- **Newest `updatedAt` wins, ties go to the larger `origin`, and stamps are never re-dated.** A
  pulled version stamped more than five minutes ahead of this machine's clock waits, unserved,
  until its time (logged once); re-dating it on each pull would let it undo every later save. A
  stamped write that far ahead is refused.
- **A model selection waits, pending and still served, while it cannot run here**: its instance is
  missing, runs another driver than on the machine that saved it (`instanceDriver`), or is turned
  off. It applies once that changes and no local change is newer, on a stamped write and a pull
  alike.
- **The pulling side checks everything**: only a value that decodes as that key's setting is
  applied. A value over 64 KB as JSON, or past 2 MB for one `t3_shared_settings` answer, is left
  out where it is served, pulled or shared, and the pull reads no more of a peer's answer than that
  allows. An answer serves the settings this build knows first, then accounts, then what it only
  passes on, so a full answer drops accounts before settings. Each such problem, like each version
  this build cannot read, is logged once, not on every pull. A peer whose build has no `t3_shared_settings` is skipped quietly
  (`PeerMcpClient.callIfAvailable`).
- **Each provider instance is its own key** (`providerInstance:<id>`), never `providerInstances`,
  so two machines changing different accounts never overwrite each other. Unlike other keys, a
  follower shares every change it makes to an account's shared part, and to
  `providerInstanceFailoverOrder`, with a server stamp (`ownStamp` keeps it newer than any version
  it knows), because accounts are edited one machine at a time. They travel only by pull, never in
  a stamped write. Only drivers whose metadata sets `privateAccountHomes` are shared: their
  `create` gives an added account its own login on each machine with no setting, so a copy never
  runs on that machine's default login (Grok, for one, gets another login only through
  `GROK_HOME`, and two instances on one rotating-token login sign each other out). The config
  fields shared are an allowlist per driver in
  [`sharedProviderInstances.ts`](../../apps/server/src/sharedSettings/sharedProviderInstances.ts):
  a new field stays on its machine until listed. Homes, binaries, launch arguments, `environment`,
  token metadata and local choices such as how an account signs in or its cloud project and region
  never are. A follower that takes a version keeps its own value of everything else and applies
  only the allowlisted fields, ignoring others a peer sends, but passes the JSON on as it came; a
  version that would change a field a managed policy locks here is only passed on. It writes a
  taken account as a change to that one instance (`updateProviderInstance`), never the whole
  `providerInstances` map, so a managed policy vets only that instance and a lock on another account
  cannot refuse it; a version the policy still refuses is passed on and logged once. A new account
  gets no home, so its driver gives it a private one on that machine. Removal is a
  `{ removed: true, driver }` version, taken only where the instance under that id runs that driver;
  a removal from an older build names no driver and is only passed on. A follower deletes the
  definition only when nothing in it is its
  own; one with environment variables or a non-shared config field off its default (a key in the
  secret store, a home, a binary, a mode) is turned off and kept, since deleting it would delete
  those secrets. A removal made on a machine itself always deletes. The login and folders stay
  either way. A built-in instance shares only its name and on/off, is never removed, and a version
  that names another driver under an id here is only passed on. An account version this build
  cannot decode, or one on a driver it does not share, came from a newer build: it waits like an
  unknown key, is logged once, and applies once this machine is updated. Since a peer can make up
  any number of account ids, such versions count toward the 64 unknown keys; an account this build
  reads, on a driver it shares, does not. Accounts that existed before a machine followed are not shared until changed: ids
  made on separate machines (`codex_<uuid>`) do not line up, so sharing them all would give every
  machine a signed-out copy of every other machine's.

## Device settings profile

Client settings are per install, so a user's devices reach the same look through one shared setting,
`deviceSettingsProfile`: a loose, whole-value record of the keys in
[`DEVICE_SETTINGS_PROFILE_KEYS`](../../packages/contracts/src/deviceSettingsProfile.ts) (an
allowlist, so a new client setting is not shared until listed). To the server it is an ordinary
shared key, stored and relayed as sent, which is why it is loose: a newer build's keys pass through
older servers and clients. `applyServerSettingsPatch` replaces it whole, since merging would keep
keys a newer profile dropped.

A device opts in with the client setting `followDeviceSettingsProfile` and reads and writes only its
primary server's profile, and only when that server follows shared settings and reports
`capabilities.deviceSettingsProfile` (an older server would drop the key silently) and
`capabilities.shareSettings`. The device keeps
`deviceSettingsProfileBase`, the portable values it last took or sent, so a change the device made is
told from a profile that arrived since (`planDeviceSettingsProfileSync` in `client-runtime`): the
server's stamps order profiles, and when both sides changed, the profile wins. The base moves only
once every machine saved the device's profile; an interrupted or refused publish stays unsent until
the next change or reconnect, and one that settles after the switch was turned off and on again is
ignored. An empty profile cannot tell "no profile yet" from "this server has not pulled the group's
yet", so a device sends it as a seed (`seed` on `server.shareSettings`): the server stamps it at the
epoch, so it loses to any version a machine holds and spreads only where none exists. Only a server
stamps a seed. A client stamps a change itself only while no follower serves `server.shareSettings`,
and two devices' seeds stamped that way would carry one stamp, so each follower would keep whichever
came first; that write sends no seed, and a pull fills the profile instead. When the
primary keeps a newer profile than the one sent, the device takes that one at once. Mobile has no
primary server and its own preference store, so it does not take part.

## Sums across environments name what they miss

Environments answer at their own pace: a local one in milliseconds, a remote one
over a tunnel seconds later, and one still connecting not at all yet. A view
that adds up several environments, such as Usage or Monitoring, therefore shows
a partial sum for a while. It names each environment it has not counted yet
(waiting or unreadable) next to the numbers, and never shows the partial sum as
the total. Otherwise a longer period can show less than a shorter one, because
its slower answers have not arrived. Every environment the user asked to
connect counts: one that is offline or whose connection failed is named as
unreadable, and Retry reconnects it as well as asking again. Monitoring's
merged views carry the environments they left out
([aggregate.ts](../../packages/client-runtime/src/monitoring/aggregate.ts)) and
drop a failed refresh's old answer. Usage keeps its per-environment statuses
beside the merged totals ([usage.ts](../../apps/web/src/state/usage.ts)) and
counts a failed rescan's last values while saying so, so its screen checks
them itself.

A list merged from several environments keeps each environment's own order and
only chooses whose next item comes first, by the sort key each server sends
with its items. Keys computed on the client could disagree with a server of
another version, and a longer list would then reorder the rows a shorter one
showed. Each environment sends its list a page at a time, and the merge reads
an environment's next page only once the rows shown need it. Pages are read by
offset, so every page of a list asks about a period with a fixed end: a server's
own now would move between pages and let a chat in without the change notice
that reloads the list. The merge stops where a
page still loads, since that environment's next row could come before any
other's, and where a page is read again after a change or a failure: its old
answer next to pages already answered again would skip or repeat the rows that
moved between them, and its old failure would leave out an environment that may
be answering now. Only such a page keeps the rows already shown on screen, with
their own notes, and only while the list asks about the same period, filters and
environments, so they are still true of it, and either has fewer rows or reads
again a list that awaited no page, whose pages answer one by one. Rows from an
environment that list could not ask yet are news and replace it at once. One it
asked waits for the list, even with a first answer, since showing that answer
while another environment is read again would drop the other's rows, and one
asked again keeps its old rows or failure until the list answers: its first page
can answer before the later page that failed. A failure those rows did not have
replaces them at once too: rows from one answer under notes from another would
contradict each other, and so do a failure whose reason changed, such as an
offline server that turns out too old to page, and one that cleared with nothing
asking it again, such as an offline server now connecting. A failure the same
list asks again keeps its note, and the Retry button that asked, until it
answers or more rows show, so the button keeps keyboard focus. Retry shows as busy only while every failure it can reach
is asked again, which a note held from an earlier answer cannot show by itself.
An environment counts as asked again only while its own read is in flight, a
page the merge stopped at included, never because a newer answer stopped naming
it: a merge that stops at another environment's page has not reached the failed
one yet. So a failure nothing asks again can always be retried, and Retry is not
offered for one it cannot reach, such as a server too old to page. The merge
leaves out an environment whose later page fails, like one whose first page
fails: its loaded rows would otherwise rank as if they were all it had. Retry
asks again for every page that list has read from each environment it can ask,
not only the pages the latest merge read, because that merge may have stopped
before the failed page, and the pages after a failed one stay cached unread, so
the recovered list would read their old answers. A repeated chat can make the
list read a page past its limit, so the record is the list's own, not its limit.
A refresh runs a cached page even when nothing reads it, so Retry leaves out a
page only a longer list read. Such a page's answer stays true until a chat
changes, and the change notice marks it stale, so Show more reads it again when
it gets there. A failure does not stay true, and a query stays cached a while
after its last reader leaves, so Refresh and Retry, also in an open chat, ask
again every page or overview whose failure a view read, until it answers; a view
that reads it loading again and leaves does not clear it. With no view reading
it, they watch the query until it answers: Show more, or a period chosen again,
would otherwise bring back a failure from before them.
Monitoring asks only servers that report the `monitoringPages`
capability and names an older one as unreadable, because an older server
ignores the page offset and would repeat its first page.
