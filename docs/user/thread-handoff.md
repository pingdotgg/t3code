# Hand off to a fresh thread

Type `/handoff [note]` in chat to have your agent write a self-contained Markdown handoff and start a new thread. The optional note tells the agent what to focus on. The new thread starts with none of the conversation. Its first message contains the handoff file, including the current state and what to do next.

The agent saves the file on the source machine in `$T3CODE_HOME/handoffs/`, or `~/.t3/handoffs/` when `T3CODE_HOME` is unset, never inside your repository. The server accepts handoff files from that folder in any thread, whatever its access level. The original thread shows **Handed off to**, and the new thread shows **Handed off from**. On web and desktop, open the thread relationships menu to follow either link. On mobile, the thread header shows the related thread's name.

To hand off to a linked machine, name it in the note. The agent should commit and push the branch before handing off so the new agent can pick up your changes there.

**Continue on another machine** moves the existing thread with its transcript, while `/clear` starts a fresh agent session in the same thread.

## For scripts, dp and dispatch

```sh
t3 thread handoff --file <path> [--thread <id>] [--environment <id> [--project <id>]] [--title <t>] [--json]
```

Pass an existing handoff file. The source thread defaults to `$T3CODE_THREAD_ID`. Omit `--environment` to start on the current machine. On a linked machine, the new thread starts in the project with the source's repository; pass `--project` when the source has no repository to match or several projects there share it. The command prints the new thread ID. With `--json`, the ID is in `threadId`.

If the handoff file names dp or dispatch state, such as `.claude/work/CURRENT.md`, a spec under `.claude/plans/`, or a dp initiative slug, the new agent resumes through that state first.
