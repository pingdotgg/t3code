# T3 Connect activity storage

Agent activity (phone alerts and Live Activity cards) shares one Postgres with sign-in, so a stall
caused by activity can lock people out of their machines. This page is the design for moving
activity to its own Worker with one SQLite-backed Durable Object per account.

Accounts move one share at a time. Until an account moves, its object only repeats and compares what
Postgres sends. The [relay runbook](../operations/05_relay-observability.md) covers the settings.

## Two Workers

The **relay** Worker owns accounts, links, credentials, tunnels and sign-in. The **activity** Worker
hosts the account objects (`ActivityAccount`), one object per push token (`PushTokenOwner`) and the
`PermissionWatermark`. It has no Hyperdrive binding, so nothing in it can wait on the Connect
database. The relay calls it, never the reverse, and a failed or slow activity call never fails a
sign-in, a connect, a link or an unlink.

## The permission copy

Postgres stays authoritative for who may publish and who receives. An account object holds a copy.

- **The outbox holds the latest version, not a list of changes.** `relay_activity_accounts` has one
  row per account. Every transaction that changes a link or credential also raises the `generation`
  of each account it affects, in sorted order so two transfers cannot deadlock. The row stays locked
  until commit, so one account's generations follow its commits. This happens for every account,
  even those not copied yet. Otherwise a change made while an account is being added could be missed.
- **The feed sends the whole copy each time.** One statement reads an account's generation and
  permissions, so they match. An object replaces its copy only with a higher generation, which makes
  late, repeated and reordered deliveries harmless. Filling a new account is the same operation.
- **Accounts that lost a permission go first** in each round. Accounts that gained one don't wait for
  them, and an account whose object fails waits until every other one had its turn. When a machine moves between accounts, the old account may keep showing what it already had
  for up to the freshness limit, but it can't receive anything new: the machine's old credential no
  longer works.

## Proving the copy is fresh

An object must stop accepting publishes and sending when it can't prove that its copy is recent. A
heartbeat would only prove that the feed is running. The watermark proves more: it is the answer to
one query, made at time `T`, for every account that still has an undelivered change. So at `T`, every
other account was up to date. A change still inside an open transaction isn't in the answer, but it
also commits after `T`.

The query must read the primary without a cache. It asks for one more account than the watermark can
list, and publishes nothing when there are too many. An account may accept publishes and send only
while the watermark is recent and does not list it, so one broken object blocks only itself. The limit
in code is a little shorter than the promise, because Cloudflare's machines don't share a clock.

When Postgres stalls, the watermark ages out and phone updates stop. That is intended: without proof,
the object cannot know that a machine was unlinked. Hosts get the rate-limit answer they already
understand, and send each thread's latest state once it ends.

## Push token ownership

A push token must reach only the account signed in on that phone. Postgres enforces this with unique
indexes, which separate objects cannot do, so each token has a `PushTokenOwner`, named by a digest of
its provider, type and value.

- **Claim.** Claims are ordered by when the device registered the token, not by when the claim
  arrives. A copied account claims its tokens with their original registration times, so an old copy
  never beats a later registration. The same rule fills in tokens from before claims existed.
- **Release.** A sign-out leaves an empty record with its time, so an old copy can't revive the token.
  A token that a newer copy no longer lists is released as of its own registration, not as of now:
  another account may have registered it since, and its claim may arrive later.
- **Check.** Right before calling APNs or FCM, the sender checks that its claim is still current. A
  push already on its way to Apple or Google can't be recalled.

Every registration claims its token directly, whichever store holds the account. Otherwise a phone
that signs in to an account still on Postgres would leave its old account's object believing it owns
the token. A registration whose claim fails therefore fails too. A claim for Postgres names nobody,
because only an object has to know that a token is its own, and a deleted account must leave no id.

## Replay protection

A host's publish proof is valid for minutes, and applying one twice would bring back an old state. As
in Postgres, the proof ids are stored with the thread, keyed by environment, key and thread. A publish
that changes nothing still records its proof id. A machine that leaves the account takes its content
along, but its proof ids stay until they expire. A machine that comes from another account brings none,
so its new account refuses proofs that could have been signed before the change.

## One sender per account

`relay_activity_accounts.mode` names the sender and travels with the copy, under the same generation.
The rule for every move is that **whoever decides on a publish also delivers it**. Neither store takes
over the other's unsent work, so nothing has to work out whether that work was already sent.

- **To the object.** Relay isolates remember an account's sender for up to 30 seconds, so Postgres can
  still decide a few publishes after the change. The feed waits until that is over, then sends a copy
  that also holds devices, threads and their proof ids. Only publishes the object receives can ring.
  Alerts that Postgres already queued still go out, but its queued cards are dropped, and the object
  sends the current one when it starts.
- **Back to Postgres.** The object stops deciding when it receives the change, finishes the alerts it
  owes, and answers with its devices, threads and proof ids. The feed writes them to Postgres and sets
  the mode in the same transaction, but only if the account is still at the generation the object
  answered for. Anything that changed since, such as a sign-out, makes it ask again.
- **An object that never started says so.** Lowering the share can catch an account between the change
  and its start. Postgres then still has the latest, and must not replace it with the object's copy.
- **There is no way back without the object's answer.** The Postgres state from before the move no
  longer knows which alerts were sent, which proofs were used or which phone has which token. If an
  object can't answer, its account stays paused until it can.

A phone can sign in or out while a copy is under way, and the copy doesn't know. So the object is
told in every mode. It remembers such changes until it starts, and applies the later one.

A machine takes its threads and proofs along when it changes accounts. An account that hands back
leaves them out, and whoever sends for the new account refuses proofs from before the change.

Publishes that arrive during a move are told to retry within seconds.

## Delivery from an object

- **Commit, then acknowledge.** A publish writes the thread, its proof id and any owed alert in one
  transaction before the host gets its answer.
- **The newest card only.** A device is marked as due, and the card is built from the current threads
  when the alarm runs. Five publishes before the alarm send one card.
- **Alarms, never timers.** An object can hibernate before an in-memory timer fires, and preventing
  that is billed for the whole wait.
- **An alert is a saved record, not a difference between two cards.** Deriving alerts from the last
  card, as Postgres does, loses the alert of a thread that didn't fit on it, and can repeat one after
  the card restarts. Its identity is device, thread, phase and time.
- **An alert is claimed before it is sent**, and nothing may wait between the claim and the send.
  Everything that has to be asked, such as who owns the token, is asked first. A clear refusal
  releases the claim, and the alert is retried. Other threads' publishes wait for that retry.
- **An alarm never fails.** The platform gives up on one that does, and a waiting agent sends nothing
  that would set another. It catches everything and sets the next alarm itself.
- **An unknown outcome never rings again.** If a crash or timeout hides the answer, the alert may or
  may not have arrived. A card is sent again without sound. A device with only push notifications
  can miss that alert, because repeating it could ring twice.
- **Everything is checked again at send time:** the watermark, the link, the preferences and the token.

## Presence

Hosts and signed-in clients hold one socket each to their account's object, so that nobody has to
ask what changed. It carries no permission and no content.

- **It is a hint.** A connect never waits for it or is refused because of it. An object that restarts
  loses its sockets without noticing, so a missing socket proves nothing. Only a host whose socket
  was seen closing is reported offline, and clients still ask that host's status once to confirm.
- **One message holds the whole state:** who is online or offline, and two counters that rise when
  the environment list or the join requests change. A client that missed messages compares counters
  after reconnecting. Nothing needs to be replayed.
- **Silence means "keep asking".** An account whose permissions aren't copied hears of no change, so
  its object tells clients nothing at all. A state would make them stop asking for the rest.
- **Clients keep a slow safety check.** While connected they still ask now and then, at a random
  interval. Without a connection they ask as often as before.
- **An open socket must cost nothing.** The runtime answers pings without waking the object, which
  hibernates in between. Deploying the activity Worker drops every socket at once, so clients and
  hosts spread their first retry over two minutes.
- **Sockets outlive the sign-in that opened them.** Nothing tells the object about a sign-out
  elsewhere, so a client's socket is closed after 12 hours. Unlinking closes a host's at once.
- **The request skips the router.** Any middleware that adds a header to an upgrade response loses
  the socket. The relay checks who is calling and tells the object, which never sees the token.

## Publishing over presence

A host can send its signed updates over its socket instead of as requests. That removes the relay and
its database lookup from every publish. The object decides, and tells the host whenever it changes:

- **`socket`** once the object is the account's sender. The update is the same signed proof as a
  request, checked by the same code, with the same replay protection. An open socket is not proof
  enough: the credential must also still be in the permission copy.
- **`paused`** while the account has no phone. Nobody would see the activity, so hosts keep each
  thread's latest state and send it when a phone registers. The object keeps the threads it has, so a
  phone that signs out and in again is not alerted twice.
- **`http`** otherwise. A host that hears nothing also publishes this way, so it works with any relay.

A host that loses its socket goes back to requests at once, except when it was paused: it waits five
minutes for the next socket. Otherwise every deploy would turn all paused hosts into requests.

An answer lost with the socket leaves the host unsure, so it sends the state again. The object already
has that alert, and doesn't ring twice.

Each host has its own publish limit. Presence and permission changes don't count towards it, and don't
wait behind a busy host.
