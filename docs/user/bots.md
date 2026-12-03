# Bots

A Bot is a conversation that coordinates instead of coding. It hands work to worker threads,
follows them, and keeps notes. A Bot belongs to no project: it sends each worker to the project the
work is in, and can reach your linked environments. Switch the top of the sidebar from **Threads**
to **Bots** to see your Bots, what needs you, and their workers as sessions; workers stay out of the
thread list.

## Starting a Bot

- **From scratch:** choose **New Bot** in the sidebar or the command palette, and pick the machine it
  runs on and its model. The Bot opens by asking what to look after. Tell it in the chat, such as
  "Keep track of everything I have going on across my projects and tell me what needs me." It saves
  that as its instructions and names itself; you can edit the instructions later on the Bot's page.
- **From a thread:** in a thread's menu or the command palette, choose **Start a Bot from this
  thread**. The new Bot starts with a summary of the thread, and that thread becomes its first
  worker.

## Working with a Bot

- When a worker finishes or asks something, the Bot is told and follows up. It answers its workers'
  questions itself and asks you only when the decision is yours. Ask it to watch other threads or
  workflow runs too.
- The chat holds what the Bot says to you. Work it does on its own, such as following up on a
  worker, stays out of the chat unless it has something you need to know.
- Ask a Bot to do something on a schedule ("every weekday morning, check my open PRs") or when a
  webhook fires, and it sets up a routine. Each run wakes the Bot, which hands the work to a
  worker and tells you only what matters. The Bot's panel lists its routines, where you can pause,
  run or delete them.
- The Bot's panel lists the MCP servers and skills it can use. Switch one off there and the Bot
  goes without it, and so do the workers it starts afterwards. Ask the Bot to connect a new MCP
  server and it adds the server for itself and its workers only; no other agent gets it. It asks for
  any key in a private card. See [MCP servers and skills](./tools.md).
- Bots and their workers run in Auto or Full Access, so they can work without stopping for
  approvals.
- The panel beside a Bot's conversation holds its avatar, instructions and notes, which you can
  edit. You can also ask the Bot to pick its own avatar.
- In **Bots**, **Needs you** lists the questions and approvals waiting on you and the workers' pull
  requests ready for review, across all your Bots. **Sessions** lists the workers with work open,
  each marked with its Bot on the project icon. A worker that is done, with no open pull request
  and nothing waiting, settles itself. Use the Bot filter beside search to show some Bots only.
- A Bot's chat shows what its workers need from you above the composer, where you can settle,
  snooze or review each one.
- Workers don't notify you themselves: the Bot follows them up and tells you what matters. Only a
  worker that needs your approval notifies you.
- To move a Bot to one of your linked machines, choose **Continue on another machine** from its
  menu. It takes its conversation, instructions, notes, routines and tool switches with it. Its
  workers stay where they are and go back to that machine's thread list, so a Bot moves only once
  none of them is working. Webhook routines arrive switched off, because their address changes.
- Archive a Bot when you are done: its workers go back to the thread list and it stops being
  woken. Unarchive it to take them back.
