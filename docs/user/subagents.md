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
