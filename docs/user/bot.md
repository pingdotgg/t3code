# Bot

Bot (Beta) gives an environment a single persistent coordinator session that acts as your daily entry point. Talk to it like any other conversation: it triages requests, runs quick checks in background subagents, launches isolated worktree threads for larger tasks, supervises coding threads across projects, and babysits pull requests.

## Enable and configure Bot

1. Bot is on by default. To turn it off or back on, use **Settings → Labs → Bot** under the **Beta** section on the environment that should coordinate work (on mobile: **Settings → Maintenance → Bot**; on headless hosts: `"botEnabled": false` in `~/.t3/userdata/settings.json`).
2. Open **Settings → Bot** (on mobile: **Settings → Agents → Bot**) to customize how it looks and behaves:
   - **Name and icon** — Rename `Bot` (for example to a custom pet or assistant name) and pick its pet icon (`paw` by default, or `cat`, `dog`, `rabbit`, `bird`, `squirrel`, `turtle`, `fish`, or `bot`). Every entry point, menu item, and `@` mention updates to match your custom name and icon.
   - **Entry position** — Put the Bot shortcut as a shoulder tab directly above the chat composer (**Above chat composer**, default) or at the bottom of the left sidebar (**Bottom of left sidebar**). The top-right header button is gone; the sidebar shortcut only appears for the sidebar placement.
   - **Subagent and side chat history** — Choose how far back the Bot page's details panel lists finished subagents and side chats (**Last hour**, **Last 6 hours**, **Last 24 hours**, **Last 7 days** by default, or **All history**). Running and pending work always stays visible, and the panel offers **Show older** / **Follow time window** to widen or collapse the range on demand.
   - **Model** — Keep **Automatic** to follow a ready default model on the environment, or pin a specific provider, model, and effort level for coordination.
   - **Supervision scope** — Choose **Only threads I @-mention** (default; this also covers threads Bot starts) or **Supervise all active threads**.
   - **Automatically fix issues before reporting** — Enabled by default; wakes coding threads to fix failing checks, merge conflicts, or clear review feedback before reporting back. Tool and command permission approvals are never auto-granted.
   - **Custom instructions** — Optional coordination instructions synced into Bot's `AGENTS.md`.

## Open Bot

- **Web and desktop** — Depending on **Entry position**, click the pet icon at the bottom of the left sidebar or the shoulder tab just above the chat composer (the sidebar shortcut is also hideable), or run **Open Bot** (using your custom name) from the command palette. Bot opens on its own clean `/bot` view without repository, branch, or terminal clutter; the same entry point jumps back to your previous thread. The Bot page also has a details panel for subagents, side chats, automations, and usage, and a split panel can open a subagent or side chat beside the conversation.
- **Mobile** — Tap the dedicated **Bot** tab (labeled with your custom name) in the bottom navigation bar. When Bot is enabled and pushes the total tab count past five slots, **Usage** moves from the main bar into the top of **Settings** by default (and remains customizable under **Settings → Navigation tabs**).

## How work and `@` mentions are routed

- **Quick requests** — Questions, codebase lookups, and one-off checks run in background subagents without cluttering your thread list.
- **Feature work and bug fixes** — Start new top-level worktree threads in the right project. Bot replies with a link to the thread so you can follow along or take over.
- **`@`-mentioning Bot from any thread** — Type `@` followed by your Bot's custom name (or `@bot`) in any coding thread's composer. Sending that message automatically adds the thread to Bot's supervised list and wakes Bot with the thread link and your message excerpt—even when global supervision is set to **Only threads I @-mention**.
- **Per-thread pause and resume** — Pause or resume supervision for an individual thread anytime from that thread's action menu.

## Scratch session, memory, and WeChat

Bot runs as a projectless session inside `<t3-home>/scratch/bot` (`~/.t3/userdata/scratch/bot` by default) and keeps durable preferences and active context in `MEMORY.md`, separate from your code repositories.

If [WeChat](./wechat.md) is paired on the environment, Bot appears at the top of the WeChat target thread list under your custom name and serves as the default target when no other thread is selected. WeChat is opt-in per environment: turn on **Enable WeChat connection** in **Settings → Bot → WeChat** to reveal its status, **Bind WeChat**, and **Manage WeChat** controls; the Bot page header no longer carries a WeChat control.
