# Subagents and delegation

T3 Code supports running parallel agents—either spawned natively by a provider or delegated through T3 Code's orchestration tools—so a parent thread can split up research, implementation, or reviews across models, worktrees, or machines.

## Two kinds of subagents

| Type                         | How it starts                                                                                                                                                        | Interactive?                                | Where approvals go                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------- |
| **T3-delegated subagent**    | Agent calls `delegate_task` (supports choosing another provider/model, an isolated git worktree, or a [linked machine](./remote-access.md#link-another-environment)) | Yes—has its own composer                    | In the child thread (and surfaced via parent)            |
| **Provider-native subagent** | Spawned internally by Claude, Codex, Grok Build, Antigravity, fx, or Pi                                                                                              | Read-only—message the parent thread instead | Bubbles up to the parent thread with the subagent's name |

> Tip: Type `@` and part of a model name (such as `@opus` or `@opus:opencode`) in your prompt to tell the agent which model to delegate to without changing the current thread's model.

## Delegation roles

When the agent delegates with `delegate_task`, it can pick a role that describes what the child should do. T3 Code ships with five built-in roles:

| Role            | Use for                                                             |
| --------------- | ------------------------------------------------------------------- |
| **Explorer**    | Read-only codebase search, tracing, and discovery                   |
| **Implementer** | Writing code, editing files, and implementing changes               |
| **Verifier**    | Running tests, builds, linters, and checking runtime behavior       |
| **Reviewer**    | Code review, diff audits, and finding bugs or regressions           |
| **Advisor**     | Architecture, design trade-offs, and planning without editing files |

The agent sees each role's "when to use" description and picks one for the task. You can ask for one directly (for example, "have the verifier run the tests"). A role only shapes the child's task and model—a delegated child still sees just its task, not the parent's history, and its permissions are still capped by the parent's.

Configure delegation in **Settings → Threads → Delegation**, or override it for one project in that project's settings (web and desktop):

- **Default model**: the provider and model for delegated tasks when no role sets its own. By default it inherits from the parent thread. `@model` in your prompt or an explicit target from the agent takes precedence over both the default and the role's model.
- **Roles**: give each built-in role its own provider and model (or inherit the default), edit its "when to use" description, or add optional instructions that T3 Code prepends to the child's task. Built-in roles can be disabled and reset to their defaults, but not removed.
- **Custom roles**: add your own with a name such as `security` or `qa`, plus its own description, prompt, and model. Tell the agent to use one by name in your prompt. Disabled roles aren't offered to the agent, and a delegation that names one is rejected instead of falling back.

## Follow and manage subagents

- Expand the work duration and select a subagent to see its timeline. Use **Show more** to reveal the remaining agents in place and **Show less** to shorten the list. On mobile, tap the agent count beside the collapsed duration to open **Agents**.
- **Side panel vs. main view**: On web and desktop, subagents open as a tab in the right panel by default (`Cmd`/`Ctrl`-click or middle-click opens in the main view). Change the default in **Settings → Chat → Open subagents and side chats in**.
- **Stopping & archiving**: Pressing **Stop** on a parent thread also stops its delegated subagents. Wait for or cancel active delegated tasks before archiving the parent thread.
- **Permissions**: A delegated subagent can never exceed its parent thread's [permission mode](./permission-modes.md).
- **PR watching**: Subagents cannot watch pull requests—the parent thread watches PRs instead.
- **Linked machines**: Delegating to a linked machine runs a regular thread on that host and wakes the parent when done; you can watch it live (read-only) without pairing directly ([Read a linked machine's threads](./remote-access.md#read-a-linked-machines-threads)).
