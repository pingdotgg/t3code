# Messaging presence, typing and read receipts

What Messaging (Team Relay chat) shows about other people beyond their messages: whether they
are around, whether they are typing, and how far they have read. Also what it would take to
show who they are in the org (TruSphere directory). Written before the code, per the rule for
new systems; keep it in step when a decision below changes.

## Boundaries

- **The Hub server** (`apps/server/src/teamRelay/`) is the only party with the person's Nostr
  key. It signs and sends presence, typing and receipt events, receives other people's from the
  relay, and forwards decoded state to its clients over the existing chat subscription. Clients
  never see the key or raw events.
- **Clients** (web, desktop, mobile through `packages/client-runtime`) report that the person
  is active, that they are typing, and when they have read up to a message (the existing
  read-cursor action). They render what the server forwards. Shared reducers and the receipt
  computation live in `packages/client-runtime` so mobile can use them unchanged.
- **Team Relay** (separate repo, `Truly-Free-Inc/team-relay`) decides who may send and read each
  event. It needs the changes in [Relay work](#relay-work-not-in-this-repo) before any of this is
  visible to anyone; until then The Hub notices the refusal and stops sending.
- **TruSphere** owns the people directory. See [Org info](#org-info-blocked-on-trusphere).

## Event kinds

| Kind  | Range       | What                       | Tags                                                                                        | Stored                       |
| ----- | ----------- | -------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------- |
| 20315 | ephemeral   | Presence heartbeat         | `status` (`online`, `away`, `dnd`, `offline`), NIP-40 `expiration`                          | Never                        |
| 20316 | ephemeral   | Typing in one channel      | `h` (group id), NIP-40 `expiration`                                                         | Never                        |
| 31013 | addressable | Read receipt (per channel) | `d` = group id, `h` = group id, `e` = last read message, `at` = that message's `created_at` | Yes, newest per author + `d` |
| 30315 | addressable | Custom status (NIP-38)     | `d` = `general`, optional `emoji`, `dnd` = `1`, NIP-40 `expiration`; content is the text    | Yes, newest per author       |

- 20315 echoes NIP-38's 30315 (user status) but is ephemeral: a status that outlives its
  heartbeat is wrong, so nothing keeps it.
- 31013 sits next to the relay's own 31010–31012. One event per person per channel, replaced on
  each read, so storage is bounded by people × channels.
- Confidential DMs (NIP-17) get no typing or receipts: both would tell the relay who talks to
  whom, which gift wraps exist to hide.

## Data model and timing

**Presence.** The server publishes one status for its key:

- `dnd` while the server setting `messagingDoNotDisturb` is on;
- otherwise `away` while `messagingAway` is on (`/away`, only with the `slashCommands` flag);
- otherwise `online` if a client reported activity in the last 10 minutes, else `away`;
- only while at least one client subscribes to Messaging. When the last one leaves it sends
  `offline` once and stops.

Both settings belong to one server, so to one of the person's computers. It sends on every
change, including one made in Settings or by `/dnd` running out, and every 60 s, with `expiration` 150 s ahead. A receiver drops a
status at the earlier of its `expiration` and 150 s after it arrived, so a sender's skewed clock
can't keep someone online. A person with several devices (several keys, `sameAs`) shows the
strongest status across them: `dnd` > `online` > `away` > `offline`.

`@here` is a mention only for someone who is `online` by that rule when it arrives. Each server
remembers in memory which ones reached its person, so one that came while they were away, on Do
Not Disturb or disconnected, or before a restart, counts as an ordinary unread message.
`@channel` and `@everyone` always count as mentions.

Clients report activity (pointer, keys, focus) at most once a minute while the window is
visible. A machine that sleeps stops reporting, so its person turns `away` after 10 minutes; if
the server itself sleeps, heartbeats stop and the person shows `offline` once the last status
expires. That is a deliberate deviation from "asleep = away": an asleep publisher can't say
anything, and showing `away` forever would be a lie.

Bots keep showing `online`. The relay only lets bots post content kinds, and the bot host
already answers whenever it runs.

**Typing.** The composer reports typing at most every 3 s while its text is non-empty. The
server throttles again per channel (3 s) and publishes 20316 with `expiration` 6 s ahead.
Receivers keep each typer for 6 s from arrival and drop them early when their message arrives.
The composer shows "Bryant is typing…", "Bryant and Ada are typing…" or "3 people are typing…".

**Receipts.** The existing read cursor (`setReadCursor`, NIP-78 app data) is NIP-44 encrypted to
the person and the relay shows it only to them, so others can't read it. Receipts reuse the
cursor's trigger instead: whenever a group conversation's cursor moves forward, the server also
publishes 31013 for that channel (deduplicated by message id). Others' receipts arrive with each
history page (`receipts`) and live (`receipt` events). The client computes, for the person's own
last message:

- **DM**: "Seen" with the read time once the other person's receipt `at` reaches the message's
  `createdAt` (cursor rule: at or before counts as read).
- **Group DM**: "Seen" with the latest read time once everyone has read it, otherwise "Seen by N".
- **Channel**: "Seen by N", with who in a hover list.

**Setting.** `messagingReadReceipts` (server setting, default on). Off means the server sends no
receipts and forwards none, so you can't see others' receipts either.

## Privacy

- Presence and typing are never stored: ephemeral kinds, not in the event table, not in
  retention, legal holds or eDiscovery exports.
- Receipts are stored (they must survive a restart to say "Seen") but are reading position, not
  content. The relay should leave kind 31013 out of compliance search and export; see below.
- Presence goes to the people allowed to see the person's profile, the same audience as kind 0.
  Typing and receipts go only to readers of that channel.
- Do Not Disturb is visible to others by design; it also silences notifications on that server's
  clients (existing notification code reads the same setting). A custom status with Do Not
  Disturb turns it on through the server that saved the status, which turns it off again when the
  status clears or lapses. It never turns off a Do Not Disturb the person switched on themselves.
  `/dnd` keeps its end in the same setting, marked `timed`, so a status neither ends nor extends it.
- With the Ping flag `notifications` on, each of a person's servers mirrors both settings to the
  `dnd` and `away` entries of their `notifications` document, and applies newer ones it receives
  (`PingPresence.ts`). A Do Not Disturb that reaches its end is not written there, because
  another computer may have moved that end. Servers with the flag off keep their own.
- Turning receipts off is reciprocal. There is no per-conversation override.

## Relay work (not in this repo)

The relay refuses every kind not in `CHANNEL_CONTENT_KINDS` (`apps/relay/src/ingest.ts`), and
`isEphemeralKind` is defined but unused. Until the relay changes, all three features are inert
in production; The Hub treats an `OK false` for each kind as "unsupported" for the rest of the
session and sends nothing more. The relay needs:

1. **Ephemeral fan-out.** For kinds 20000–29999: authenticate as today, never `insertEvent`,
   and fan out across instances (the current fan-out rides the insert trigger's NOTIFY, so this
   needs its own `pg_notify` with the event JSON; 20315 and 20316 are far under the 8000-byte
   limit).
2. **20315** from people only (not bots or hosts), no `h` tag, delivered like kind 0 (whoever
   may read the author's profile).
3. **20316** with one `h` tag, from a member who may post in that channel or a thread grantee
   at `comment` or above; delivered to that channel's readers.
4. **31013** with one `h` and `d` equal to it, from anyone who may read the channel, stored and
   superseded per (pubkey, `d`); delivered to that channel's readers; excluded from compliance
   search, holds and export.
5. Add 20315, 20316 and 31013 to `docs/kinds.md`.

## Org info (profile cards)

Profile cards follow the shared contract with TruSphere (`trucode.people.cards`): TruSphere owns
the directory and each person's self-edited extras; The Hub only reads them through the server's
TruSphere binding and never gives clients a TruSphere credential.

- **Server** (`apps/server/src/teamRelay/TeamRelayPeople.ts`): one batched card lookup for
  everyone the relay lets this person see, at most 100 keys per call, cached about an hour and
  served stale while it refreshes. A card is refreshed a minute before its signed photo link
  (10 minutes) lapses. When TruSphere answers 404 (flag off), isn't connected or isn't reachable
  with nothing cached, the answer is `relay-only` and clients show today's card; after a 404 or a
  missing binding the server waits five minutes before asking again.
- **Custom status** is stored in TruSphere and also published as NIP-38 kind 30315 (`d` =
  `general`, text in content, `emoji` and `dnd` tags, NIP-40 `expiration`; empty content clears
  it). Every subscription gets current statuses first, then changes, and the newest across a
  person's keys beats the status on a cached card. Expiry is checked on each client too.
- **Time zone**: nothing fills `User.timeZone`, so a person's client writes its own device's zone
  once when TruSphere has none; it can be changed in the profile editor.
- Bots never get a TruSphere lookup; their card comes from the relay's bot registry.

The relay refuses kind 30315 until it adds it next to 20315/20316/31013 (stored, replaced per
author and `d`, readable by whoever may read the author's profile, left out of compliance export).
Until then The Hub treats the refusal like the other kinds above: statuses still show from
TruSphere, they just don't change live.

## How we'll know it's right

- Server tests against the fake relay: presence is sent on change and every heartbeat, expires,
  aggregates across a person's keys, stops after a refusal and on the last unsubscribe; typing is
  throttled to one event per 3 s per channel and expires after 6 s; receipts are published only
  when the cursor moves forward in a group conversation and only with the setting on; others'
  receipts are hidden with the setting off.
- Client-runtime tests for the reducer (expiry by arrival time, typing cleared by a message) and
  the receipt summary (DM, group DM, channel, same-second cursor rule).
- Browser tests: the typing line above the composer, "Seen" under the last own message, the
  presence dot in a DM, and the profile popover.
- In production, once the relay ships its part: two accounts in a DM see each other's dots move
  between online and away within a minute of idling, see typing within a second, and see "Seen"
  after the other opens the DM. Nothing new appears in a compliance export.

## Follow-ups

- Relay work above (separate repo and deploy).
- Relay acceptance of kind 30315 (above).
- Mobile UI: the contracts, reducer and receipt summary are in `packages/client-runtime`; the
  React Native screens don't render presence, typing or receipts yet.
