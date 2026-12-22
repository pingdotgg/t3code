# Subagents and delegation

T3 Code supports running parallel agents—either spawned natively by a provider or delegated through T3 Code's orchestration tools—so a parent thread can split up research, implementation, or reviews across models, worktrees, or machines.

## Two kinds of subagents

| Type                         | How it starts                                                                                                                                                        | Interactive?                                | Where approvals go                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------- |
| **T3-delegated subagent**    | Agent calls `delegate_task` (supports choosing another provider/model, an isolated git worktree, or a [linked machine](./remote-access.md#link-another-environment)) | Yes—has its own composer                    | In the child thread (and surfaced via parent)            |
| **Provider-native subagent** | Spawned internally by Claude, Codex, Grok Build, Antigravity, fx, or Pi                                                                                              | Read-only—message the parent thread instead | Bubbles up to the parent thread with the subagent's name |

> Tip: Type `@` and part of a model name (such as `@opus` or `@opus:opencode`) in your prompt to tell the agent which model to delegate to without changing the current thread's model.

## Follow and manage subagents

- Expand the work duration and select a subagent to see its timeline. Use **Show more** to reveal the remaining agents in place and **Show less** to shorten the list. On mobile, tap the agent count beside the collapsed duration to open **Agents**.
- **Side panel vs. main view**: On web and desktop, subagents open as a tab in the right panel by default (`Cmd`/`Ctrl`-click or middle-click opens in the main view). Change the default in **Settings → Chat → Open subagents and side chats in**.
- **Stopping & archiving**: Pressing **Stop** on a parent thread also stops its delegated subagents. Wait for or cancel active delegated tasks before archiving the parent thread.
- **Permissions**: A delegated subagent can never exceed its parent thread's [permission mode](./permission-modes.md).
- **PR watching**: Subagents cannot watch pull requests—the parent thread watches PRs instead.
- **Linked machines**: Delegating to a linked machine runs a regular thread on that host and wakes the parent when done; you can watch it live (read-only) without pairing directly ([Read a linked machine's threads](./remote-access.md#read-a-linked-machines-threads)).

## Choose models with your own tiers

The model router lets you name the kinds of work you hand to subagents and pick a provider, model and reasoning level for each. For example, a `quick-fixes` tier can run on a small, cheap model while `architecture` runs on your strongest one, even when that is another provider.

1. Open **Settings → Agents → Model router**. Tiers belong to one environment, so choose the environment first if you have several.
2. Add a tier with a name, a description of the work it is for, and a model. **Add suggested tiers** fills in names and descriptions to start from; choose a model for each one you want to use.
3. Turn on **Use model tiers for subagents**. Your threads pick it up on their next message.

Agents choose a tier by its description, so write it like an instruction: "Renames, formatting, lint fixes, and quick lookups." A few things to know:

- **It guides agents, it doesn't force them.** An agent can still use its own subagents when no tier fits. Name a model in your prompt to override the tiers.
- **Tiers apply to subagents, not to the thread you are typing in.** Subagents that are already running keep their model.
- **A tier without a model is ignored**, and agents are told when a tier's provider is off or signed out.
- **Delegating to a linked machine** uses that machine's models, not your tiers.

If you already route Claude Code subagents with your own hook, it keeps running inside T3 Code and can give Claude different advice. Turn off one of the two for that Claude account.
