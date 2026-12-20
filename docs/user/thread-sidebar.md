# Working with threads

Use a separate thread for each task. Choose **New worktree** when a task needs its own Git branch and working directory; threads sharing a checkout share its branch, so T3 Code blocks branch switches while one is running.

## Filter the thread list

On web and desktop, open **Projects** beside Search. If you have multiple environments, expand **All environments** and uncheck the ones you want to hide. This also hides their drafts and search results. Check **All environments** to show everything again.

The app remembers your choices on this device. New environments appear by default. If you hide the last environment that contains your selected project, the filter switches to **All projects**. If you uncheck every environment, the app remembers the project and restores it when you select an environment that contains it.

## Start a thread

- **Web and desktop**: **New thread** opens the project picker when you have multiple open projects (unless the sidebar is filtered to one project). `Shift`-click to start in the current project. To reuse an existing worktree, choose **New thread in this worktree** from the branch toolbar.
- **Mobile**: **New thread** uses the current, filtered, or last-opened project. Disable **Settings → General → Use last project** to pick every time.
- **Defaults**: New threads inherit your last model and mode unless the project sets its own model default.

### Start without a project

Threads don't require a project. Pick **No project** (or press `mod+alt+n` on web/desktop) to start a scratch thread in `~/.t3/scratch/<date>-<slug>-<id>`.

- The switch at the top of the thread list keeps these threads apart: **No project** lists them from every machine, and **Projects** lists everything else. Each side shows how many of its threads wait on you, and the app remembers your choice. On web and desktop, each side also shows the shortcut that starts a thread there (`mod+n` for **Projects**, `mod+alt+n` for **No project**); it works from either side, and the list moves to the side that holds the new thread.
- Each side keeps its place: switching back returns to the spot in the list you left. Where the page sits beside the list (web, desktop, and a wide tablet or unfolded phone), it also returns to the thread you had open there, and on web and desktop it comes back as you left it (chat position and side panel). The first time you switch to **No project** there, it opens a scratch draft, so you can type right away. While it is selected, **New thread** starts a scratch thread, and opening the app starts a draft there. On mobile, tap the bar at the bottom of the list to start one with the keyboard already open.
- **No project** hides threads that an agent started, such as threads a bot opened over MCP. Use the agent button next to search (web/desktop) or the list filter (mobile) to show them.
- Deleting a scratch thread leaves its folder on disk.
- Git branch, worktree, and diff controls are hidden (and scratch threads are unavailable if your T3 data directory itself is inside a Git repo).
- Choose **Turn into project** from the thread menu to make the folder a project in place. To start a repository, choose **Initialize Git** in [Git actions](./source-control.md#show-git-actions).

### Talk to the bot

The bot is one conversation with your agent that never ends, for quick questions and errands outside your projects.

- **Open it**: On web and desktop, click **Bot** at the top of the sidebar or press `` alt+` ``, and the bot opens as a sheet over the main pane, with the page you were on set back behind it. Click **Bot** again, press `Esc` or the same shortcut, or pick another thread, and the page you were on is still there. On Android, tap the bot button above **New thread**: the conversation slides up from the bottom, and you close it by dragging it down or pressing Back.
- **Floating bot**: On desktop, `` alt+` `` in another app opens the bot in a floating panel over it. Throw the panel toward a screen edge and it waits there as a small button; click or drag the button, or press `` alt+` ``, to bring the panel back. On a Mac the panel is only as tall as a short conversation needs; the height you drag its edge to is the most it grows to. Drag a top or bottom edge all the way down to leave only the composer; sending a message (or dragging the edge back out) unfolds the conversation to the height you used before.
- While the bot works, the **Bot** capsule on web, desktop, and Android expands to show the bot's latest text, how long it has been working, and how many messages wait in its queue.
- **Token usage**: The **Tokens** tab of the bot's side panel (the work drawer on mobile) shows what the bot spent over the last 24 hours, 7 days or 30 days, split into its conversation, its routines and the tasks it delegated. On web and desktop, the line under the conversation shows the last 24 hours and the work running now; click it to open the tab. Costs are estimates at API list prices, and a subscription bills differently. A model reached through a gateway route (`team/claude-opus-5-5`) costs as the model it names; a gateway's own model names show no cost until you set a price or **Map to** a model under **Usage → Model prices**. Tokens from the agent's other requests, such as compaction and subagents, count in the totals but not in the cost, because the agent does not report their cache split. Threads the bot launched are not counted.
- **Send while it works**: A message you send while the bot works steers its current turn, whatever your [follow-up behavior](./composer.md#send-while-the-agent-is-working) setting, and the opposite action steers too. A turn that can't take it, such as `/compact`, keeps the message in the queue.
- **Answer its questions**: The bot can leave multiple-choice questions for you in the **Questions** tab of its side panel (web and desktop) or its drawer (mobile). On web and desktop, each question also shows as a card under the bot message that asked it, in its conversation and in the floating bot, and keeps your answer there once the bot records it. The card and the tab share your picks, so an answer goes out once from either. The answer it recommends is already picked: change any pick, type your own answer, or choose **Answer later** to leave a question out. **Send** in the tab gives every picked answer to the bot in one message, and **Send** on a card gives only that card's answers. To find a question's message from the tab, press the speech bubble beside it: the conversation scrolls to the bot message that asked it and rings it for a moment, loading older messages when it has to. The tab, the closed panel's edge tab, and the drawer button count the questions still waiting on you.
- **One per machine**: Each machine keeps its own bot. When more than one machine has a bot, choose which one this device shows from the header of the conversation.
- **Folder**: The bot works in `~/.t3/bot`. To change it, use **Settings → Worktrees → Bot location** on web and desktop or **Settings → Threads → Bot** on mobile. The folder can't be inside the scratch folder.
- **Long conversations**: When the agent compacts the bot's context, your next message starts a **New session** in the same conversation. The new session gets a summary, the earlier messages (yours in full, the bot's replies shortened), and the way to read the full history. `/clear` starts a new session without them.
- The bot doesn't appear in the thread list or search, and you can't archive or delete it.

### Sync the bot between trusted machines

This fork can copy bot conversations and documents between two hosts. Sync is off by default. Each host keeps its own thread and agent session. After syncing, choose the other host in the bot header to continue there even if the first host goes offline. When they reconnect, each host appends the messages it missed. The two branches can appear in a different order on each host.

1. Open the bot on both hosts. Use dedicated folders on the same filesystem as each host's T3 Code data. Back up both folders first. Do not use a home directory, a repository or a folder with secrets.
2. [Link the hosts](./remote-access.md) **once**, from A to B, with **Full access**. Only do this with machines you trust with all your work. Full access grants much more than bot sync. One link carries changes in both directions.
3. For automatic handoffs, choose an [OpenRouter text generator](./text-generation.md) under **Settings → Threads → Text generation model** on each host. Use a model that supports structured output and zero data retention. Enabling sync with these models sends excerpts from both branches, bot thread IDs and draft handoffs to OpenRouter. Calls can incur charges on each host. No agent tools or files are passed to the models.
4. Read each host's ID from `environment-id` beside `settings.json` (normally in `~/.t3/userdata`). On B, use `t3 auth session list --json` to identify the new link by creation time and client label. Use its `sessionId`, not a token or pairing code. Do not approve a session you cannot identify.
5. Create `bot-sync.jsonc` beside each host's `settings.json`. Use the absolute physical path of its own bot folder. Replace the sample IDs and paths below.

On A:

```jsonc
{
  "folder": "/home/alex/.t3/bot",
  "outbound": ["B-environment-id"],
  "inbound": [],
}
```

On B:

```jsonc
{
  "folder": "/Users/alex/.t3/bot",
  "outbound": [],
  "inbound": [{ "environmentId": "A-environment-id", "sessionId": "link-session-id-on-B" }],
}
```

The servers sync periodically while both bots are idle. Large histories can take several passes. Confirm a test message and a file arrived before going offline. Remove either policy file to stop syncing. To revoke access, also unlink the hosts. Existing copies remain. Pairing again requires approving the new session.

- **Automatic handoff:** When each bot has messages missing from the other, A drafts a handoff and B checks it. They exchange revisions for up to three rounds, stopping as soon as one accepts the other’s draft. The same handoff appears on both hosts and is quoted before the imported messages on the next ordinary prompt. If a model is unavailable or the hosts disagree, the bots leave questions for you instead of claiming agreement. One-sided changes and document edits alone do not trigger model calls. A failed model call is not automatically repeated.
- **Conversation:** The next ordinary prompt includes recent imported text as quotations with source thread IDs. Older messages stay readable in the thread. Messages matching common credential patterns stay on the source host, including any false matches. Attachments, tools, schedules, pending requests, agent-initiated turns and provider sessions stay local. Clearing context or rewinding on one host does not erase copies on the other.
- **Documents:** Sync covers non-executable UTF-8 text (`.txt`, `.md`, `.markdown`, `.rst`, `.csv`, `.tsv`) up to 1 MiB per file. It skips hidden files, links, known instruction files, common credential patterns and machine state. Filters cannot recognize arbitrary secrets in prose or files. Keep sensitive content out of both bots and treat received documents as untrusted data.
- **Conflicts:** A one-sided deletion propagates. An edit survives a concurrent deletion. If both hosts edit a file, B's version keeps the name and A's becomes a `.conflict-…txt` copy on both hosts. Copy what you need into the original. Conflict copies stay local after creation. Replaced and deleted originals remain in `bot-backups` beside the policy file, named by the SHA-256 hash of the relative path and a unique suffix. Review and prune these backups yourself.

### Start in the background and multi-model runs

- **Background start** (web/desktop): Press `Cmd+Enter` (macOS) or `Ctrl+Enter` (Windows/Linux) in a new thread to submit it and immediately open another draft with the same workspace mode and base branch.
- **Send and go to next** (web/desktop): Press the same shortcut in an existing idle thread to send and open the next thread in the list. After the last thread, it opens a new thread. If your send shortcut already requires `Cmd/Ctrl+Enter`, add `Shift`.
- **Same prompt, multiple models** (web/desktop, Git projects): `Shift`-click models in a new thread's model picker to select several. Sending starts a separate thread and worktree for each model.

## Move a thread on the same machine

Choose **Move to project…** from an idle thread's menu or the command palette. The thread keeps its conversation and link. The next message runs in the destination project folder. Files stay in the folder where you left them.

If a turn fails because its workspace folder is missing, T3 pauses sending and shows recovery options at the end of the conversation. If you restore the folder yourself, use **Check again** to re-enable sending.

- **Change project folder** opens the folder picker on the thread's machine. Threads that use the project folder pick up the new path. For a thread in a missing worktree, **Choose folder** changes that thread's workspace.
- **Continue without project** moves only this thread to an empty folder managed by T3 Code. Use **Move to project…** when you want to attach it to a project again.

## Sidebar layout and organization

- **Resize or hide** (web/desktop): Drag the sidebar's right edge past its minimum width to hide it; hover the left window edge and click or drag the handle to bring it back.
- **Drop files onto a thread** (web/desktop): Drag files from your computer onto any thread row to open it and attach them to its composer.
- **Pin and reorder**: Pin a thread from its menu or drag threads between **Pinned**, **Active**, and **Settled** (or drag out of **Snoozed** to wake). On mobile, use **Arrange threads** or **Move up / Move down** in the thread menu. Custom order syncs across devices (requires an up-to-date server).
- **Undo** (web/desktop): Unpinning, settling, snoozing, archiving, or discarding a draft shows a 5-second **Undo** toast (`mod+z`).
- **Titles**: Choose **Regenerate title** from a thread's menu, or customize title style in **Settings → Threads → Text generation → Thread title instructions** (global or per-project).

### Working section (beta)

Enabled by default (**Settings → General → Working section**, per device). Unpinned threads that are actively running—or waiting on subagents, watched PRs, or monitors—collapse into a **Working** section below Active, and return to the top of Active when they finish, fail, or need input. Threads in a group (beta) stay with their group in Active or Pinned.

On web and desktop, drag a thread in **Active** to change its position. When a thread returns from **Working**, it goes to the top of **Active**. The other threads keep their order.

### Thread groups (beta)

Enable **Settings → Labs → Thread groups** for each machine. The setting belongs to the machine, so web, desktop, and mobile all follow it. A group keeps threads with a shared goal together in the sidebar. Its threads can be in different projects and on different machines.

**Add to group** and **Move to group** hide a group once all its threads are settled. Reopen a thread to list the group again. Typing a listed group's name joins it. Typing a settled group's name creates a separate group.

- **Add threads** (web/desktop): Open a thread's sidebar menu and choose **Add to group…**. When the menu has more organize actions, it is under **Organize**. In the dialog, pick a group, or type a name and click **Create group**. **Remove from group** takes a thread out.
- **Add threads** (mobile): Long press a thread and open **More** (iOS) or **More → Organize** (Android). **Add to group** lists the groups to join and **New group…**, which asks for a name. When there is no group to join, **Add to group…** asks for a name right away. For a thread already in a group, **More → Group** (iOS) lists the other groups, **New group…**, and **Remove from group**; on Android, **Move to group** and **Remove from group** show.
- **Add several threads** (web/desktop): Select the threads and right-click one of them. Choose **Add to group**, then pick a group or **New group…**. When there is no group to join, **Add to group…** opens the same dialog. In both menus, **Add** becomes **Move** when the thread, or any selected thread, is already in a group.
- **Start a thread in a group** (web/desktop): Choose **New thread in group** in the group's **⋯** menu. It opens a draft that joins the group when you send it. When the group's threads are in more than one project or on more than one machine, pick where the thread starts. The draft is separate from the project's normal new-thread draft.
- **Drag** (web/desktop): In **Pinned** and **Active**, drop a thread on a group's heading or between its threads to add it. Drag a thread out of the group to remove it. Drag the heading to move the whole group. In **Active**, groups list above ungrouped threads.
- **Threads an agent starts**: When a thread starts another thread, the new thread joins its group. If the first thread has no group, both join a new group named after it. This also applies to a thread started on a linked machine when both machines have the setting on. A fork joins the group of the thread you forked, and a thread with no group joins a new group with its first fork. Subagents, side chats, delegated tasks, and workflow steps do not join groups, and a thread one of them starts gets no new group. A thread you take out of a group stays out. If you take the first thread out, the next thread it starts joins a new group with it.
- **Ask an agent**: Agents can read each thread's group and add or remove threads, on this machine and on linked machines. Ask one to organize your threads, or schedule a task that keeps them organized. Agents can also choose an icon for a group.
- **What each row shows**: On web and desktop, grouped rows follow your sidebar row settings and show the provider icon without the model name. On mobile, rows show only the details that differ between the group's threads.
- **Collapse a group**: Click or tap its heading. Groups in **Snoozed** and **Settled** start collapsed. On web and desktop, a collapsed group shows its most urgent thread status in place of the count. Mobile shows a status dot. Working and waiting threads take priority over unread results. The thread you have open stays visible. Each device remembers which groups you opened or closed.
- **Act on the group on mobile**: Long press the group's heading or tap its **⋯** to rename the group or ungroup its threads.
- **Act on the group** (web/desktop): Right-click the group's heading or open its **⋯** menu. It ungroups the group's threads, or opens **Edit group** to change its name and icon. Pin, settle, reopen, snooze, and wake act on the threads under that heading. **Unpin group** in **Pinned** unpins every pinned thread in the group, also threads in other projects and snoozed threads. Snoozed threads stay snoozed. A group with threads in more than one section has a heading in each. Each thread still has its own menu and hover controls. **Settled** lists a large group one page at a time: a count such as **10+** means more of the group's settled threads are below **Show more**.
- **Order**: A group stays in place while its threads run, ask for input, or finish, also with the **Working** section on. The first thread in the group lists first, and new threads join below the others. Snoozed and settled threads stay in their sections.
- **Snoozed groups**: A thread you add to a group whose open threads on that machine are all snoozed is snoozed with them, until the latest wake time set when it joins. Settled and archived threads do not count, and a thread that waits on you stays awake.

While the setting is off for a machine, its threads list as normal threads on every device, and its agents cannot see or change groups. The threads keep their groups, which show again when you turn the setting on. A group with threads on several machines shows only the threads from machines that have it on.

Mobile cannot start a thread in a group, drag threads, add several selected threads to a group, or pin, settle, or snooze a whole group; use web or desktop for those. Threads on a machine with an older server cannot join a group until you update it. Rename and ungroup do not reach archived threads, or older settled threads this device has not loaded.

### Group threads by project (beta)

Enable **Settings → Labs → Boring sidebar (group by project)** on web, desktop, or mobile (per device) to group active threads into collapsible project folders. It applies to **Projects** only: each **No project** thread is its own folder, so that list never groups. Pinned threads stay above; Snoozed and Settled stay below. In this mode, the Working section and active thread reordering are disabled (dragging a thread onto the composer on web/desktop still works). On web and desktop, drop a thread on another project's folder to open **Move to project…** with that project chosen.

On web and desktop, set **Settings → General → Project order** to **Manual**, then drag a project heading onto another heading to move the folder and its threads. Pinned projects stay above unpinned projects.

## Settle, snooze, and archive

| Action      | When to use          | Effect                                                                                                                                         |
| ----------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Settle**  | Task is done for now | Moves to **Settled**; stays searchable; any new message reactivates it. Closes idle terminals (and stops actions with `stopOnSettle: true`).   |
| **Snooze**  | Defer until later    | Hides until wake time (thread keeps working in the background). Wakes early on approvals, questions, errors, or new messages.                  |
| **Archive** | Out of the way       | Leaves sidebar and search; lives in **Settings → Archive**. Refuses new messages (including from agents and scheduled tasks) until unarchived. |

> Tip: If a scheduled task targets a thread, settle it instead of archiving—archiving causes scheduled runs to fail.

### Settlement rules and hooks

- **Automatic settlement** runs even while your apps are closed. By default, the server settles a thread after 7 days of inactivity or when [its PR](#link-a-pull-request) merges or closes. Active work, pending questions or approvals, and background work the agent is waiting for block automatic settlement. Configure rules in **Settings → Threads** (per environment or **All environments**), including **Keep threads with a PR**.
- **Per-thread override**: Click the thread's title above the chat → **Auto-settle behavior → Never** to exempt a single thread.
- **Drag-to-settle** (web/desktop): Press and drag down/up from a thread's **Settle**, **Un-settle**, or **Wake** button to act on a contiguous range (`Esc` cancels).
- **Offline settle/snooze**: Queues locally (**Pending** / **Waiting to sync**) and syncs on reconnect; remote changes take precedence if the thread changed in the meantime.
- **Worktree cleanup on settle**: Enable **Run in the thread's worktree when the thread settles** on a project action (or `"runOnSettle": true` in `t3.json`), e.g. `cargo clean`, to reclaim disk space automatically in worktree threads.

![Dragging down from one thread's Settle button selects the threads below it; releasing settles all of them and the Settled count goes up](./images/drag-to-settle.webp)

### Snooze options

Customize presets in **Settings → Threads → Snooze options** (durations like `3 hours` or times like `9:00 PM tomorrow`), or pick **Snooze → Custom…** for an exact date/time or duration. **Snooze → Indefinitely** keeps a thread snoozed until you wake it (it still wakes early on approvals, questions, errors, or new messages). Choose **Wake thread** to bring a thread back early.

## Link a pull request

The server automatically links open PRs matching an unsettled thread's branch. On web/desktop, right-click any PR link in a thread and choose **Link to thread** or **Unlink from thread** to override it.

Merging or closing a PR can settle the thread if you opened it there, checked it out there, or linked it yourself. This also applies to other PRs in the same stack. While any linked PR is open, merging or closing another PR cannot settle the thread.

An agent can also designate a PR for review when it launches a dedicated thread. That PR can settle the review thread even in a separate worktree. A fork keeps the PR link but loses the review designation. Asking for a review in an existing thread or having the agent link a PR for context doesn’t give it that designation.

## Find and reference work

- **Command palette** (`Cmd/Ctrl+K`): Searches threads across connected environments by title, branch, PR, project, and message contents (use `"exact phrase"` for exact matches). On mobile, use the thread list search (or `Cmd+K` on iPad with a keyboard).
- **Copy reference**: Copies the linked PR URL if one exists, otherwise a thread link that pastes into any composer as a thread chip. Use **Copy link** in the thread menu (or **Copy thread** on mobile) to force a thread link, or **Copy other → Thread ID** for scripts and the `t3` CLI.

## Usage limits, subagents, and thread details

- **Usage limits**: When a provider hits a rate/usage limit (**Limited**), press **Resume** in an empty composer after reset (or send a message). If the provider reports a reset time, choose **Resume at reset** or **Snooze until reset**—or enable defaults in **Settings → Threads** (**Resume after usage limits** / **Snooze until limits reset**). If the provider refuses a scheduled resume without giving a new reset time, T3 Code retries after 2, 5, and 15 minutes. Choose **Cancel auto-resume** or stop the thread to cancel the next retry.
- **Subagents**: Follow delegated work in the conversation or tap the agent count beside the collapsed work duration on mobile. On web and desktop, you can also use **Lineage** or the right panel's **Subagents** tab. With proactive panels enabled, the tab opens automatically when a new subagent starts. After you dismiss it, it stays closed until another subagent starts or you reopen it. Stopping a parent thread also stops its delegated subagents. Subagents started internally by the provider are read-only. Message the parent thread instead.
- **Running dev servers** (web/desktop): The thread details card lists local servers started by the thread's terminals or Claude agent with their ports. Click one to open it in the browser panel, or **Stop** to end it (macOS/Linux only).
- **Customize thread details**: Right-click the thread details card or open **Settings → Appearance → Thread details** to show or hide rows. [Git actions](./source-control.md#show-git-actions) is hidden by default on web and desktop.

## Open a thread beside the one you are in

On web and desktop, subagents, side chats, and [threads on linked machines](./remote-access.md#read-a-linked-machines-threads) open as a tab in the right panel by default so your main thread stays visible.

![The right panel, highlighted, open beside a thread. Its + button opens a new tab: Browser, Terminal, Files, Diff, Pull request, Linked items, Device, or Side chat](./images/right-panel.webp)

- Hold `Cmd`/`Ctrl` while clicking (or middle-click) to open in the main view instead.
- Change the default in **Settings → Chat → Open subagents and side chats in**.
- From a right-panel tab, choose **Open in main view** to promote it.
- On mobile, they open in the inspector where available, or full screen otherwise.

## Pop a thread out into its own window (beta)

In the desktop app, enable **Settings → Labs → Thread pop-out windows**. Then choose **Pop out into window** from the thread's title menu, its right-click menu in the sidebar, or the command palette. You can also bind a key to `thread.popout`. The thread opens in its own window, so you can keep it on another screen while you work in the main window.

- A pop-out shows one thread with its thread details, terminal, and right panel. Files, diffs, pull requests, and commands you open or run there stay in that window. It has no thread list.
- To bring a thread back, choose **Return to main window** from the pop-out's title menu, or **Bring back here** in the main window. Closing the pop-out also returns the thread, and leaves the main window where it is. A running turn and open terminals continue.
- When you follow a link to another thread from a pop-out, its own window comes forward if it has one. Otherwise, the thread opens in the main window. A quote takes you to the quoted text in the window that shows it.
- New threads, Settings, and the command palette open in the main window. The pop-out stays open.
- A browser tab that the desktop app hosts stays in the main window. Its tab in the pop-out offers **Return to main window to view browser**. Side chats and other threads opened as right-panel tabs show again when the thread returns.
- Pop-outs close with the main window.

## Side chats

Ask a quick side question about a thread without polluting its history. A side chat starts with the parent thread's context, folder, model, and permissions while the parent keeps working.

- **Start** (web/desktop): Send `/side <question>` or `/btw <question>`, or choose **Side chat** from the right panel's **+** menu.
- **Ask about a passage** (web/desktop): Select text in an assistant message and click **Ask in side chat**. A new side chat opens with the selection quoted in its composer. Nothing is sent until you send it, and the parent thread's draft stays as it is. The action shows once the thread's worktree is set up, and needs a server that supports side chats.
- Side chats stay in their original project. To continue in another project, choose **Fork from this response** under a reply, then move the new thread. On web and desktop, **Context from** links back to the thread that supplied the side chat's context.
- **Find later**: Listed under **Side chats** in thread details (web/desktop) or above the composer (mobile); hidden from the main sidebar.
- **Bring results back**: Click **Add to chat** in the side chat, or `@`-mention its title in the parent composer (not readable by external OpenCode servers).
- **Lifecycle**: Closing an unused side chat deletes it. Deleting or archiving the parent thread deletes or archives its side chats.
