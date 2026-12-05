# Fleet usage: one Limits view on every device

Status: **plan signed off 2026-12-04. PR 1 (branch `t3/fleet-usage-limits`) and PR 2 (branch `t3/fleet-usage-host`, stacked on it) are built, approved in review and pushed; neither is merged. PR 3 (branch `t3/fleet-usage-redesign`, stacked on PR 2) is built and under review, not merged. Choosing a host has not yet been run against a real config repo.**

## Problem & Goal

**Goal:** from any Mac, iPad or iPhone, the owner sees one accurate Limits view of every Claude,
Codex and Gemini account, and can see and change which Mac produces it and where each Mac reads
from, without editing a config file.

**Out of scope:** assigning other one-Mac jobs (digest, review queue, check-ins) from the app. That
is the later "fleet manager" step (README goal 4); this workstream builds the first job only.

Today the same view lives in a separate web app outside mTalk. mTalk can already read a CLIProxy
hub, but only after someone types a URL and pastes a key in web Settings; it drops most of what the
hub reports; mobile cannot add a hub; and nothing names one Mac as the owner of the reading.

## Upstream Prior Art

Checked against `upstream/main` at `a542d25f85` and open PRs on 2026-12-04. Issues and Discussions
were not searched (GitHub rate limit).

- Nothing merged or open adds a usage host, hub auto-detection, or a mobile screen for adding hubs.
- Dedupe across environments is being worked on per provider: t3code#48198 (Antigravity), #45253
  (Cursor), #48471 (Muse Code). Hub account rows: #34830 (two hub accounts sharing an email collapse
  into one row), #27901, #44368, #45669, #36317. We adopt these when they merge and do not rebuild them.
- Antigravity limits: #43788 reads `agy -p /usage` a different way; #46232, #48595 open.
- New places that will show limits: #45119 (sidebar preview), #45914 (Codex limits in Providers).

## What the code does today

- Each Mac's server polls its own configured hubs and publishes readings on its config stream.
  Clients never cache hub readings, so they need a live connection to the Mac that read them.
- The Usage page and the iOS/Android widget merge readings from every connected Mac. Accounts with
  an email are already shown once, keyed by provider and email; the freshest reading wins.
- The composer panel, thread details, the `/usage-limits` command and the "resets at" time on a
  rate-limited turn all use the hub of the Mac the thread runs on. A non-host Mac must therefore
  keep reading its own hub.
- The hub reader keeps six fields per account and drops the rest, including request counts, status
  and errors, priority, and Codex credit balance. All of those are in the hub's response today.
- `agy usage --json` already runs, but with a private home folder per provider instance, so it never
  sees the owner's own `agy` sign-in. That is why the tab says "Sign in with Google".
- The fleet profile in the private config repo holds one file per Mac and an owner file. There is no
  fleet-wide setting. Extra fields in the owner file are wiped by the next sync. iOS cannot write to
  the repo.

## Decision

Reuse the existing Usage page, reader, merge and settings; add to them.

1. **Full rows.** Carry the hub's per-account state (requests, failures, status, priority, credits)
   to the account row on web, desktop and mobile. It travels as a separate optional list beside the
   existing account readings, so everything that consumes today's readings (composer panel,
   `/usage-limits`, reset times, pooled bars, widget, older apps) behaves exactly as before.
2. **Detect and add.** Each Mac looks for local hubs and offers them. The same screen exists on
   mobile and acts on a chosen Mac.
3. **Gemini from the Mac's own `agy` sign-in.** An opt-in switch per Mac.
4. **Usage host.** A fleet-wide choice in its own file in the config repo, which older Macs never
   touch. Mac servers sync it and push it to their connected apps. It filters which Mac's hub
   readings the Usage page and the widget show. It never stops a Mac reading its own hub.

## What users will hit

`When`: this build / no change / later / never. `Who`: user asked / agent chose / already existed.
`D#` rows are decisions; the owner said yes to each pick. Revised after review by five models; see "Review" below.

### Outcome A: every account's full state is visible (PR 1)

| #   | Action / case                                                                                                               | What happens                                                                                                                                             | When       | Who             | Type        | Why                                                                                                |
| --- | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | --------------- | ----------- | -------------------------------------------------------------------------------------------------- |
| A1  | Open Usage → Limits on web or desktop                                                                                       | Claude and Codex hub accounts each show: account, plan, weekly and per-model bars, requests and failures, hub status. Ordered by hub priority, then name | this build | user asked      | consequence | Matches the view being replaced                                                                    |
| A2  | Same on iPhone, iPad and Android                                                                                            | Same rows; counts move under the name on narrow screens                                                                                                  | this build | user asked      | consequence | "Everywhere"                                                                                       |
| A3  | Hub marks an account in error (expired sign-in, cooling down)                                                               | The account gets a row with the hub's message in red, with or without bars. Today it has no row, only a name in a notice                                 | this build | agent chose     | consequence | The hub reports status separately from the limits read                                             |
| A4  | Account turned off in the hub                                                                                               | Dimmed row labelled off, no bars. Today it is not shown                                                                                                  | this build | agent chose     | consequence | In the view being replaced                                                                         |
| A5  | Codex account with credits                                                                                                  | Credit balance under the plan                                                                                                                            | this build | user asked      | consequence | In the view being replaced                                                                         |
| A6  | Which account the hub uses first                                                                                            | Shown by order only; no "serving" label                                                                                                                  | this build | agent chose     | consequence | The hub reports priority, not which account is serving                                             |
| A7  | Accounts in error or off, in pooled bars and the widget                                                                     | Not counted, as today                                                                                                                                    | no change  | already existed | consequence | They are not added to the readings those totals use                                                |
| A8  | Grok accounts, HTTP quota sources, other direct sign-ins, "Manage usage" links, hidden-provider filter, tap-to-reveal email | Work as today; other providers follow Claude, Codex and Gemini                                                                                           | no change  | already existed | consequence | Not part of the ask                                                                                |
| A9  | Older mTalk app connected to a newer Mac                                                                                    | Exactly today's view                                                                                                                                     | no change  | already existed | consequence | New data is an optional list older apps ignore                                                     |
| A10 | Composer panel, thread details, `/usage-limits`, reset times on a rate-limited turn                                         | Same as today                                                                                                                                            | no change  | already existed | consequence | They keep reading the existing account list                                                        |
| A11 | How old a reading is                                                                                                        | Each group shows "checked N min ago". A Mac only polls while an app is connected to it and it is not power-limited, so readings can be old               | this build | agent chose     | consequence | Today old readings look current                                                                    |
| A12 | Per-day pace history and "outside use" flags from the old view                                                              | Not shown                                                                                                                                                | later      | agent chose     | consequence | Needs stored history                                                                               |
| A13 | Fix an errored account from the app (sign in again, retry)                                                                  | Not available; the row shows the error and the fix still happens in the hub                                                                              | later      | user asked      | consequence | Follow-up after PR 1; needs its own plan for how sign-in runs on the hub's Mac from another device |

### Outcome B: sources are found, or pointed at, from any device (PR 1)

| #      | Action / case                                          | What happens                                                                                                                                                                              | When       | Who             | Type        | Why                                                                                        |
| ------ | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | --------------- | ----------- | ------------------------------------------------------------------------------------------ |
| B1     | Open usage sources for a Mac that has hubs running     | Hubs found on that Mac are listed with Add; ones already added say Added                                                                                                                  | this build | user asked      | consequence | "It should detect"                                                                         |
| **D1** | Detected hub                                           | **Pick: one click to add.** Alternative: add silently on first detection                                                                                                                  | this build | agent chose     | decision    | Adding stores a key and starts polling                                                     |
| B2     | Hub on another port of the same Mac                    | "Look on another port": the Mac checks that port and reads the key from the hub's own standard key locations                                                                              | this build | user asked      | consequence | "Point it to detect"                                                                       |
| B3     | Hub somewhere else, or key not in a standard location  | Address plus a pasted key, as today                                                                                                                                                       | no change  | already existed | consequence |                                                                                            |
| B4     | Give an arbitrary key-file path                        | Not offered                                                                                                                                                                               | never      | agent chose     | consequence | A paired device could make a Mac read any file and send it to an address that device chose |
| B5     | Wrong key, hub stopped, or hub has no accounts         | Source shows the error it shows today                                                                                                                                                     | no change  | already existed | consequence |                                                                                            |
| B6     | Same screen on iPhone, iPad, Android                   | Pick a Mac, see its detected hubs, add or remove                                                                                                                                          | this build | user asked      | consequence | Mobile has no hub screen today                                                             |
| B7     | Device without permission to manage providers          | Web: read-only. Mobile: the "Limited permissions" notice it shows for provider settings today                                                                                             | this build | already existed | consequence | Existing permission rule                                                                   |
| B8     | Remove a source                                        | Works as today on web; added on mobile. Re-adding is one click                                                                                                                            | this build | already existed | consequence | Every way in needs a way out                                                               |
| B9     | Turn a source off without removing it                  | Not offered, as today                                                                                                                                                                     | no change  | already existed | consequence | Web has Remove only; re-add is cheap                                                       |
| B9a    | Newer app managing a Mac on an older mTalk             | No detection list; address plus pasted key still works                                                                                                                                    | no change  | already existed | consequence | Detection is a new server call                                                             |
| B9b    | Mac has no hubs running                                | "No hubs found on this Mac", with the manual options                                                                                                                                      | this build | agent chose     | consequence | First-run state                                                                            |
| **D2** | Gemini limits                                          | **Pick: per-Mac switch "Use this Mac's own agy sign-in"**, off by default, offered in detection. Alternative: no code; sign in to Antigravity inside mTalk on each Mac                    | this build | agent chose     | decision    | Fork goal is to use the CLIs already signed in                                             |
| B10    | Switch on but `agy` is signed out, too old, or missing | The message mTalk shows today for those states                                                                                                                                            | no change  | already existed | consequence |                                                                                            |
| B11    | Switch turned off again                                | Back to mTalk's own Antigravity sign-in                                                                                                                                                   | this build | agent chose     | consequence | Reverse state                                                                              |
| B12    | What the Gemini rows contain                           | What `agy` reports, as mTalk shows it today: Gemini weekly and 5-hour limits, plus its "Claude and GPT models" group. Rows name the Mac, not an account, because `agy` reports no account | this build | agent chose     | consequence |                                                                                            |
| B13    | Same Google account on two Macs with the switch on     | Two rows, one per Mac, unless a usage host is set (then the host's)                                                                                                                       | this build | agent chose     | consequence | Nothing in `agy`'s output says they are the same account                                   |
| B14    | Gemini accounts held in a hub                          | Not read; noted as unread only when the hub has no readable account, as today                                                                                                             | no change  | already existed | consequence | Hub reader covers Claude, Codex, Grok                                                      |

### Outcome C: one Mac is the usage host, chosen from the app (PR 2)

| #      | Action / case                                                                                                                         | What happens                                                                                                                                                                       | When       | Who             | Type        | Why                                                                             |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | --------------- | ----------- | ------------------------------------------------------------------------------- |
| C1     | Open the fleet panel (web Settings → Environments; mobile Connections, where today the fleet list only appears under Add Environment) | The list includes this Mac, which the web panel leaves out today. Each Mac shows whether this device is connected to it, its sources when connected, and a Usage host badge on one | this build | user asked      | consequence | The fleet file has no liveness, so "online" can only mean "connected from here" |
| C2     | Click "Make usage host", from any device allowed to manage access                                                                     | Saved for the fleet. Apps connected to that Mac update at once; other Macs pick it up on their next fleet sync (5 minutes) and push it to their apps                               | this build | user asked      | consequence |                                                                                 |
| C3     | Device may not manage access                                                                                                          | Badge visible, button hidden                                                                                                                                                       | this build | already existed | consequence | Fleet changes already need that permission                                      |
| C3a    | Device not signed in to GitHub                                                                                                        | Web: the panel asks for sign-in, as today. Mobile: lists only the Macs it is connected to, with the host badge from them                                                           | this build | agent chose     | consequence | The full fleet list comes from the config repo                                  |
| C3b    | Saving the host fails (GitHub sign-in expired, repo unreachable)                                                                      | Error shown; host unchanged                                                                                                                                                        | this build | agent chose     | consequence |                                                                                 |
| C4     | Choose "No usage host"                                                                                                                | Back to all Macs merged                                                                                                                                                            | this build | agent chose     | consequence | Reverse state                                                                   |
| C5     | Host connected, or no Mac connected; host has readable retained hub accounts                                                          | Usage → Limits and the widget show hub and `agy` readings from the host only, under "Read by <Mac>"                                                                                | this build | user asked      | consequence | One source of truth                                                             |
| **D3** | Host asleep, unreachable, never paired with this device, or its hubs return nothing                                                   | **Pick: if any Mac is connected, fall back to connected Macs; with none connected, use retained host readings if readable, otherwise other retained readings. Explain fallback.**  | this build | user asked      | decision    | Preserves the widget's existing expiry without adding a new readings cache.     |
| D3a    | Fallback has no readings                                                                                                              | Existing empty Limits state plus the reason: unreachable with a live connection elsewhere, otherwise unreadable.                                                                   | this build | agent chose     | consequence |                                                                                 |
| C6     | No host chosen, or this Mac is not signed in to GitHub, or the config repo is unreachable                                             | All connected Macs merged, as today. Panel says what to fix                                                                                                                        | no change  | already existed | consequence | Safe default                                                                    |
| C7     | Two connected Macs report different hosts                                                                                             | The more recently saved choice wins                                                                                                                                                | this build | agent chose     | consequence | Macs sync on separate timers                                                    |
| C8     | Environment menu on the Usage page                                                                                                    | Picking a Mac by hand overrides the host for that view                                                                                                                             | this build | agent chose     | consequence | Needed to check one Mac                                                         |
| C9     | Same account also signed in directly on some Mac                                                                                      | Merged into one row; the freshest reading wins, as today, so a row can be newer than the host's                                                                                    | no change  | already existed | consequence | Changing merge precedence is upstream work in progress                          |
| C10    | Thread on a non-host Mac                                                                                                              | Composer panel, thread details, `/usage-limits`, reset times use that Mac's own hub                                                                                                | no change  | already existed | consequence |                                                                                 |
| C11    | Widget                                                                                                                                | Follows the host rule, retaining readings when none are connected; no "Read by" label; refreshes only while open and blanks at the existing 15-minute expiry.                      | this build | agent chose     | consequence | Must agree with the Limits tab                                                  |
| C12    | Two devices change the host at once                                                                                                   | The second save is retried once against the new state; last save wins                                                                                                              | this build | agent chose     | consequence | Today a stale write just fails                                                  |
| C13    | Older app, or older Mac, in the fleet                                                                                                 | Ignores the host and merges all Macs                                                                                                                                               | no change  | already existed | consequence |                                                                                 |
| C14    | Host Mac wiped or retired                                                                                                             | Its old entry stays listed and stays host until another is picked; it behaves as unreachable (D3)                                                                                  | this build | already existed | consequence | Fleet entries are never deleted today                                           |
| C15    | Remove a retired Mac from the fleet                                                                                                   | Not available                                                                                                                                                                      | later      | agent chose     | consequence | Pre-existing gap; belongs to the fleet manager                                  |
| C16    | Use a banked reset credit                                                                                                             | Sent to the Mac whose hub holds the account, as today                                                                                                                              | no change  | already existed | consequence |                                                                                 |
| C17    | Assign other fleet jobs from this panel                                                                                               | Not available                                                                                                                                                                      | later      | user asked      | consequence | Agreed: usage first                                                             |

### Outcome D: Limits reads at a glance, one card per account (PR 3)

From the owner's phone feedback on 2026-12-05: account names were initials only, the session / week /
Fable grouping was hard to read, it was unclear whether numbers meant left or used, and no phone
build could be told apart from another. The owner chose the recommended picks. The rows were then
checked against the code by four reviewers and revised; what changed is listed under the table.

Scope: Claude, Codex and Gemini on Usage → Limits, on mobile, web and desktop.

| ID  | Action / case                                                 | What happens                                                                                                                                                                                                                                       | When       | Who chose       | Type        | Why                                                                                  |
| --- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | --------------- | ----------- | ------------------------------------------------------------------------------------ |
| D1  | Open Limits                                                   | Per provider: a header, a short totals block, then one card per account                                                                                                                                                                            | this build | user asked      | decision    | "Which account do I switch to" is the question the screen answers                    |
| D2  | Totals block                                                  | One text line per pooled window the provider has today (session, week, each model week): label, "N% left", pace, and the next refill ("+N% in…"). No segments. Nothing if there is one account or no pool                                          | this build | agent chose     | consequence | Keeps every pooled total, pace and refill the old cards showed                       |
| D3  | Account card: name                                            | Full email, never masked, on the card and wherever Limits shows that account. No email: the hub name, or the provider instance's own name for an account signed in on a Mac. Two accounts under one email keep today's workspace tag               | this build | user asked      | decision    | Initials and dots did not identify an account. Replaces A8's tap-to-reveal on Limits |
| D4  | Account card: rows                                            | One row per window: label, "N% left", "resets in…", a bar filled by what is left, pace tick and pace text. Web rows gain the pace tick and text they lack today                                                                                    | this build | user asked      | decision    | Removes the left-or-used doubt                                                       |
| D5  | Account whose week is used up but whose session is not        | The session row shows 0% left and when it can be used again, as the pooled session bar does today                                                                                                                                                  | this build | agent chose     | consequence | Otherwise the card says an unusable account has quota                                |
| D6  | Account card: other facts                                     | Kept from PR 1: plan, Codex credit balance, requests and failures, status and "Full error", cooling down, "Mac · source · Checked N ago", and for a Mac sign-in the Macs it is signed in on. Order stays hub priority                              | no change  | already existed | consequence |                                                                                      |
| D7  | Reset credits                                                 | Shown and used on the account card itself, on every client, with the confirm step that exists today                                                                                                                                                | this build | agent chose     | consequence | Web's only way to use a credit was the segment popover D9 removes                    |
| D8  | Account turned off in the hub                                 | Dimmed, labelled off, never any bars, even when another reading matches it                                                                                                                                                                         | this build | already existed | consequence | A4 promised it; `usageRowLimits` returns a matching reading first                    |
| D9  | Pooled segment cards for Claude, Codex and Gemini             | Gone from Limits, with the segment popover (web) and the per-window account screen (mobile) for these providers                                                                                                                                    | this build | user asked      | consequence | Follows D1, D2 and D7                                                                |
| D10 | "Restores N%", "+N%", "N% of the window left"                 | Unchanged wording. Only percentages of quota remaining say "left". One line under the title: "Bars show what is left."                                                                                                                             | this build | agent chose     | consequence | Those numbers are not quota remaining                                                |
| D11 | Gemini from `agy`                                             | One card per Mac, as today, with its windows labelled "Group · window". The provider header names no account count                                                                                                                                 | no change  | already existed | consequence | `agy` reports no account (B12)                                                       |
| D12 | Providers other than these three                              | Shown exactly as today, pooled cards included                                                                                                                                                                                                      | no change  | agent chose     | consequence | Out of scope                                                                         |
| D13 | Email elsewhere (provider settings, thread details)           | Unchanged                                                                                                                                                                                                                                          | no change  | agent chose     | consequence | Only Limits was asked about                                                          |
| D14 | Which build a phone runs                                      | Mobile builds carry their commit and build date; Settings → About shows them. A dev build shows "dev"                                                                                                                                              | this build | user asked      | decision    | Every phone build reported 0.0.1 (1). Mac builds already record both                 |
| D15 | Which build this Mac runs, from About                         | Web and desktop Settings → About show the commit and build date the Mac already records (today only under App Updates)                                                                                                                             | this build | agent chose     | consequence | One place to look on every client                                                    |
| D16 | Reading a device's build from a Mac                           | The app already sends its version on every connect and the server drops it. The server keeps the last one per device, now including the commit, and the Mac's device list shows it. A device that has not connected since this build shows nothing | this build | user asked      | decision    | Lets the owner or an agent check a phone's build without the phone                   |
| D17 | Widget, composer limit panel, thread details, `/usage-limits` | Unchanged                                                                                                                                                                                                                                          | no change  | agent chose     | consequence | Out of scope                                                                         |

Changed after the plan check: the totals block replaced a single "week left" figure (D2); the
blocked-session case was added (D5); reset credits moved onto the card because web has no account
screen (D7); the off-account rule was found to leak bars (D8); `agy` stays one card per Mac (D11);
the build stamp was narrowed because Mac builds already record their commit (D14 to D16).

## Review

Sent the goal and table, without design notes, to GPT 6.1 Sol, GPT 6.0 Astra, Claude Opus 5.5,
Claude Fable 5.2 and Gemini 4 Neon. Changes made from their findings:

- Hub status travels beside, not inside, the readings (A7, A9, A10), because adding off or errored
  accounts to the readings would change routing counts, reset times and the `/usage-limits` offer.
- Arbitrary key-file paths dropped (B4) for the file-read risk.
- "Turn off a source" removed; web never had it (B9).
- Host propagation, permissions, clearing, disagreement and missing GitHub sign-in spelled out
  (C2, C3, C4, C6, C7). "Online" redefined (C1). Retired Macs stay listed (C14, C15).
- Host with failing or empty hubs now falls back like an unreachable host (D3).
- Gemini rows, failures and duplicates spelled out (B10 to B14).
- Grok, HTTP sources and other providers given a row (A8). Reading age shown (A11).
- Fleet panel placement and gaps today (C1, C3a), save failures (C3b), empty fallback (D3a), older
  Macs and first run in the sources screen (B9a, B9b), mobile permission notice (B7).

## Changes made while building PR 1

- **A1:** the hub's per-model numbers are not shown. They are older copies of account-wide limits with
  no reliable identity, and four attempts at choosing which to show were wrong. Rows show the account's
  own reading (for example Weekly and Weekly · Fable). An account with no current reading shows the
  hub's last dated account-level limits.
- **B1:** an added hub appears once, in the configured list. "Detected on this Mac" shows only hubs
  not yet added; looking on an added hub's port says it is already added.
- **B2:** before any key is sent, the listener must look like a hub and belong to the same OS user as
  mTalk. Detection needs the same permission as adding a source. Key files are read from the owner's
  fleet convention; the hub itself defines no standard location.
- **D2:** the switch works whether or not the Antigravity provider is enabled, and hides that Mac's
  reading from mTalk's own Antigravity sign-in while it is on.
- Two workspaces under one email get a row each, told apart by a short workspace id.

## Changes made while building PR 2

- Without GitHub sign-in on mobile, the fleet panel lists connected Macs only (C3a), using the host
  choice those Macs reported. With GitHub sign-in it can list the full published fleet. The panel
  now also lives in Connections; Add Environment remains usable.
- A readable hub account means one with limit windows and no unreadable marker. A connected host
  with no sources falls back to other connected Macs and explains why. Missing source data counts
  as empty too, since the app represents an empty read that way. A brief fallback notice during a
  host restart is accepted. The notice states the reason without claiming another Mac has readings.
- Host choices keep the Mac's label as well as its identity. An unpaired or retired host can still
  be named. A disconnected Mac's last reported choice still counts; the latest save wins.
- With no Mac connected, the host is judged on its retained readings: readable host accounts keep
  the host-only view and Read by label. Otherwise fallback uses other Macs' retained readings and
  says the host has no readable accounts. If there are no readings, the existing empty state stays.
  The widget keeps its retained reading until the existing expiry. Once any Mac reconnects, an
  unconnected host is unreachable and fallback uses connected Macs only.
- The host filter keeps an agy switch marker on Macs whose readings it hides. Their private
  Antigravity reading and sign-in notice stay hidden while that switch is on.
- Choosing environments by hand behaves exactly as if no host were set for that view, including
  showing a disconnected Mac's retained readings. Automatic host selection uses the same enabled
  Macs for badges, Limits and the widget, so disabled Macs' cached choices cannot disagree.
- Saving requires a connected Mac that can manage access and has a working GitHub config repo.
  Web prefers the panel's primary Mac. The saving Mac syncs once if it has not learned about the
  chosen Mac yet. Phone GitHub credentials never write the host file directly.
- A save is dated later than the record it replaces, even if the saving Mac's clock is behind.
  One conflicting write is retried; another failure is shown without changing the local choice.
  Newer saved choices survive older sync results. Clearing the host is a dated choice too.
- Mobile puts No usage host below the fleet list, labelled with the current host's name. It stays
  available for an unreachable host without attaching the action to another Mac's row. Controls
  wrap on narrow screens, and the signed-out list waits until saved credentials have loaded.
- Connect and Connect all use the full saved-environment list on this device, including disabled
  and disconnected Macs. The shared helper builds the saved-ID set; neither client pre-filters it.
  The row's connection text describes the live connection; a saved Mac does not get a Connected pill.
- The fleet rows show source names and errors; editing a source stays in the existing source screen.
  The widget keeps its existing Claude/Codex coverage, refresh behavior and expiry; it applies the
  same host choice to the readings it already displays.

## PR plan

Two PRs, merged in order. PR 1 is useful alone: with no host chosen, every device already shows the
merged view.

- **PR 1: full rows, detection, mobile sources, Gemini switch** (rows A1 to A12, B1 to B14, D1, D2). Medium.
- **PR 2: usage host and fleet panel** (rows C1 to C17, D3). Medium to large: the web panel must add this Mac and the mobile fleet list must move out of Add Environment.
- **Follow-up (owner asked 2026-12-04, not planned yet): fix an errored hub account from the app** (row A13).

Fork hygiene: new code goes in `*/mtalk/usage/`. Upstream-owned files that must change, each with a
`mtalk/FORK-CHANGELOG.md` entry: `providerUsageLimits.ts`, `cliproxyApi.ts`, `UsageLimitSources.ts`,
`packages/shared/src/usageLimits.ts`, the Usage page mount points on web and mobile, the widget
snapshot, the RPC registration files the fleet already edits, and the translation catalogs.

## Local proof

- Unit tests: hub decoding of the new fields from a recorded response; detection against a fake
  listener and key file; host filter in the shared merge (host reachable, unreachable, unset,
  manual override); fleet file write with a stale-write retry.
- Real app, web: isolated dev server pointed at this Mac's two live hubs; screenshot every A and B
  row, including an errored and a turned-off account.
- Real app, mobile: simulator paired to that dev server; screenshot A2, B6, C1.
- Host switching: two isolated dev servers on this Mac standing in for two Macs, against a scratch
  config repo; change the host from each and from the simulator.

**Left to staging:** a real second Mac asleep (D3) can only be shown with a stopped dev server
locally; confirm once on the real fleet after install.

## Changes made while building PR 3

- No product changes from Outcome D. A provider with only off/error rows keeps its header and
  cards without a totals block. The other providers retain their existing pooled views.
- Phone updates pass a fresh commit and date to Expo Constants on every build and verify the
  embedded stamp before installing, including when prebuild is skipped.
- About receives the Mac’s build stamp in the local config snapshot. About reports `dev` for source servers
  instead of borrowing the installed app’s commit. The updater keeps its previous installed-app
  fallback behavior.
- Device versions use the existing session column. There is no authorized-device list on mobile
  to extend. Older clients that omit their version preserve the last known value.
- Catalog generation also finds unrelated pre-existing fork key drift. This build keeps only the
  messages it adds and preserves the other catalogs; the full i18n check still reports that drift.
