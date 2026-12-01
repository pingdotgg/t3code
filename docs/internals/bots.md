# Bots

A Bot is a coordinator thread: it delegates work to worker threads, keeps memory, and is woken when
its workers or what it watches reaches a milestone. User guide: [Bots](../user/bots.md).

There is deliberately no built-in, environment-wide Bot. A Bot whose instructions make it a chief of
staff does that job without a guarded folder, a settings-owned grant or a lifecycle of its own.

## One primitive

- A thread is a Bot when it was created with `botConfig` (`thread.create`). Nothing turns an
  existing thread into one or back: **Start a Bot from this thread**
  ([`BotService.start`](../../apps/server/src/bots/BotService.ts)) launches a new Bot seeded with a
  `full_thread_summary` handoff of the source and groups the source (and any workers it led) under it;
  `BotService.create` starts one from a name and instructions, which seed `preferences.md`. The way
  out is archiving the Bot: clients then list its workers at the top level again (`groupThreads`),
  and the server stops waking it. Unarchiving takes the workers back. Settling does neither, and
  auto-settle skips Bots, so a quiet Bot is never put away behind the user's back.
- Every Bot runs in the "No project" scratch project. Its instructions forbid touching files, so its
  folder holds nothing; a project would only tie it to one repo and hide that its workers go anywhere.
- Workers are `groupedUnderThreadId`, one level deep. Threads a thread launches join its group, so a
  Bot's launches become its workers, in whatever project each one names.
- Memory is `<base>/bots/thread-<id>/`: `preferences.md` (the user's instructions) and one file per
  note in `notes/<slug>.md`, whose header holds its title and one-line summary. The index the Bot
  reads is built from those headers on every read, so hand edits cannot leave it stale. Bots reach
  memory only through the `t3_bot_*` tools: their instructions forbid file tools, and provider
  sandboxes treat paths outside the workspace differently. These files are user-owned; the server
  only moves an old single `notes.md` to `notes/notes.md`, once.
- Explicit watches (threads that are not its workers, workflow runs) live in `<base>/bots/watches.json`,
  read once and matched in memory against every milestone.

## Instructions

A Bot gets its own T3 guidance (`T3_BOT_SECTIONS` in
[`orchestrationInstructions.ts`](../../packages/provider-core/src/server/orchestrationInstructions.ts))
in place of a coding thread's orchestration, browser, device and PR-linking text. That text tells an
agent to do work itself (watch the PRs it is asked to babysit, fix review findings, hand side work
to subagents), which a Bot never does, so the two cannot be layered. Claude and Codex build T3's
system text on every turn, so they give a Bot the Bot sections there. Harnesses whose T3 text rides
on the message or is fixed when the session opens (ACP, Cursor, OpenCode) get it after the user's
words, marked as outranking the general text. It is not a file: Claude reads `CLAUDE.md` and Codex
`AGENTS.md`, so a file could not reach every provider, and a seeded file went stale.
`evals/mcp-tool-use/cases/bots.ndjson` holds the cases.

## What the user sees

The chat is the Bot's messages to the user, not its session. A turn answers in the chat only when
the message that started it belongs there: the user's own, or one another agent sent
(`isBotChatMessage` in contracts). Turns a wake or a scheduled task starts are private; the Bot
reaches the user from them only with `send_to_user`, so routine work makes no noise. Clients filter
on that rule; the server stamps `botConfig.messagedAt` when a Bot run settles having told the user
something, and unread, web notifications and mobile cards key off that instead of a finished run.

## Routines

A routine is an ordinary scheduled task bound to the Bot's thread (`threadId`, continue mode), so
time and webhook triggers need nothing Bot-specific. The Bot creates its own with `schedule_task`
(its thread's project is the default, which binds the task to its chat). Each run is a private
turn: the Bot decides there whether to delegate and whether the user hears about it. Panels list
the tasks whose `threadId` is the Bot.

## Who may act as a Bot

- MCP scopes carry `bot`, fixed when the thread's credential is issued, since a thread never changes
  role. It decides discovery: Bot tools and `t3_workflow` are listed only to Bots (`t3_workflow`
  only while Labs → Workflows is on), so ordinary threads pay no context for them. Every Bot tool
  call still checks `BotService.isBot`. The other way round, a Bot neither lists nor calls the
  tools its workers own (`BOT_HIDDEN_TOOLS` in `McpInvocationContext`: `delegate_task`, PR writes,
  previews, devices): instructions alone did not keep models from doing the work themselves. MCP events stay hidden from every thread, Bots included:
  Bots hear milestones in-process through their wakes.

## Wakes

[`BotWakeReactor`](../../apps/server/src/bots/BotWakeReactor.ts) feeds `MilestoneHub` events to
`BotService.handleMilestone`, which wakes a worker thread's leader and every Bot watching the target
with a queued message. Its command id derives from the milestone and Bot, so a repeat replays the
first send. A workflow run a Bot starts with `t3_workflow` is watched for it. A run watch also
matches its agent-step threads' milestones (they carry `workflowRunId`) except their turns ending,
which `workflow.run_ended` reports for the run. A thread watch ends when the thread's turn settles
and a run watch when the run ends; workers are never unwatched. Milestones are local, so wakes cover
this environment's threads and runs only.
