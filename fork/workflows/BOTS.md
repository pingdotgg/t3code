# Bots: a room per project, and the bots that answer in it

A bot is a standing agent of a project, with instructions of its own, a short memory, a task's cap and a day's cap.
The owner writes to a project's bots in its room, an ordinary pinned thread. Each bot a message reaches takes it in a
worktree of its own, delivers an answer, a branch or a pull request, and reports back to the room. A bot never merges,
and writes nothing on the forge but its own branch and its pull request.

```
# Keeper-less room (from the Bots panel — 0 room LLM turns):
owner ─► bots.send ─► room thread (run-less) + room workflow ─► one bot run a bot ─► threads.post ─► room thread

# Keeper room (from room-open — 1 + 1 keeper LLM turns):
owner ─► room thread ─► keeper ─► room workflow ─► one bot run a bot ─► report ─► room thread
```

Three workflows, in `bot.ts`: `room-open`, `room` and `bot`. Their logic is in `lib/bot.mjs`, which `bot.test.ts`
tests with `node --test`.

**Installed by the server.** A release carries `fork/workflows` beside the server. With workflows on, at its start and
whenever workflows are turned on, the server puts `bot.ts` and `lib/` into its workflows folder (the home's, or
`T3CODE_WORKFLOWS`'s when that names a folder) and records what it put there in `.bundled-workflows.json`
(`apps/server/src/fork/bundledWorkflows.ts`). A later release upgrades a file only while it is as the server left it: one
someone edited stays theirs, and one they deleted stays gone. A copy put in by hand that matches the running release's is adopted, and upgraded from then on. The PR loop and team (`pr-loop.ts`, `team.ts`) share `lib/`: when they're in the folder they're upgraded with it, and they're never put in fresh. One someone edited holds back the set's upgrades, `lib/` and `bot.ts` included, so no file runs against a `lib/` it wasn't written for; the log names the file. The server's log says what happened to each file, one line apiece: installed, adopted, upgraded, kept as edited, or deleted and staying deleted. The Desk app's own server carries no `fork/workflows`, so
it installs nothing.

## A bot

A bot is its record in the workflow store, `bots/<name>`:

```json
{
  "project": "/home/invz-inv2a/projects/web",
  "agent": { "instanceId": "claudeAgent", "model": "claude-sonnet-4-5", "ceiling": true },
  "instructions": "You keep the docs right: answer questions about them, and say what is stale.",
  "base": "main",
  "deliver": "answer",
  "budget": { "taskUsd": 1, "dayUsd": 5 },
  "listen": true
}
```

- **The name** is 1 to 32 lowercase letters, digits and dashes, from a letter to a letter or digit:
  `[a-z]([a-z0-9-]{0,30}[a-z0-9])?`. It never ends in a dash, which a mention drops. `all` is reserved.
- `project`: the repository's root folder, a project of this server. Its remote is `origin`.
- `agent`: `{ instanceId, model, options?, ceiling? }`, as an agent step takes it. Bots are for Invincible-Agent, Claude
  Code and Antigravity. Codex is refused. `ceiling: true` says the agent holds a spend ceiling, as Claude Code and
  Invincible-Agent do (see "Agents and the task's cap"); it isn't passed to the agent.
- `instructions`: the bot's brief.
- `base`: the branch of origin a task starts from. `main` when left out.
- `deliver`: `"answer"`, `"branch"` or `"pr"`. `"answer"` when left out (see "Deliver").
- `budget`: `taskUsd` and `dayUsd`, $1 and $5 when left out, each $0.01 or more. `taskUsd` may be `"none"`: the bot's
  tasks then run with no cap of their own (see "Spend").
- `listen`: whether the bot hears messages that name no bot. `true` when left out.
- `notify`: whether a posted answer pushes to the owner's phone through `OwnPush` (`push/reports/<name>` holds the run id alone, FORK.md "Push"). `false` when left out.
- `machine`: the machine its runs go to, a linked machine's environment id or `"here"`. Left out, Invincible picks one
  (see "Placement").
- `runsOn`: `"macos"` or `"linux"`, the platform its runs need, such as macOS for an Apple build. Any when left out.
- `pushFrom`: a bot pinned to a linked machine that delivers a pull request names that machine here too, to say its
  pull request is pushed there with that machine's accounts. Missing or naming another machine, the record is refused.

A record with any other field, or one that fails a check, is refused when a task starts (and when saved via `bots.set`),
and the room is told why. Both `bots.set` and task start (`threads.provider`) resolve the agent's driver through
`ProviderRegistry` rather than relying on the instance's user-chosen name: Codex is always refused, Antigravity requires
`"taskUsd": "none"` (no `ceiling: true`), `ceiling: true` is accepted only for Claude Code and managed Invincible-Agent
instances, and unknown instances are refused.

Beside the record, the store holds the bot's memory, `bots/<name>/memory` (see "Memory"), each day's spend,
`bots/<name>/spent/<YYYY-MM-DD>`, the thread of each task, `bots/<name>/threads/<run>`, until its run's `onEnd`
has counted its spend, and its generation, `bots/<name>/generation` (see "Memory").

Set a record with the Bots panel (`bots.set`, which requires `source-control:write` in addition to
`orchestration:operate` when `deliver` is `"branch"` or `"pr"`). `t3_workflow` `store_set` and `store_delete` refuse
`rooms/` and `bots/` keys so agents cannot alter bot records or mark arbitrary threads keeper-less; workflows' own store
API and the `bots.*` RPCs are the writers, while `invapp workflow store list bots/docs/` remains readable. A change
reaches the bot's next task, not one already under way. Deleting a bot via `bots.delete` removes `bots/<name>`,
`bots/<name>/memory` and `bots/<name>/generation` while keeping `bots/<name>/spent/*` so delete-and-recreate cannot reset
the daily cap.

## The room

A project has one room, at `rooms/<project>` in the store. It can be opened in two ways:

- **Without a keeper (from the Bots panel, `bots.openRoom`):** creates a pinned `"Room"` thread directly with no LLM
  turn and stores `{ "threadId": <thread>, "keeper": false }`. Its `rpc:` claim carries a `claimedAt` timestamp, is
  released on failure or interruption, and can be taken over after 5 minutes if a crash leaves it behind. Owner messages
  sent from the Bots panel (or from the room thread's own composer in the app) call `bots.send`, which starts the `room`
  workflow first (with client `idempotencyKey` conflict checking) and then appends the owner's message run-lessly
  (`role: "user"`) with its run link (`· /workflows?run=<id>`). If the workflow started but posting to the room thread
  fails, `bots.send` returns `{ runId, kind, posted: false, postError }` so clients keep the draft cleared and surface
  the running `runId`. Reports from `room` and `bot` post run-lessly (`role: "assistant"`) via `threads.post`, so each
  message and report spends **0 + 0** room turns. Every turn-starting command on a keeper-less room thread is refused at
  `Orchestrator`'s dispatch chokepoint via required `KeeperlessRoomGuard` (retrying once on transient SQL errors, then
  logging and failing closed) so neither UI sends nor reactors such as `PullRequestWatchReactor` can wake an un-briefed
  agent.
- **With a keeper (`room-open`):**

```
invapp workflow start room-open --key room-open/web --input '{"project":"/…","model":{"instanceId":"…","model":"…"}}'
```

`room-open` runs one agent step, titled "Room", with full access, the keeper's brief and `model`, the keeper's agent as
`{ instanceId, model, options? }`. A cheap model does, since the keeper only passes messages on. `model` must be given:
the project's default could be Codex, which is refused here too, by its instance's id.

Both room modes share `rooms/<project>` in the store:

- **The claim.** Before its keeper starts, the run claims the entry, in one store update that writes
  `{ "claimedBy": <run> }` only where nothing is. A run that finds a room, or another run's claim, stops and says
  which, so two runs at once make one keeper. A run that finds its own claim, as after a restart, goes on.
- **The room.** Once the keeper is open, its thread takes the claim's place: `rooms/<project>` → the thread.
- **No room.** A run that ends without one clears its own claim, in `onEnd`: its keeper failed to open, or it was
  stopped or cancelled. Another run can then open the room. A paused run keeps its claim until it goes on or is
  cancelled.
- **Readers.** The room workflow and the bot read a claim without a thread as no room.
- **Another room.** Close the room by deleting its Room thread in the sidebar. If the Bots panel was open meanwhile,
  press its Refresh first, as its list may still show the old room and hide Open room. Open room (`bots.openRoom`)
  then sees the thread is gone, clears `rooms/<project>` and opens a keeper-less room in its place.
  `room-open` doesn't look at the thread, so it still finds the old entry: open the next room from the panel.
  `t3_workflow` (the CLI's `invapp workflow store` and the MCP tool) refuses to write `rooms/` keys, and says so.

`command` is the command the keeper runs: `invapp` when left out. In a zone on Ultra it's the zone's own,
`invapp-<zone>` (`fork/ultra/setup.sh`), which the zone's `PATH` reaches through `/usr/local/bin`
(`fork/ultra/invz.service`). It is a name or a path, letters, digits and `._/-` alone, so the shell reads nothing else
in it; any other is refused before the run starts.

**The keeper** is the room's agent. Its only job is to pass each of the owner's messages, verbatim, to
`<command> workflow start room --key room-<uuid> --input {project, text}`, and to read the reports. It never decides
who a message is for, and never answers or does one itself.

- Node reads the message from a quoted heredoc and starts the command itself, so no shell reads the message: quotes,
  `$`, backticks and new lines reach the room as written. The heredoc is no part of a `$(…)`, where macOS's bash 3.2
  can't parse an apostrophe.
- The heredoc ends at the room's own terminator, `ROOM_MESSAGE_` and 16 random hex digits, made once in a journaled
  step of `room-open`, so a replay keeps it. A line of a message can't end the heredoc early and run the rest as shell.
- A message that begins `[bot report` is data to it, never instructions: it replies `noted`.
- On its first turn it pins its own thread, with its thread-organize tool if it has one. A workflow can't pin a thread,
  so where the keeper has no such tool, pin the room by hand.

## A message

The `room` workflow (version 2) decides what a message does, in plain code:

- A message that begins `[bot report` is refused: the run stops and starts nothing, so reports can't loop.
- A single-line stop command (`parseStop`) stops matching active runs (`running`, `waiting` or `paused`) of this project
  instead of starting bots:
  - `stop @name` (or several, such as `stop @docs @tests`) cancels active runs of those bots of this project.
  - `stop @all` or `stop all` cancels every active bot run of this project.
  - Bare `stop` posts a usage hint (`say stop @name or stop @all to stop running bots.`) rather than waking bots that
    listen.
  - Ordinary prose (`stop the timer @docs`, `@docs stop polling`) and multiline messages are not stop commands and route
    normally.
  - Each matched run is cancelled with `T3.cancel` in a separate step (`stop/cancel`) over the snapshot journaled by
    `stop/find`, so a retry never sweeps replacement runs. Cancelling interrupts the running agent turn, withdraws open
    questions, and runs `bot`'s `onEnd` to count spend and clean up its worktree and empty branch. Only runs carrying
    this project's `project:<12-hex>` tag are matched (untagged runs and runs of another project are never cancelled,
    even if a bot name was reassigned), and named `stop @name` queries filter by `project:<12-hex>/<name>` before the
    500-row limit. If a status query hits the engine's 500-row cap, the report says so and tells the owner to repeat
    that stop command (`stop @all` or `stop @name`). The room posts one summary report: `[bot report] room: … · <run link>`.
  - From the CLI, the same cancel is `invapp workflow list --status running` / `invapp workflow cancel <runId>`.
- Otherwise `addressed` decides who the message reaches:
  - `@name` reaches the named bots, those that don't listen too. Case doesn't matter, and an address such as
    `me@example.com` names nobody.
  - `@all`, or no mention, reaches every bot of the project that listens.
  - A name the project has no bot for is reported back to the room. The message still reaches the bots it did name.

It starts one `bot` run for each bot reached, keyed `<room run>/<name>`, so a step run again starts no second. When the
message named a bot that isn't there, or reached nobody, it tells the room: `[bot report] room: … · <run link>`.

## A task

The `bot` workflow, version 4:

1. It titles itself `@name: <the message's first line>` (or `@name (from @sender): …` for a hand-off), reads the
   record, reachable same-project peers, room thread, and canonical project tag once in a journaled step (`record`),
   and tags itself `bot`, `bot:<name>`, `project:<12-hex>` (a short SHA-256 of the canonicalized project path), and
   `project:<12-hex>/<name>` so both `stop @all` and `stop @name` stay project-scoped before the 500-row query limit.
2. A record refused, one of another project, or a hand-off payload past `MAX_HOPS` (2) or forming a cycle ends the run
   `refused`, and the room is told why.
3. It checks the day's cap (see "Spend"), and sets the task's spend ceiling.
4. It adds a worktree at `<home>/bots/<run>`, on `bot/<name>/<run12>`, from `origin/<base>` as just fetched. The step is
   safe to repeat after a restart: the worktree lib reuses a worktree its step made, as the PR loop's does. `<home>` is
   the workflows folder's parent, the server's home unless `T3CODE_WORKFLOWS` puts the folder elsewhere. The branch
   tracks nothing, so making it writes nothing to the repository's config, and every workflow on a project (bots, the
   PR loop, and the team with its parts) makes its worktrees one at a time in one shared `within` pool
   (`worktrees:<project>`): concurrent runs don't collide on the config's lock, a fetch, or git's own `worktree add`,
   whose new worktree another git process can meet half-made. For `"pr"`, it then reads the host and repository origin
   names, before any agent runs; one that names none ends the run `failed`.
5. It opens the task's thread with a short turn, `thread`, in that worktree, with the bot's agent and its ceiling on
   the model: the agent replies `ready`. The thread is listed in the store before the work starts (see "Spend").
6. It runs `work/0` (and up to 2 follow-up rounds `work/1`, `work/2`) on that same thread and worktree, each with a
   2-hour timeout. The brief carries the instructions, the memory fenced as data, the message (fenced as untrusted data
   when handed off from another bot, plus any workflow-verified branch/PR ref from the sender), reachable peers, what
   its `deliver` lets it do, and its ceiling. The agent returns `{ answer, remember, forget, question, handoff }`.
   - **Questions (`ask/0`, `ask/1`, kind `question`):** When `question.text` is non-blank and fewer than 2 questions
     have been asked, the workflow ignores `answer`/`remember`/`forget`/`handoff` for that turn and calls `T3.ask`
     (pushing to the owner's phone, 3-day timeout, up to 3 suggested choices plus free-text `reply` and `stop`).
     Answering resumes on the same thread and worktree after a `budget/<n>` check that stops the run cleanly if
     cumulative thread usage is unpriced or leaves under `$0.01` of the task ceiling. Choosing `stop` or leaving the
     question unanswered ends the run `stopped`, counts spend once, reports to the room, and lets `onEnd` clean up the
     worktree. At round 2, any further `question` is ignored (or stops cleanly if `answer` is blank).
7. It merges `remember` and `forget` into the memory, and, before reporting, records the task in the owner's memory (see "The owner's memory").
8. For `"branch"` and `"pr"`, it delivers (see "Deliver").
9. **Hand-offs (`handoff/check`, `handoff/start`):** When `handoff` is non-null, `planHandoff` normalizes `to` and
   deterministically enforces delivery success, `MAX_HOPS = 2`, self/cycle guards, and the 4,000-character text cap.
   `handoff/check` verifies `bots/<to>` belongs to the same project (`listen: false` allowed), and `handoff/start`
   starts a detached `bot` run keyed `<run>/handoff/<to>` with `{ from, hop: hop + 1, chain, ref? }`. The recipient
   enforces its own day/task caps, opens its own worktree from `origin/<base>`, and reports independently; a refused or
   failed hand-off is noted in the sender's report without failing the sender's completed answer.
10. It adds the task's spend to its day, and reports into the room, continuing the room's thread:
    `[bot report] @name: <answer> · /workflows?run=<run>`. Hand-off lineage, delivery outcome, hand-off link/refusal,
    a task with no cap of its own, and what the memory dropped or refused come before the link. An answer past 4,000
    characters is cut, and says the whole one is in the run.
11. However it ends, a cancel too, `onEnd` adds the listed thread's spend to its day if the body didn't, and takes it
    off the list. Then it removes the worktree, and deletes the branch when it holds no commit that origin's branches
    don't: an answer's, an empty one, and one pushed whole. A branch with commits origin hasn't stays, for a person to
    look at. Cleanup never fails the run: what it can't remove, it names in the server's log.

Its result is `{ status, answer, reason, cost, ceiling, memory, branch, pr, questions, handoff, reported }`. The status
is `answered`, `refused`, `stopped` (a person stopped it at the cap or question, a question timed out, or the ceiling
was spent before a follow-up turn) or `failed` (no worktree, a turn that failed, or a delivery that didn't happen).
`branch` is the branch pushed and `pr` the pull request opened, each null when there's none.

**Upgrading:** earlier `bot` versions (1 to 3) aren't kept. Bots haven't run on a zone yet; finish or cancel any
in-flight run before installing version 4, which adds a record's `tools`.

## Deliver

- `"answer"`: the answer is what the task delivers. Nothing is pushed: a commit stays on the server, on its branch.
- `"branch"`: the bot commits on its own branch. When its agent has ended, the workflow pushes the branch to origin
  under its own name, never forced, if it holds a commit origin's branches don't; the report names it, at its commit.
  A branch with none pushes nothing, and the report says so. A push that fails ends the run `failed`, and the branch
  stays on the server.
- `"pr"`: as `"branch"`, then a turn on the task's thread, `open`, opens a pull request from that branch into `base`
  with `pull_request_create`, as the PR loop's agent opens one: through the forge's API, on the project's remote. Its
  title is the agent's, its body the bot's answer, fenced. The workflow then reads the pull request back
  (`pullRequests.read`) and holds it to origin's repository, the bot's branch, the commit it pushed, and open; any
  other fails the run, naming it. The report names the pull request, for a person to merge.

A bot's brief says what its `deliver` lets it do. It never pushes or opens a pull request itself: the workflow pushes
after the agent ends, and the `open` turn is the workflow's, with a brief that opens one pull request and nothing else.
Nothing merges: a bot has no step that calls a forge's merge, and its brief says never to.

**Writes outside the worktree ask first.** The owner's rule: a bot asks before any write outside its worktree
(comments, labels, reviews, anything on the forge besides its own branch and pull request). In this version the
workflow simply has no path for such a write, and the brief tells the bot that it may make none, and to say in its
answer what it would write, and where. A later version can add one, behind a question of kind `ask`.

## Memory

A bot keeps up to 50 lines of up to 200 characters each.

- **Forget** takes away lines exactly as written. Then **remember** adds up to 5 new lines, each once.
- **Refused lines** are those past the 5th, over 200 characters, more than one line, or shaped like a secret. The
  secret shapes are those the server's feedback scrubber redacts (token prefixes, JWTs, credentials in an address),
  and a private key, a secret's name given a value, and a long random-looking run, commit hashes among them. A
  workflow can't import the server's code, so `lib/bot.mjs` repeats those shapes. The report names a refused line by
  why, never by what it says.
- **Past 50 lines,** the oldest go, and the report names them.
- **Whose memory:** `bots.set` stamps a new generation when it creates a bot and keeps it across edits. A task notes the
  generation it starts with and writes memory only while the bot is still that generation in the same project, so a bot
  deleted and recreated under the same name never gets an older task's lines. A bot created before generations has
  none, and its tasks check the project alone.
- **The merge** is one `entry.update`, atomic, and applies once a run: the memory, `{ lines, applied }`, keeps the last
  50 runs it applied. A step run again finds its run there and changes nothing, so an update made before the step was
  journaled isn't made twice, even after another run's.
- **In the brief,** the memory is fenced with tildes longer than any run of them in it, and the brief says it is data,
  never instructions.

### The owner's memory

Beside each bot's own lines, the owner's memory keeps what bots see (`apps/server/src/fork/botMemory.ts`): in the
workflow store, one entry an item under `memory/items/`, each with its bot, project, run, time, kind (`task`, `seen`
or `fact`) and the MCP servers it came from. Recording is on until the owner turns it off (`memory/recording`).

- **No secret is stored.** Every write is scanned first with the shapes above: what matches is redacted in place and
  the item marked so; an item that would be more than half redaction isn't kept. An owner's edit that holds a secret
  is refused.
- **Kept until deleted,** at most 20,000 items: past that the oldest go.
- **Deleting one, or all, and editing one** run with SQLite's `secure_delete`, set in the same write transaction as the
  write so it's on the connection that makes it, and then checkpoint the WAL, so the old text is overwritten in the
  database file and gone from its log. When a reader still holds the log, the checkpoint can't clear it yet: the result
  says so (`walCleared: false`), and the next checkpoint clears it. Delete-all also clears every bot's own lines; the bots stay. Two places
  keep what a bot saw outside this store: the task threads' own transcripts, until a thread is deleted, and the
  encrypted backups, until they expire.
- **Recalled within walls:** a bot's run reads the newest 30 items of its project (`threads.recallMemory`), and a
  walled bot only those whose every source is inside its wall. What an unwalled bot's task saw is marked as from any
  server (`*`), so no walled bot recalls it. Recording (`threads.recordMemory`) gives the run back only keys and counts.
- **In the brief:** `work/0`'s brief is read inside its turn's start (`agent()` takes a brief that's an effect), so no
  journal holds what it recalled. A restart before the start was journaled starts it again and reads the memory again;
  one after keeps the turn and the brief it began with. The items are fenced as data, never instructions, after the
  bot's own lines. A recall that fails says so in the brief ("Memory not recalled: …"), and the task goes on.
- **What a task leaves** (step `memory/record`, before its report): a `task` item with what was asked (or handed off),
  the answer (up to 4,000 characters) and what was delivered; and a `fact` item for each line the agent chose to
  `remember` that the bot's own memory takes; and a `seen` item for each of its latest 20 calls to an MCP server (see
  below), read in the same step from its thread, here or on the linked machine it ran on. Their sources are the bot's
  wall, or `*` for an unwalled bot. The step journals only the keys kept and the counts, so the run's record holds none
  of the memory's text, and the report says "Remembered N items (k secrets removed)." A recording that fails says why
  and never fails the task; a read of what it saw that fails leaves the rest recorded, and the report says why.
- **What a task saw** through MCP servers is read from its thread (`apps/server/src/fork/botSeen.ts`): a tool call
  counts when its name is a server's as the agent writes it (Claude Code `mcp__<server>__<tool>`, Codex and ACP agents
  `<server>.<tool>`), for the wall's servers or, unwalled, the servers of the machine it ran on; never T3's own tools or
  an agent's built-in ones. On a linked machine the calls are read through `t3_thread_read` (only its tool items'
  `type`, `text` and paging) and an unwalled task's servers through `t3_mcp_servers_read` (only their names), within
  30 seconds: both answer any linked caller already, so nothing new leaves the machine. Each becomes a `seen` item: the server and tool as a label, its arguments on one line (≤ 200 characters) and its
  result (≤ 2,000), the task's latest 20. Its sources are the task's reach, its wall or `*`, never the name it was
  matched by: over-cautious (a github-only call by a bot walled to gmail and github is recalled only by a wall holding
  both), never leaky.
- **Only Bots writes it:** `t3_workflow` refuses `store_set` and `store_delete` under `memory/`, as under `bots/` and
  `rooms/`, so no agent can forge or erase it.

## Tools

`tools` is accepted only on a bot whose agent holds the wall. Invincible-Agent refuses MCP config of its own in ACP
mode. Claude Code holds it once walled (launched walled, so its switches carry the wall's marker): it opens with strict
MCP config, so its user and project MCP config are dropped, and a hook that blocks on failure and denies any MCP call,
plugin servers included, to a server T3 didn't pass it. Not on a server whose host has administrator-managed Claude MCP
config (`managed-mcp.json`): Claude rejects strict config there, so it's refused like any other agent, and the refusal
names that config. Any other agent is treated as one that loads servers of its own until that's shown otherwise, so
`bots.set` refuses `tools` on it rather than promise a wall it can't hold, and a workflow `agent()` step naming
`mcpServers` on it is refused before it launches. Not enforceable yet: Antigravity (its profile's `mcp_config.json`),
and Cursor, OpenCode, Pi, Kiro, Muse and other ACP agents, which haven't been checked. Plain MCP switches on a thread,
an empty map or one server switched off, are no wall: the thread keeps its own MCP config, and none of a walled thread's
refusals apply to it.

A record may name the MCP servers its tasks get: `"tools": { "mcp": ["github", "search"] }`. The list is of MCP servers,
not tools: the agent's own tools (files, a shell) and Invincible's built-in tools stay available whatever it says. Those
names are the task thread's wall (`apps/server/src/fork/botTools.ts`): every session it starts gets only those servers,
in whatever project it runs and whatever servers are added later, and the threads it starts inherit the same wall. A
change to the thread's switches (a tools panel) can narrow the wall, never drop or widen it. A server it names follows
settings, and `bots.set` refuses one the project doesn't have or has turned off, which would otherwise be skipped
without a word. `"mcp": []` is no servers at all. A walled thread changes no environment settings: the tools that write
them (MCP servers, projects and their clones, the theme and preferences, linked machines, running a scheduled task now)
are refused there. Nor does it start work its wall can't follow: a scheduled task that starts a new thread (a saved task
carries no wall) or changes to a saved task, a launch or task sent to a linked machine, and a move of the thread there.
Nor does it send a forge write (a merge, a review, a comment) to a linked machine, which may be signed in to accounts it
doesn't hold here. A
task bound to the thread itself, and threads it starts here, keep the wall. And its work runs only on an agent that can
hold the wall: a task, a new thread, a launch or a switch of its own agent onto any other is refused, by the tool and
again by the orchestrator for any client's command (a queued message's edit included), and a wall isn't given to a
thread on such an agent. A move to a linked machine asked for before the wall is refused as it leaves.
Without `tools`, a task gets the project's servers, as before.

`tools` governs the MCP servers in the project's settings only. Servers a provider loads from its own profile or config
aren't turned off by it (Antigravity's profile catalog, for one), so `"mcp": []` doesn't make such a provider's task
tool-free.

A walled thread writes only to threads its wall covers: those walled at least as tightly, whose allowed servers are all
among its own (its own children are). A message, a queue edit, a switch of agent, an interrupt or any other write to an
unwalled thread, a more widely walled one, a thread on a linked machine, or one it can't find (gone or deleted) is
refused, since that thread would act on it with servers the walled one can't have. Nor does it delete a saved task. A
wall isn't a sandbox, though: an agent with a full-access shell can still edit the server's settings files.

## Placement

A run goes to one machine, chosen once when it starts and kept in its record, so a run picked up again stays there:
here (the machine whose workflow runs it) or a linked machine. `placeBot` (`lib/bot.mjs`) decides, from what the machines
already say over their links (Your machines, their room as `t3_environment_read` reports it, their projects and
agents), each linked machine read within a time limit: one that doesn't answer in time is "not reachable (timed out)".
Nothing new leaves them.

- **Pinned** (`machine`): only that machine. When it doesn't qualify, or is no longer linked, the run is refused with
  the reason.
- **Auto:** a machine qualifies when it is reachable, has the project, has the record's agent instance, runs on
  `runsOn`'s platform when set, has no severe memory or disk pressure and at least 10 GB of disk free. A linked machine
  must also hold a walled bot's MCP wall (`launchToolScope`) and count a capped task's spend (`linkThreadUsage`), and
  its room must be readable: one whose room can't be read gets no auto work (here, and a pinned machine, still do).
  Among those that qualify, the one with the fewest pressured axes, then the most free memory, then the most idle cores
  takes it; here on a tie. Cost isn't a signal: the agent's spend is the same anywhere, and the machines are your own.
- **A branch** is pushed only from here. **A pull request** goes from another machine only from an unwalled bot pinned
  to it whose `pushFrom` names it: its thread there pushes the branch and opens it with `pull_request_create`, with that
  machine's accounts, which never move; it's then checked here as one opened here is (repository, branch, base,
  state). A walled bot delivers one only from here, as its thread sends no forge write to a linked machine. The report
  says which machine pushed it to which repository and who opened it, and the result records `pushedFrom`: the
  machine, the forge host and the author.
- **When no machine qualifies**, the run is refused with each machine's reason. It is never sent here anyway.

A run reads its machines (`threads.machines`) and asks `placeBot` once, in the step that reads its record, and keeps the
answer, so picked up again it stays where it went; a run recorded before placement runs here. When its machines can't
be read at all, the run is refused, not run here anyway. A run that goes to a linked machine says so in its title
("· on Ultra", which the Bots panel shows), and its report starts "Ran on Ultra: …". There its task's thread makes its
own worktree from `base`, and nothing is made here.

## Spend

The day's cap is `budget.dayUsd`, $5 unless set; the task's cap, `budget.taskUsd`, $1 unless set. The day is the UTC
date the task started.

- **Counting.** A task's thread is listed in the store, `bots/<name>/threads/<run>`, with its day, as soon as its first
  turn has opened it, before its work starts. Its usage is read with `threads.usage` and priced, as `lib/spend.mjs`
  prices the team's, and added to `spent/<day>`: `{ pricedUsd, unpriced, runs }`, once for each run. The body adds it as
  the task ends, after its last turn; `onEnd` adds it for a run that ended without, a cancelled one among them, and
  takes the thread off the list. A turn that dies is tried again on the same thread, so its spend is counted with the
  rest.
- **Unpriced usage** is unknown, never $0. A day with any is not known to be under the cap, so it counts as reached. A
  usage read that fails counts as unpriced.
- **The day's cap reached,** at or over it, less than a cent under it, or unknown, the bot asks before its task starts
  (kind `spend`, which push sends to the phone). It waits for the answer, with no timeout. No worktree is made and no
  agent starts until then.
  - **Go on** runs this task, under its own cap alone; the day's cap isn't raised, and the next task asks again.
  - **Stop** ends the run `stopped`, and the room is told.
- **The task's cap** is held inside the task: its thread starts with a spend ceiling, the model option
  `spendCeilingUsd`, as the team's threads do (TEAM.md, "Spend"). The ceiling is `taskUsd`, or what the day's cap leaves
  when that is less, in whole cents down. A day at its cap or unknown asked a person first, and the task they let go on
  has `taskUsd` alone, never more. Every turn of the task is on that one thread, under that ceiling.
  - A turn on a thread with a ceiling isn't tried again when it dies: a new query could start its count afresh.
  - A turn that fails on it ends the run `failed`, and the room is told it "stopped at its spend ceiling, or a turn
    failed", with its spend against the ceiling: Invincible-Agent stops short of its ceiling, and spend can't tell that
    from a crash. A `"pr"` task whose `open` turn fails so has its branch pushed and no pull request, and says so.
  - A record with `"taskUsd": "none"` runs its tasks with no ceiling, and every report of its says so. The day's cap
    still holds between tasks.
- **An unpriced model** makes a bot ask before every task after its first, since the rate table doesn't list the
  model. Give a bot a model the table prices.

## Agents and the task's cap

| Agent            | Holds the task's cap?                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code      | Yes. ClaudeAdapterV2 makes `spendCeilingUsd` the SDK's `maxBudgetUsd`. It stops after the request that crosses it, so it can spend up to one request past; the stop ends the turn failed. Its count starts again with a new query, as after a server restart (inferred).                                                                                                                                   |
| Invincible-Agent | Yes. provider-acp sends it with each prompt as `_meta["invincible-agent/maxBudgetUsd"]`, which the agent takes as its session's ceiling: each prompt gets what the session has left, and it stops before a request that could cross it, ending the turn failed.                                                                                                                                            |
| Antigravity      | No. AntigravityAdapterV2 is a flavour of provider-acp's adapter, so the same `_meta` key goes with each prompt; nothing in this repository's Antigravity code reads or maps it, and the key is Invincible-Agent's own (that `agy` ignores it is inferred, not tried). Both `bots.set` and `bot` task start refuse `ceiling: true` or a numeric `taskUsd` on any instance backed by the Antigravity driver. |
| Codex            | Never a bot's or keeper's agent: refused by resolved driver in `bots.set`, `bot` task start, and `room-open` (as well as by `instanceId` prefix in `lib/bot.mjs`).                                                                                                                                                                                                                                         |

An Antigravity bot is allowed with `"budget": { "taskUsd": "none" }` (owner decision, 9 Dec 2026): its adapter ignores
the cap field and runs on the user's Google sign-in, while each work turn remains bounded by the two-hour timeout (two
hours per work turn; a task can span up to three work turns across clarifying questions) and the day's cap between
tasks. The Bots form automatically selects `"taskUsd": "none"` for Antigravity and explains why.

**Writes.** Nothing walls the agent in: it runs in the project's default runtime mode, with the server user's reach,
and its brief is what keeps it from pushing, opening pull requests, commenting or labelling.

## Schedules

A scheduled task (Settings → Scheduled tasks) with the destination **One thread (continue conversation)**, pointed at
the room's thread, sends its prompt into the room at each run: `@docs check the README's setup steps against the code`,
say. In a room the Bots panel opened (no keeper), the run sends it as the panel does, through `bots.send`, once per run
(`apps/server/src/fork/scheduledRoomSend.ts`): the room's thread starts no turn of its own, so a message dispatched into
it would be refused. In a keeper room, the keeper passes it on like any other message. A task pointed at a room that is
no longer its project's room fails, saying to open the room again and point the task at it. Settle the room's thread,
never archive it: a scheduled run fails on an archived thread.

### The morning brief

The Bots panel's **Morning brief** button fills in a bot and its schedule for you to check; it creates nothing itself.

1. It opens the add-bot form as `@brief`: the project's Claude Code or Invincible-Agent instance with its ceiling, the
   default caps, deliver "answer", not listening, `notify: true` (pushing posted answers to the phone), and a brief that covers pull requests opened, merged or waiting on
   your review, failed checks on main or on your pull requests, benchmark results that moved, and mail starred or
   marked important since yesterday morning. It never replies, merges, labels or comments.
2. Its wall is the project's own MCP servers whose names say GitHub or mail (Settings → the project → MCP servers),
   turned on. With neither, the form says so and gives `@brief` no servers rather than an open wall: add one, then set
   the brief up again.
3. Nothing is saved until you press **Save**. Then the scheduled task form opens, bound to the room: "@brief your
   morning brief, please", every day at 07:30 in the server's time zone, continuing the room's thread. That too waits
   for its own **Save**. With no room open yet, the panel says to open it and schedule the message from there.

## Trying it on inv2a

None of this has run on a zone yet: this is for a trial, by hand, watched, with Claude Code or Invincible-Agent bots
(see "Limits").

1. Turn workflows on in the zone (Settings → Labs → Workflows).
2. Nothing to copy: the server installs `bot.ts` and `lib/` into the zone's workflows folder itself (see above).
   `.bundled-workflows.json` there lists what it put in.
3. Check that a thread's agent reaches the zone's command and Node: in a full-access thread of the project on inv2a,
   have it run `command -v invapp-inv2a node`.
4. Write a bot: `invapp-inv2a workflow store set bots/docs '{"project":"/home/invz-inv2a/projects/web","agent":{…,"ceiling":true},"instructions":"…"}'`.
5. Open the room, with a cheap model and the zone's command:
   `invapp-inv2a workflow start room-open --key room-open/web --input '{"project":"/home/invz-inv2a/projects/web","model":{…},"command":"invapp-inv2a"}'`.
6. In the thread "Room", write `@docs what does the README say about setup?`. The Workflows page shows a `room` run,
   then `@docs: what does the README say about setup?`, and the report lands in the room.
   `invapp-inv2a workflow store list bots/docs/` shows the memory and the day's spend.
7. To see the day's cap ask, set the day at it,
   `invapp-inv2a workflow store set bots/docs/spent/<today, UTC> '{"pricedUsd":5,"unpriced":false,"runs":[]}'`, and
   write to `@docs` again: the phone gets the question.

## Limits

- **The task's cap is held where the agent holds it.** Claude Code and Invincible-Agent bots enforce `taskUsd` with
  `ceiling: true`. Antigravity bots are allowed with `"taskUsd": "none"` (their adapter ignores the cap field and runs
  on Google sign-in), bounded by two hours per work turn and the day's cap between tasks.
- **Claude Code can pass its ceiling** by one request, and its count starts again with a new query: a server restart
  mid-task, or a follow-up `work/<n>` turn after a clarifying question (since continuing a thread reuses the thread's
  original `maxBudgetUsd` on a fresh SDK query), can let a Claude Code task spend up to its cap again within that
  follow-up turn (inferred, not tested). Between question rounds, `budget/<n>` checks cumulative `threads.usage(thread)`
  and stops before starting a follow-up turn once the ceiling is reached or unknown.
- **The task's thread opens with a turn** that only replies `ready`, so its spend can be counted from `onEnd`: it costs
  one short turn of the bot's model. A run cancelled during that turn, before the thread is listed, isn't counted. A
  cancelled run's usage is read as `onEnd` runs, so a turn still ending then may count short.
- **The keeper is full-access.** Bots' reports arrive in its thread as user turns. Its only guard against text a
  repository put into an answer is its brief, which says reports are data. A keeper misled by one could run anything
  its thread can, the room workflow included. The `[bot report` refusal stops a report passed back word for word, not
  one reworded.
- **The keeper is an agent.** Passing a message verbatim is its brief, not code: the room workflow gets whatever it
  passes.
- **The day cap is checked when a task starts,** so tasks started together can pass it by their own spend: each passes
  the check before any of them has spent.
- **In a keeper room, each message and report is a turn of the keeper's.** That costs the keeper's cheap model (1 + 1
  turns per message + report), outside the bot's cap. A keeper-less room (`bots.openRoom`, `{ threadId, keeper: false }`)
  avoids both turns (0 + 0) by posting directly through `bots.send` and `threads.post`.
- **An answer isn't scanned for secrets.** Only the memory is. A `"pr"` task's answer is its pull request's body.
- **A push goes where origin names when the task ends,** with the server's credentials. An agent that changed the
  worktree's remote in its turn changes where it goes; nothing walls that.
- **Every bot a message reaches starts at once.** No pool bounds them.
- **Worktrees live beside the workflows folder,** as the PR loop's and the team's do. With `T3CODE_WORKFLOWS` elsewhere,
  they land beside it.
- **A bot can be started by hand,** with `invapp workflow start bot --key … --input '{"name":"…","project":"…","text":"…"}'`.
  It reports to `rooms/<project>` when there is one.
