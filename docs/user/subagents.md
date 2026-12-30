# Subagents and delegation

T3 Code supports running parallel agents—either spawned natively by a provider or delegated through T3 Code's orchestration tools—so a parent thread can split up research, implementation, or reviews across models, worktrees, or machines.

## Two kinds of subagents

| Type                         | How it starts                                                                                                                                                        | Interactive?                                | Where approvals go                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------- |
| **T3-delegated subagent**    | Agent calls `delegate_task` (supports choosing another provider/model, an isolated git worktree, or a [linked machine](./remote-access.md#link-another-environment)) | Yes—has its own composer                    | In the child thread (and surfaced via parent)            |
| **Provider-native subagent** | Spawned internally by Claude, Codex, Grok Build, GitHub Copilot, Antigravity, fx, or Pi                                                                              | Read-only—message the parent thread instead | Bubbles up to the parent thread with the subagent's name |

> Tip: Type `@` and part of a model name (such as `@opus` or `@opus:opencode`) in your prompt to tell the agent which model to delegate to without changing the current thread's model.

## Follow and manage subagents

- Expand the work duration and select a subagent to see its timeline. Use **Show more** to reveal the remaining agents in place and **Show less** to shorten the list. On mobile, tap the agent count beside the collapsed duration to open **Agents**.
- **Side panel vs. main view**: On web and desktop, subagents open as a tab in the right panel by default (`Cmd`/`Ctrl`-click or middle-click opens in the main view). Change the default in **Settings → Chat → Open subagents and side chats in**.
- **Fewer status updates**: Turn on **Settings → Labs → Fold background updates** on each device to fold short subagent and pull request updates once a newer reply replaces them. Answers to your messages and longer updates stay in view.
- **Stopping & archiving**: Pressing **Stop** on a parent thread also stops its delegated subagents. Wait for or cancel active delegated tasks before archiving the parent thread.
- **Deleting**: On web and desktop, open the subagent in the main view and choose **Delete** from its title menu. On mobile, touch and hold a finished subagent in **Agents** and choose **Delete**.
- **Permissions**: A delegated subagent can never exceed its parent thread's [permission mode](./permission-modes.md).
- **Speed**: `service_tier` in Codex's `config.toml` does not turn on Fast or Ultrafast for a task on a different model than its parent. Those speeds need the agent to pick them, or you to save them with your default or fallback model.
- **PR watching**: Subagents cannot watch pull requests—the parent thread watches PRs instead.
- **Linked machines**: Delegating to a linked machine runs a regular thread on that host and wakes the parent when done; you can watch it live (read-only) without pairing directly ([Read a linked machine's threads](./remote-access.md#read-a-linked-machines-threads)).

## Captains (Labs)

A captain is a thread that runs other threads for you. You talk to the captain, and it starts, checks and corrects the rest. It leaves the work itself to them: even a small request, such as looking something up or changing one line, goes to a thread. Its chat holds only what you write and what it decides to tell you.

1. Turn on **Settings → Labs → Captain mode**.
2. Open a new thread and type `/captain`, alone or followed by what you want done. To turn an existing thread into a captain, type `/captain` there between turns, or right-click it (long-press on a phone) and choose **Make captain**. It keeps its history and waits for your next message.
3. Ask for something. Write again whenever you like: a captain reads your message even while it works. The last line of the chat shows what it is doing, then how many threads are working or need you.

In the sidebar, a captain's card has one line in its own words about where the work stands, such as "Fixes pushed, waiting on CI". It keeps that line up to date as things change. Below it are how many of its threads are working and how long they have been at it. On a phone, the line is under the captain's title in the thread list. Stopping the captain clears it.

When a thread needs something only you can give, it shows up above the message box in the captain's chat: a question with its choices, an approval, a secret or a sign-in. Your answer goes straight to the thread, so you never have to open it. A sign-in shows what to do instead, and you finish it outside T3 Code. The captain answers the questions it can settle itself. When it needs a decision of its own from you, that shows up in the same place while it keeps working. Pick an answer, or just write back: writing anything else closes its question.

Its threads show only in the captain's thread details (**Agents** on a phone), with the ones that need you first and the model each one runs on. When they all run on the same model, it is named once at the top. Open one to read along, or click its pull request to review it. To change what a thread does, tell the captain, or write to the thread yourself: its message box works like any other. The captain hears what you wrote there with the next message it gets. **Ask the captain** in an open thread takes you to its chat.

To hand a captain a thread you already have, drag the thread onto the captain in the sidebar, or right-click it (long-press on a phone) and choose **Move to captain**. It keeps its history and goes on with its work. The captain reads where it stands, tells you, and carries on with it or asks what you want. To take a thread back, right-click it in the captain's thread details (long-press under **Agents** on a phone) and choose **Remove from captain**. You can take back threads the captain started, too.

- The eye button in the thread details shows the work a captain keeps out of the chat.
- The stop button stops the captain and every thread it runs.
- **Stop being captain** turns it back into a normal thread and shows everything it did.
- When you archive or delete a captain, its threads go with it, including the ones you moved to it. When it stops being a captain, the ones you moved to it come back to your sidebar.
