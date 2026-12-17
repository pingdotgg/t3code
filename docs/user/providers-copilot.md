# GitHub Copilot

T3 Code can run GitHub Copilot as its own provider, using the Copilot CLI you already have. This is
separate from Copilot in the [ACP Registry](./providers-acp.md), which keeps working as before.

GitHub Copilot is an early-access provider, and it relies on an experimental Copilot API.

## Set it up

1. Install the [GitHub Copilot CLI](https://github.com/github/copilot-cli).
2. Run `copilot login`.
3. Enable **GitHub Copilot** in **Settings > Providers**.

If `copilot` is not on your `PATH`, set **Binary path** in the provider's settings.

## Steering a running turn

Send a follow-up while Copilot works, with or without images. It stops the tool the main agent is
running and answers right away, while background agents keep working. A skill you pick waits in the
queue until the turn ends, because Copilot runs skills only between turns.

A steer uses the running turn's permissions, even when it has to wait for that turn to end. If you
change **Permissions** while Copilot works, the change applies from your next message that is not a
steer. To apply it sooner, stop the turn first.

## Questions

When Copilot offers choices, you can pick one or type your own answer, unless Copilot requires one
of the listed choices.

An MCP server can ask you to fill in a form or open a link while a turn runs. The question names the
server. T3 Code never opens the link itself.

## Approvals

Choose **Auto** in the thread's **Permissions** menu to use Copilot's Assisted review.
Copilot can approve routine actions. T3 Code asks you when Copilot needs a decision or
cannot complete the review. The **Auto** model picker controls model routing separately.

An approval shows the exact command, file change, address or tool call Copilot wants to run. **Always allow**
says what it covers and for how long: in **Supervised** until the session is reopened, in **Auto**
until the turn ends. Send `/reset-allowed-tools` to clear those answers sooner. It is not offered for
commands that write to a file with `>` or run several things at once.

**Decline** refuses one action and Copilot carries on without it. To decline with a reason, send it
from the composer instead. **Cancel** stops the turn.

In **Supervised**, commands Copilot marks as read-only, such as `ls` or `git status`, can
run without asking. Stored **Auto-accept edits** selections fall back to **Supervised**.

## Sandbox

If you turned on Copilot's sandbox, threads use it with the rules you saved. `/sandbox enable` and
`/sandbox disable` save the choice for all your Copilot sessions and apply it to the open thread
right away; other open threads follow when they are reopened. When Copilot wants to run something
outside the sandbox, the approval says so, and you are asked even with **Full access**.

Add `session` to change only the current thread, until T3 Code restarts. Going back to before that
command does not undo it. A fork normally keeps the choice, but can start with your saved setting,
for example when you fork a stopped turn or a message from before a `/clear`. Send `/sandbox` to see
what applies.

## Plans

In Plan mode, Copilot's plan appears as a proposal and it waits for you. Choose **Implement** to run
it, or send feedback to refine it.

## Reasoning, context and Auto tiers

Models that support reasoning show a **Reasoning** level in the model picker. Selecting **Auto**
(or **Copilot Fusion**) exposes any routing tiers advertised by the Copilot CLI for your account.

Models that Copilot offers with two context windows show a **Context** choice. **Long** accepts
larger inputs. When Copilot charges more for it, the choice says so: "2x above 272K" means requests
larger than 272K tokens cost twice the default rate. The window and reasoning level a model starts
with are marked **Default**.

## MCP tools and the context window

Copilot loads the MCP servers from its own configuration into every T3 Code session. With
**Load MCP tools on demand** on (the default, under Settings > Providers > GitHub Copilot), Copilot
looks those tools up when it needs them, as its own apps do, and only T3 Code's tools are always
loaded. Turn it off if Copilot stops finding a tool from one of your servers; every tool
definition is then sent with each request.

When a server needs you to sign in, the thread says so once and works without its tools. Choose
**Sign in** on that message and follow the dialog; the thread gets the tools right away, and Copilot
stays signed in for later threads. If T3 Code cannot finish a sign-in, run `copilot` in a terminal on
the computer T3 Code runs on, send `/mcp auth <server>`, then send `/mcp reload` in the thread.
**Turn off** keeps a server out of T3 Code without changing Copilot's own configuration. Turning it
off or back on takes effect the next time T3 Code opens the thread's Copilot session.

If a thread stops with "static system messages and tool definitions exceed this model's context
budget", your instructions and tools no longer fit the window: turn the setting on, choose the
**Long** context, or remove MCP servers you do not use.

## Account quota and usage statistics

T3 Code reads your Copilot account quota and reset dates directly from the Copilot SDK
(`account.getQuota`) and parses local Copilot session transcripts under
`~/.copilot/session-state/*/events.jsonl` (or under `COPILOT_HOME` when you set it) for the Usage
dashboard.

T3 Code session instructions are appended via the Copilot SDK `systemMessage` hook rather than
prepended to the first user message.

Your own Copilot skills, custom agents and the hooks in your Copilot home (`~/.copilot/skills`,
`~/.copilot/agents`, `~/.copilot/hooks`) load in T3 Code threads, as do a project's. So do GitHub's
built-in MCP server and a project's `.mcp.json` when Copilot trusts the folder. Copilot extensions
do not run in T3 Code.

Type `$` in the composer to pick a skill. Starting a message with a skill runs it; mentioned later
in a message, the skill is left to the model to pick up. A skill named like one of Copilot's own
commands, such as `review`, is not listed, because Copilot runs its command instead.
After adding or editing a skill, send `/skills reload` in the open thread to refresh its skills.
Copilot reports any loading errors or warnings in the thread.

T3 Code does not ask whether you trust a project: its hooks, skills and agents run as soon as you
start a thread there, even where the Copilot CLI would hold them back. A hook can approve tool
calls on its own, including in Supervised mode, so open only projects you trust.

## Rewind, forks, compaction, and commands

- **Edit from here** rewinds the conversation, and Copilot forgets the turns you removed. Only its task
  list remembers: a task you keep stays done if a removed turn finished it.
- Fork a thread from any Copilot response.
- `/compact` compacts the conversation.
- Copilot's own slash commands appear in the composer, except those T3 Code replaces: use the
  **Permissions** menu instead of `/allow-all`, Plan mode instead of `/plan`, and scheduled tasks
  instead of `/every` and `/after`. `/fleet` is not available. `/every list` and `/every stop <id>`
  still work, for schedules Copilot already has.

## MCP Apps

MCP tools that come with an interface show it in the thread.

## Background agents

Stop a running background agent from **Lineage** without ending the turn.

## Generated text

Copilot can write thread titles, commit messages, branch names, pull request titles and
descriptions, and review guides when you select it for text generation in **Settings**. It is not
chosen automatically, because generated text uses your Copilot quota.

Thread titles can avoid that. Turn on **Free thread titles** in the provider's settings and titles
are first asked of one of Copilot's free utility models, when your account has one, whichever model
you selected. If that model is unavailable, its answer is unusable, or it takes longer than **Free
title time limit** (30 seconds unless you set another), the title falls back to your selected model
and uses your quota.

Review guides can only read the checkout and run `git diff`, `git log`, and `git show`. They are not
available on Windows, so choose another model for them there.

## If Copilot reports it is not compatible

T3 Code and the Copilot CLI have to speak the same protocol. The message says which one is behind:

- **The Copilot CLI is too old.** Update it. **Settings > Providers** offers the update when npm
  installed Copilot; otherwise update it the way you installed it. If you have more than one copy,
  set **Binary path** to the newest one.
- **The Copilot CLI is newer than T3 Code supports.** Update T3 Code.

The version shown in **Settings > Providers** is the copy T3 Code runs. It can be older than the one
`copilot --version` reports in your terminal, because the interactive CLI downloads updates for itself.
