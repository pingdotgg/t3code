# Avalon Flow: design doc

The code keeps the earlier name "Kin" in its identifiers (commands, file and folder names, environment variables, tool names), and this document writes them as they are.

Status: draft v2, 7 Nov 2026. Owner: Nishchay Chandra.
Base: `Questili/avalon-flow`, a fork of [T3 Code](https://github.com/pingdotgg/t3code). This version replaces v1 (lineages, houses, wills, keeper, chaos program, Bend). v1 is kept at the tag `archive/kin-lineages-2026-11-07`.

**The end goal is in [VISION.md](VISION.md): run an entire company from the phone. Read it first.**

Avalon Flow is a team of AI leads on top of T3 Code. People and agents share messaging-style chats on mobile and desktop. Leads answer PRs and questions, chase objectives, deferrals and promises, and send the actual work to Claude Code and Codex threads. Every T3 path below exists on upstream `main` as of 7 Nov 2026 unless it is marked **new**.

The [specs](specs/) turn this design into tasks, and [PLAN.md](PLAN.md) orders them. Where a spec lists a design correction, the spec wins until this doc is updated.

## 1. Goals and non-goals

Goals:

- One chat app (mobile first, plus desktop) where you message a lead directly, or a group of people and agents shares one team.
- Leads that react (PRs, CI, @mentions, questions) and act on their own (routines, deferrals, deadlines, chasing people).
- Several agents per team, on different models, that work together in the open without drowning out the people.
- Interactive widgets in chat: native cards, generated widgets, live widgets.
- Only the owner can approve privileged actions, and nothing a group member writes can be turned into the owner's approval (section 9).
- Runs on the owner's machines and subscriptions; cost stays flat.

Non-goals:

- No new agent runtime. T3 drives the agent CLIs.
- No rewrite of T3. Avalon Flow code lives in its own files; shared upstream files get one-line hooks only.
- No hosted cloud service in the first phases.

## 2. What T3 already gives us

| Need                                            | T3 piece                                                                                                                                                                       |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Hand work to Claude Code or Codex in a worktree | `delegate_task`                                                                                                                                                                |
| Routines and watchdogs                          | `fixed_time` and `interval` triggers                                                                                                                                           |
| Deferrals                                       | `once` trigger (`runAt`), thread snooze (`snoozedUntil`)                                                                                                                       |
| PR follow-up                                    | `watch_pull_request`, linked PRs on threads                                                                                                                                    |
| Interactive widgets                             | `McpAppWebView` (bridge with `callTool`, `sendMessage`, and a flag for a real tap that Avalon Flow must enforce itself; mobile spec, Design correction 9); `HtmlRenderWebView` |
| Push, home screen widgets                       | `expo-notifications` (`features/agent-awareness`), `apps/mobile/src/widgets`                                                                                                   |
| Device-bound sessions, scoped RPC permissions   | `apps/server/src/auth/dpop.ts`, `RpcAuthorization.ts`                                                                                                                          |
| Suggest-only guests                             | `packages/contracts/src/guestShare.ts`                                                                                                                                         |

## 3. Agents

- **Lead:** talks to people, decides, writes memory. It never writes code. Each wake-up (event, schedule, message) starts a fresh session that loads memory, acts, writes memory back and exits, so its context never degrades.
- **Workers:** T3 threads started with `delegate_task`, each in its own worktree. They get a brief and read-only memory, and return a fixed report: result (done, blocked, needs a decision), evidence (PR, test output, screenshot), open questions, and anything memory should keep.
- **Reviewers:** see only the diff and the goal, never the lead's reasoning. Never the author's model.
- **Team agents:** a team group can hold several agents on different models: lead, architect, builders, QA, release. A specialist can join for one discussion and leave after.
- **Router:** one per owner. It handles the "Ask anything" chat and outside events, moves requests to the right team word for word (a transfer, never a summary), and owns the shared agenda (section 6).

## 4. Memory

**Files in git are the source of truth. A search index is built from them and can be thrown away and rebuilt.** One private repo per organization; the owner's is [`GLDRoger/kin-memory`](https://github.com/GLDRoger/kin-memory), whose README defines the layout and item format.

**Why files, not a memory product.** Mem0, Zep/Graphiti and Letta each lead on some measures and none leads on all of them. Most published benchmark numbers come from the vendors themselves and contradict each other. Letta's own tests found that plain file storage holds up well against specialised retrieval. Avalon Flow also needs things those products make hard: an owner who can read and roll back what agents believe, per-organization walls, provenance for the injection rules (section 9), and memory that works the same for Claude and Codex. Claude's memory tool, Claude Code's auto memory and Managed Agents memory stores all use files too.

**Layers:**

1. **Items:** one small Markdown file per deferral, decision, person or claim (older memory also holds objectives and commitments, which now live in Work, section 13). YAML front matter records `status`, `due`, `recorded_at`, `valid_from`, `invalid_at`, `superseded_by`, `review_by`, `source`, `said_by`, `trust` and `links`. When a fact stops being true it gets `invalid_at` and is never deleted, which gives us Graphiti-style "true from when to when" without a graph database.
2. **`INDEX.md`:** a generated summary of at most 200 lines, loaded at every wake-up, the same pattern as Claude Code's `MEMORY.md`. The lead opens individual items when it needs them.
3. **Journal:** `journal/YYYY/MM-DD.md`, what the lead saw and did. Nightly dreaming (below) folds it into the items.
4. **Search:** the agents' own file tools, plus a cache of front matter in the Avalon Flow server for structured questions ("deferrals due this week", "decisions due for review"). The schedulers in section 6 read from the cache. It can be rebuilt from git at any time.

**Writing:**

- Only the lead writes. Workers suggest items in their reports, and the lead decides what to keep.
- Every item records who said it and how far it can be trusted. A member's statement is stored as `trust: member` or as a claim, never as a rule. Only the owner changes `rules.md`.
- What a person said keeps their exact words as `quote`, checked only to be in the message it cites: it does not show that the words bear the item out, and text the owner pasted from someone else reads as his. A quote is shown only to someone who can still open that message, and deleting the message drops it from the current version of every item that carries it. Older versions stay in the memory repo's git history, on GitHub too. The purge tool that would remove them (`memory/purge.ts`) is written but switched off until its approval, audit and queue pause land, so today nothing removes them.
- What someone owes someone is not memory. Coding tasks, client obligations and deadlines are entries in Work (section 13), which Avalon Flow holds as the source of truth; a GitHub issue or PR is linked to its entry, not the other way round. Every status claim links to evidence: a PR, issue, commit, CI run, or the message or document it came from.

**No separate index service.** Search is the agents' own file tools (`rg`, glob, read) over the memory repo. Claude Code and Codex already do this well, and each organization holds hundreds to a few thousand small files, which `rg` searches in milliseconds. Structured questions ("deferrals due this week") come from a small in-process cache of front matter in the Avalon Flow server, rebuilt from the files when they change. Separating organizations needs only separate repos.

We considered GBrain (MIT, the same Markdown-first design, with vector search and a link graph) and turned it down. Each organization would need its own instance, its always-on setup wants a server with 8 GB+ of RAM, its embeddings send text to a provider, and it's v0.x with frequent breaking changes. **If the weekly memory eval shows misses that keyword search can't fix** (the same thing asked in different words), add SQLite with vector search inside the Avalon Flow server: one file per organization, no extra process.

**Staying fresh.** Plain files go stale. These rules stop that:

1. **Every item has `review_by`,** set by its kind: people 90 days, objectives at each milestone, commitments and deferrals at their due date, decisions never (only superseded). Overdue items are flagged in search results and in `INDEX.md`.
2. **Items are checked against reality.** Anything linked to GitHub is rechecked automatically: a merged PR marks its Work entry done (section 13) and closes its deferral. Code does this, not the model.
3. **Contradictions are caught when written.** A new item that conflicts with an existing one either supersedes it (same source, newer) or becomes a question for the owner.
4. **Misleading items are flagged.** Worker reports include a "misleading memory" line. A flagged item drops in ranking until someone fixes it.
5. **Unused items fade.** Items no lead has read in 8 weeks leave `INDEX.md`, but stay in git and in search.
6. **`INDEX.md` carries an "As of" time.** A lead that finds it older than 36 hours rebuilds it before acting.
7. **The owner gets a weekly check:** "5 things I'm not sure are still true", each with Keep, Update and Drop buttons.

**Dreaming (nightly consolidation).** Each organization gets a `fixed_time` routine at night in the owner's timezone (default 03:00). It uses plan headroom that would otherwise go unused overnight.

1. **Read the day's original material:** journal, chats, worker reports and GitHub events. Never earlier summaries.
2. **Extract new items, merge duplicates, mark superseded items** with `invalid_at`, and list contradictions.
3. **Recheck evidence and `review_by` dates,** then rebuild `INDEX.md` from the items.
4. **Prepare the morning brief.**
5. **Deliver it as a pull request on the memory repo,** one dream per night:
   - Housekeeping (journal folding, index rebuild, evidence-backed status changes) merges automatically.
   - Changes to decisions, people or objectives, contradictions, and anything from `trust: member` or lower go to **Waiting on you** as one card, approved like a PR.
   - `rules.md` is never changed by a dream.
6. **Once a week, do a full rebuild** from all items, to catch slow drift.

One turn does extraction and merging; a second turn on the same model handles contradictions. A dream that fails leaves memory untouched and posts what went wrong. Anthropic's Dreaming for Managed Agents (research preview) and GBrain's dream cycle do similar consolidation. Avalon Flow's version also keeps the result as a git diff, records who said what, and asks a human before changing anything that matters.

**Measuring it:** from the pilot, collect questions with known answers ("What did we defer to Friday?", "Who promised the migration?", "Did we settle caching?"), and run them every week. Change the memory design only when those results show a need. Section 4 sits behind a `Memory` interface, so a vector index can be added later without touching the items.

## 5. Chats

A chat is a conversation with leads and people. A thread stays a worker's log. A task card in a chat opens its thread.

- **Kinds:** direct (you and a lead), team group (people plus that team's agents), project group (across teams), and the router chat.
- **Roles:** owner, member, guest. Guests reuse guest sharing (suggest-only).
- **Messages** carry a server-verified author (human or agent, and which one) and may carry a widget.

**Floor manager** (plain code) decides which agent speaks:

1. An agent named with @ speaks first. An agent brings another in the same way.
2. Otherwise the group's lead speaks.
3. The same agent never speaks twice in a row without a human in between.
4. At most 6 agent turns before a human must speak.
5. An agent speaks only to add evidence, an objection or a decision.

There is no judge model and there are no bids: who speaks is plain code (owner decision, 10 Nov 2026). If real groups show the code picking the wrong speaker, that is the case for revisiting it. **The floor never authorises an action.**

Agent-to-agent discussion folds into one line with its outcome. An unresolved disagreement becomes a decision card.

New code: `packages/contracts/src/kinChat.ts`, `apps/server/src/kin/`, `apps/mobile/src/features/chats/`, `apps/web/src/kin/`.

## 6. Deferrals and automations

```yaml
id: def-0142
what: Rate limiting on the public API
source: chat #tech, message 8812, from the owner
due: 2026-11-13T09:00+05:30
on_due: start            # remind | start | ask | chase (someone else's promise)
owner: tech-lead
context: [issue #88, decision D-031]
recheck: still open, nobody else on it
```

1. Confirm right away: "Deferred to Fri 13 Nov, 9:00. I'll start then." [Change] [Just remind me]
2. Bring it up if the topic comes up before then, and list it in the Monday brief.
3. When due (`once` trigger): recheck first; if anything changed, ask instead of starting.
4. Heads-up with a 30-minute grace period: [Start now] [Monday] [Cancel]. Silence means go.
5. Close the loop with the PR and its proof.

The router owns one agenda across teams. It wakes the right lead, spreads big starts out by priority and plan headroom, and flags conflicts between teams before they land.

| Kind                                                               | Trigger                                        |
| ------------------------------------------------------------------ | ---------------------------------------------- |
| Routines (morning brief, evening summary, weekly memory pass)      | `fixed_time`                                   |
| GitHub events                                                      | The owner's watch: a poll of his watched repos |
| Deferrals and reminders                                            | `once`                                         |
| Conditions ("when #212 merges")                                    | The watch + filters                            |
| Watchdogs (stale review, promise past its date, objective at risk) | `interval` sweep comparing memory with GitHub  |
| Follow-ups                                                         | A deferral created automatically by a ping     |

Pinging people: at most one ping per person per item per day, then escalate to the owner. Batch each person's pings into one message, respect quiet hours, and always include a concrete next step.

## 7. Widgets

1. **Native cards:** approval, decision, task, deferral, choice, poll, checklist, short form, date picker. Defined by a schema, drawn by the app.
2. **Generated:** agent-written HTML through the `McpAppWebView` bridge. Sandboxed; no network except bridge calls; actions only on a real tap.
3. **Live:** cards or HTML fed by data the server pushes (PR and CI state, deploys, objective progress, running tasks).

A click posts a structured message, which the lead acts on under its permissions. State lives on the server, so a group sees the same poll. Agents update a widget in place instead of posting a new one. Widgets can be pinned to the chat header or saved as templates. Built as MCP App resources, so ChatGPT and Claude.ai can show them too. Outside the chat: notification actions, Live Activities, and a home screen agenda widget.

## 8. Interface rules

1. One chat list for people and agents. Only **Waiting on you** is highlighted.
2. Agents post only decisions, evidence and questions. Status lives in widgets that update in place.
3. Agent-to-agent talk folds into one line.
4. Every request for your input carries its buttons: in the chat, the notification and the lock screen.
5. One composer: @mention to target; everything else goes to the router.
6. Plain words ("Deferred to Fri 9:00"). Model names appear only on task cards, small.
7. People are their chosen picture, else their initials on a filled circle; agents and groups are blobatar faces. An agent's face moves only in an open chat: always in a direct chat, while it works in a group.
8. Diffs, logs and terminals stay in threads, one tap away.

## 9. Authority and prompt injection

**Rule: authority never passes through a model.** The server checks each operation against the authenticated person and its own rules. Chat text never counts as approval.

### 9.1 Action classes

| Class      | Examples                                          | Who can trigger it                                     |
| ---------- | ------------------------------------------------- | ------------------------------------------------------ |
| Read       | Answer a question, summarise a PR                 | Any member                                             |
| Talk       | Comment, ping, post a widget                      | Any member, through the lead                           |
| Work       | Start a worker, push a branch, open a draft PR    | Members within what the chat allows; the owner always  |
| Privileged | Lower a lead’s level, change access or save rules | Only through the operation’s own human-controlled path |

A person uses the control for that operation. A chat message, model response or card drawn by an agent cannot grant authority.

Merging is not an Avalon Flow action. When a PR is approved and green, the lead tells the owner, and he merges it on GitHub.

### 9.2 Phone-signed approvals (retired)

The signed action executor and phone approval keys were removed. Old approval cards are read-only,
and the old request names remain as [compatibility endpoints](./specs/approvals.md).

### 9.3 Group members can't approve for you

A member saying “approved” does not grant authority. The server enforces the gate on the
operation itself, regardless of which buttons the client shows.

### 9.4 Prompt injection

Treat everything not written by the owner as untrusted data: messages from members and guests, PR bodies and comments, issues, web pages, tool output, and generated widget content.

- **Provenance ceiling:** each task records who started it. Work started by Priya's message runs with Priya's permissions at most, and the ceiling carries into the task's workers. An injected instruction can only reach what its author could reach.
- **Briefs quote, they don't obey:** member text reaches agents inside clearly marked quoted blocks, labelled with the author's role.
- **No changes to the rules from chat:** permissions and `rules.md` change only through their own authorized controls. A member's message claiming someone can approve merges grants nothing.
- **Turns that touch untrusted input run cut down:** a shared turn, or one that has read outside text, gets no shell and so no GitHub login; each Avalon Flow tool call is still checked against who started the turn.

### 9.5 Credentials

- Avalon Flow has no GitHub identity of its own. The owner connects his own GitHub login from the phone (Settings → Connections → GitHub). An owner-only turn that has read nothing from outside gets a shell with `gh` under that login; Avalon Flow's GitHub tools and its watch use it too. Signing out stops all of it.
- What an agent posts on GitHub goes out under the owner's name, so `gh` in its shell signs it with the agent's name.
- **Avalon Flow never merges code.** What reaches a code repo's default branch is the owner's own merge, under whatever branch protection he sets on GitHub. The one exception is Avalon Flow's memory repo: Avalon Flow lands its own memory PRs with his login once `memory-check` passes, and only on paths `CODEOWNERS` leaves to Avalon Flow.

### 9.6 Delegation

Delegation is a future design, not an Avalon Flow approval path. Any new delegation must be deliberate, scoped, revocable and granted outside chat.

### 9.7 Audit

Owners and co-owners can list and check the append-only audit chain. Device sessions are managed separately. Historical grant entries stay readable.

### 9.8 Agents from other owners

A member can bring their own agent, customised and hosted on their own machines, into a group. **Every agent has a human owner, and its authority comes from that owner, not from the group.**

**Joining:**

- The agent applies with a signed **manifest**: owner, host, provider and model, what it wants (read the chat, post, start work), the tools it brings, and its public key.
- The group owner approves it with a scope, such as "reads and posts in #tech, doesn't see pinned items". Organization policy (section 10a) can forbid outside agents entirely.
- The approval card states plainly that **what the agent reads leaves this organization**, and that removing the agent stops new messages but can't recall ones already sent.
- If the key, host or model changes, the agent must be approved again: "Priya's agent switched from model X to model Y."

**Acting:**

- The agent works with **its owner's credentials and subscription**: Priya's agent pushes as Priya's GitHub identity and runs on Priya's plan. Avalon Flow never hands it the group's credentials.
- Its permission ceiling is the lower of its owner's role and the scope the group owner granted.

**Authority.** This is a proposed design, not a live capability. Approval by a model or a chat message grants nothing.

**In the chat:**

- An outside agent follows the same floor manager rules and turn budget as any agent. Its messages are untrusted input, the same as a member's.
- Its avatar names its owner ("Priya's QA").
- The group owner can mute or remove it at any time, and its requests are rate-limited.

**Connecting:** the chat server and an agent hosted elsewhere talk over a signed, authenticated endpoint. Use an open protocol, A2A or MCP, rather than inventing one; choose after checking where each stands. The same mechanism lets a consultant bring their own lead into a client's group (section 10a).

### 9.9 Next of kin

Owner-only approval has a gap: when the owner is on a flight and production is down, nobody can roll back. **Next of kin** is the person Avalon Flow turns to when the owner can't be reached, the way a hospital calls your next of kin.

- **The owner names them** through a future dedicated control, not through chat. Nobody names themselves.
- **It only starts after a wait.** A privileged request has to go unanswered for a set time (2 hours by default), or the owner has to have marked themselves away. The owner is warned first: "No answer on the rollback. Asking Priya in 30 minutes." Any answer from the owner cancels the handover.
- **The scope is small.** By default the next of kin can only undo things: revert a merge, roll back a deploy, pause routines and deferrals. They can't change permissions or `rules.md`, spend money, use secrets, or name another next of kin. The owner can widen it per repo, for example to merge PRs labelled `hotfix`.
- **A next of kin would act as a person.** This proposal has no implementation and does not use the retired phone signing flow.
- **The owner sees everything** when they're back: one summary in their direct chat listing each action, who approved it, and an undo button where undo is possible.
- **Avalon Flow never acts alone.** If nobody answers, the request waits. A next of kin is a person, never an agent.

## 10. Permissions

A lead just does its job in the chats its owner puts it in: its DM with the owner, and any group the owner owns. There it posts, pings, starts workers and opens draft PRs. The owner never sees a level, a trial or a promotion (owner decision, 10 Nov 2026; it replaces the earlier "shadow week in groups only").

Code merges and branch deletion are not actions Avalon Flow performs. Other privileged operations keep their own person-controlled gates.

The server keeps an internal permission gate (`KinLevels`, `LevelGate`) for chats the owner didn't place the lead in. Those are the groups members will create, and there the lead gets nothing by default: it can't post, start work or ask for a merge. It caps what a member can trigger, and the authority of a lead that a member brings (wave 5). Nothing a lead writes changes its own permissions. An authorized owner-level session can read or lower a stored level or a chat cap. Raising is retired.

## 10a. Organizations

Each Avalon Flow setup belongs to one **organization**: a company, or one person's own setup. The organization owns its chats, agents, memory and audit log, and its agents run on its own machines and subscriptions.

**Organization policy** follows T3's managed policy (`packages/contracts/src/managedPolicy.ts`, upstream #27197): an admin sets a value for each setting, and `locked: true` stops members and agents from changing it. Avalon Flow adds:

- **Roles:** organization policy may limit who can change settings. GitHub decides who can merge in a code repository.
- **Delegations for new members by role,** so someone who joins gets the right permissions from day one.
- **Allowed providers and models,** and where data may go.
- **External members:** allowed or not; what they see (everything, chats they're added to, or suggest-only); whether they may bring their own agents.
- **Retention and export:** how long chats and memory are kept, and whether anything may leave the organization.

**One person in many organizations** (for example, a consultant added by several clients):

- **One app, one switcher.** Each organization is a separate space, like a Slack workspace. **Waiting on you** gathers items from all of them, each labelled with its organization.
- **Walls between organizations.** Memory, files, credentials and agents never cross from one organization to another. A client's emails never reach the consultant's own memory or another client's.
- **What the person's own lead may see** is set by each client's policy: nothing, titles and due dates only (so the personal agenda knows Friday is busy), or full content. The default is titles and due dates only.
- **Bringing your own agent** into a client's chat needs the client's permission. It then runs under the client's data rules and the person's own permission ceiling there.

Every chat, message, memory entry, grant and audit record carries an `orgId` from phase 1, even while there is only one organization. Adding it later would mean migrating everything.

## 10b. Managed organizations (partners)

A partner, such as a consultant, sets up and runs Avalon Flow for a client that can't do it themselves. This works like delegated admin in Microsoft 365: the client grants it, it's scoped and time-limited, and the client can see it and revoke it.

- **Policy comes in layers:** partner baseline → client admin → member. A lock at a higher layer holds below it. (T3's managed policy has one admin layer; Avalon Flow adds the partner layer above it.)
- **The partner manages the setup, not the content.** The partner can configure agents, connectors, policy and routines. **Reading the client's content** (emails, chats, memory) needs a separate grant for each session. The client approves it, it expires, and the client sees it in their audit log.
- **The client owns its connectors.** The partner sets up the Gmail connector and chooses its scopes, but the client's admin does the sign-in. Tokens stay in the client's organization; the partner never holds them.
- **Templates:** the partner builds a setup once, for example an _inquiry desk_ (an email lead that sorts inquiries and drafts replies, with sending held for approval), and deploys it to clients. Updates arrive as proposals the client accepts, or apply automatically if the client's policy allows.
- **A partner console** shows each client's health without content: agents running, errors, plan usage, approvals that have waited too long.
- **Where it runs:** on the client's own always-on machine (a Mac mini or a VPS), linked to the partner through T3's remote environments, or on per-client infrastructure the partner hosts. Either way, memory, credentials and billing stay separate for each client.

## 11. Phases (each one works on its own)

1. **Direct chat:** chat contracts and service; mobile chat list and direct chat; task and deferral cards; the lead and its memory; morning and evening routines; GitHub events; deferrals on `once`. The lead works on `Questili/avalon-flow`, with memory in `GLDRoger/kin-memory`.
2. **First group:** lead + QA; roles and provenance ceilings; floor manager; decision cards and polls; generated widgets; notification actions beyond deferrals (phase 1 already has deferral actions).
3. **Teams and router:** more teams; the router and its agenda; cross-team requests; live widgets, Live Activities, pinned dashboards; delegations and next of kin (section 9.9).
4. **Front doors:** an MCP hub so ChatGPT, Grok and Claude.ai reach the same leads and widgets, with the same section 9 rules.
5. **Organizations:** organization policy, roles and approvers, external members, agents from other owners (section 9.8), partners managing clients (section 10b), the space switcher, and the walls between organizations (`orgId` is already in place from phase 1).
6. **Experiments:** one lead with skills vs. team agents vs. team agents plus the router (measure wrong routes, handoff losses, cross-team items settled without the owner, cost); self-improving rules; a chief of staff only if cross-team conflicts appear.

## 12. Open questions

- Who else is on the team, and on which devices.
- Whether to propose message authors and chat membership to upstream T3 as general features.

**Gaps found on 7 Nov.** The code gaps get fixed as part of the phase they block. The operational ones are reviewed before Avalon Flow is released to anyone else.

Fix in code:

1. **One lead writing at a time** (phase 1). Two events at once would start two lead sessions writing memory together. One queue per organization; events arriving within a short window merge into one wake-up, so 20 GitHub events from one push cost one session.
2. **Cost of each wake-up** (phase 1). Choose the lead's model, cache the fixed part of its prompt (rules, `INDEX.md`), and set a daily budget. When it runs low: the owner's messages first, then due deferrals, then chasing, with dreaming last.
3. **A stop button** (phase 1). One switch, in settings and on the lock screen, that pauses every lead, routine and worker in an organization at once.
4. **Actions that run twice** (phase 1). A deferral that fires twice must not repeat the same action.
5. **"Nothing is deleted" vs. secrets and erasure** (phase 1). Scan for secrets before each memory commit. History purge is not available through Avalon Flow.
6. **What a lead may do on its own** (phase 1). Settled on 10 Nov 2026: no ladder. A lead works fully in chats its owner placed it in, and each privileged action stays behind a human-controlled path (section 10).
7. **Upstream API drift** (phase 1). A small contract test for each T3 piece Avalon Flow depends on (`delegate_task`, triggers, `McpAppWebView`, managed policy), run after every upstream sync next to the branding drift check.
8. **How members sign in** (phase 2). Invites, an account per person, their devices, and a link from each person to their GitHub handle, so commitments, provenance and chasing point at the right person.
9. **What people can see about themselves** (phase 2). Members can read what Avalon Flow remembers about them, dispute it ("I never promised that"), and switch off being chased. A disputed item becomes a claim until the owner settles it.

Review before release:

- **Who pays for other people's requests.** For now Avalon Flow uses whatever providers and sign-ins the owner's T3 Code is set up with. Before anyone else uses it, check the providers' terms (consumer plans are for one person) and decide between an organization API key, a Team plan, and members' own plans through their own agents (section 9.8).
- **Where Avalon Flow runs.** Decided: one always-on Avalon Flow host, reached from the laptop and phone through T3's remote environments. For now it's `nishchay-linux`, a Linux machine; a Mac mini may replace it later (triggers spec, "Running on the Avalon Flow host"). A missed `once` trigger runs on wake-up with "This was due at 9:00".
- **Where each organization's memory repo lives.** A client's memory belongs in the client's GitHub account; the consultant gets access through the partner grant (section 10b).
- **The code is public, memory is not.** `Questili/avalon-flow` is a public fork of `pingdotgg/t3code`. Organization data, memory and credentials never go in it; memory repos stay private.

## 13. Later: ideas, not commitments

None of these are planned. They're written down so they shape today's choices without growing today's scope. Each one starts only after the phase 1 lead has proven useful.

**Secrets gateway (the strongest one, and possibly earlier than the rest).** The Avalon Flow host holds the organization's secrets, and nobody else ever does, agents included. An agent or person asks for access with a purpose: "OpenAI, for the docs search project". Once the request is approved (by the owner, or automatically by organization policy), Avalon Flow issues a **gateway token** scoped to that project and purpose, with an expiry and a spending cap. Calls made with the token go through the Mac mini, which adds the real key, forwards the request and logs it. Revoking the token takes one tap and never means rotating the real key.

- It would need its own human approval and audit path; phone-signed approvals are retired.
- It also fixes a phase 1 problem: today agents inherit the machine's credentials (see the lead spec). With the gateway, workers get tokens instead of keys.
- It works for HTTP APIs whose SDKs accept a different base URL, such as OpenAI, Anthropic and most model APIs. Database passwords and SSH keys need short-lived credentials instead, which is a different problem.
- Use proven parts instead of building them: an LLM proxy with virtual keys and per-key budgets, and an open-source secrets manager for storage. Check the current options before choosing.
- The Avalon Flow host becomes the most valuable target in the organization. That means encrypted backups, tokens reachable only over the tailnet or T3 Connect, and a plan for when the machine dies.

**Work.** Everything someone owes someone (tasks, bugs, client obligations, deadlines) is an entry in Avalon Flow's own database, not a memory file or a GitHub issue. An entry has a key such as `W-12`, a title, one of five states (open, doing, waiting, done, dropped), an owner who is a person or a lead, an optional due date, links (the message it came from, workers, pull requests, other entries) and a change log of who changed what and through which path. State moves by code wherever it can: starting a worker makes or moves its entry, and the worker's pull request merging marks it done with no lead turn. Leads read and change entries with the `records_*` tools, and their prompt carries a Work section with only what others changed since they last spoke, which is what stops stale status being repeated. Assigning an entry to a lead wakes it only when its owner did the assigning, as stored, never as said in text. The owner sees it all on the Work screen and on each lead's profile. Clients (and vendors), their contacts and projects are three more built-in lists on the same engine, in `apps/server/src/kin/work/`: an obligation is an ordinary entry with a client and a side (ours or theirs). A client's page and history and a project's health (on track, at risk, late) are computed from entries and their change logs on every read, never stored or typed. A client or project labelled sensitive is sensitive for its contacts, projects, docs and money entries, and contact details and commercial terms always are; a task or milestone is private only by its own label, never by its client's or by what the turn that wrote it had read. Whoever holds a task sees it, and so do its project's lead and members, so amounts stay out of task titles and notes. Nothing is deleted: closing one is refused while open work points at it. Amounts and other lists come later.

**Team chat.** Not a Slack replacement. Avalon Flow's chats stay deliberately small: a cleaner interface, fewer features, and agents as real members that track promises, follow up and fold their own noise away. A Slack bridge can come later, so a team can try Avalon Flow without moving.

**Image generation.** A worker kind plus a widget, not a separate page: "make three hero images for the launch post" returns a gallery card in the chat, with spend going through the secrets gateway.
