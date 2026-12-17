# Bot

Bot (Beta) gives an environment a single persistent coordinator session that acts as your daily entry point. Talk to it like any other conversation: it triages requests, runs quick checks in background subagents, launches isolated worktree threads for larger tasks, supervises coding threads across projects, and babysits pull requests.

## Enable and configure Bot

1. Bot is on by default. You can enable or configure it directly in **Settings → Bot** (on mobile: **Settings → Agents → Bot**), or turn it off in **Settings → Labs → Bot** (on mobile: **Settings → Maintenance → Bot**; on headless hosts: `"botEnabled": false` in `~/.t3/userdata/settings.json`).
2. Core settings in **Settings → Bot**:
   - **Name and icon** — Rename `Bot` (for example to a custom pet or assistant name) and pick its pet icon (`paw` by default, or `cat`, `dog`, `rabbit`, `bird`, `squirrel`, `turtle`, `fish`, or `bot`). Every entry point, menu item, and `@` mention updates to match your custom name and icon.
   - **Model** — Keep **Automatic** to follow a ready default model on the environment, or pin a specific provider, model, and effort level for coordination.
   - **Supervision model** — Reuse Bot's model by default, or pick a lighter, faster model for background supervision and automated remediation.
   - **Supervision scope** — Choose **Only threads I @-mention** (default; this also covers threads Bot starts) or **Supervise all active threads**.
   - **Automatically fix issues before reporting** — Enabled by default; wakes background supervision only when a supervised thread needs recovery or follow-up. Tool and command permission approvals always require your confirmation.
   - **Custom instructions** — Optional coordination instructions synced into Bot's `AGENTS.md`.
3. Additional options (**Entry position**, **Semantic stall inspection**, **Pre-triage newly assigned issues**, **Subagent and side chat history**, and **WeChat**) live under **Advanced** on the same page.

## Open Bot

- **Web and desktop** — Open Bot from its sidebar or composer shortcut (depending on **Entry position**) or run **Open Bot** (using your custom name) from the command palette; clicking the same entry point again jumps back to your previous thread. `/bot` hosts the **Mission panel** and **Memory & instructions** inside the thread details panel:
  - **Needs your call** — Collects permission approvals, agent questions, paused auto-retries, delivery checks, and new-issue triage in one queue where you can allow, decline, answer, or resume inline.
  - **Active & deliveries** — Shows supervised threads, linked PR or delivery progress, expandable fault diagnosis and supervision notes, health checks, and a quick **To do** dock for capturing follow-ups and starting threads.
  - **Memory & instructions** — Opens inside the details panel from the header to view or edit `MEMORY.md` and standing instructions.
- **Mobile** — Tap the dedicated **Bot** tab (labeled with your custom name) in the bottom navigation bar. When decisions are waiting, a single-line banner under the header opens the same two-tab **Mission panel** (as a bottom sheet on phones or an inspector column on tablets), and **Memory & instructions** and **Bot settings** live in the header menu. When Bot is enabled and pushes the total tab count past five slots, **Usage** moves from the main bar into the top of **Settings** by default (and remains customizable under **Settings → Navigation tabs**).

## How work and `@` mentions are routed

- **Quick requests** — Questions, codebase lookups, and one-off checks run in background subagents without cluttering your thread list.
- **Feature work and bug fixes** — Start new top-level worktree threads in the right project. Bot replies with a link to the thread so you can follow along or take over.
- **`@`-mentioning Bot from any thread** — Type `@` followed by your Bot's custom name (or `@bot`) in any coding thread's composer. Sending that message automatically adds the thread to Bot's supervised list and wakes Bot with the thread link and your message excerpt—even when global supervision is set to **Only threads I @-mention**.
- **Per-thread pause and resume** — Pause or resume supervision for an individual thread anytime from that thread's action menu.

## Scratch session, memory, and WeChat

Bot runs as a projectless session inside `<t3-home>/scratch/bot` (`~/.t3/userdata/scratch/bot` by default) and keeps durable preferences and active context in `MEMORY.md`, separate from your code repositories.

If [WeChat](./wechat.md) is paired on the environment, Bot appears at the top of the WeChat target thread list under your custom name and serves as the default target when no other thread is selected. WeChat is opt-in per environment: turn on **Enable WeChat connection** in **Settings → Bot → WeChat** to reveal its status, **Bind WeChat**, and **Manage WeChat** controls; the Bot page header no longer carries a WeChat control.
