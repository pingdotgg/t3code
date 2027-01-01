# Permission modes

Permission modes control when an agent must ask for your approval before running commands or editing files. Set the mode per thread from the composer (`mod+shift+a` or the model picker's **Permissions** menu).

Configure the default for new threads in **Settings → Threads → New threads → Permissions** (default: **Full access**; projects can override). Administrators can cap available modes with a [managed policy](./managed-policy.md#permission-modes).

| Mode                  | Behavior                                                                                  |
| --------------------- | ----------------------------------------------------------------------------------------- |
| **Supervised**        | Requests approval for commands and file changes.                                          |
| **Auto-accept edits** | Approves file edits automatically; commands and other actions may still ask.              |
| **Auto**              | Uses the provider's automatic review to approve routine actions and ask about risky ones. |
| **Full access**       | Runs commands and edits without approval prompts.                                         |

Permission modes never stop an agent from asking clarifying questions. Subagent approval requests appear in the parent conversation with the subagent's name so you can approve without switching threads.

Below **Full access**, Claude, OpenCode 2 and GitHub Copilot use T3 Code's own tools for reading and for work inside the thread without asking. Tools that act outside it, such as merging a pull request, creating an issue, starting another thread, delegating a task, or clicking and typing in a browser preview page, go through the mode's approval. Antigravity does the same in **Auto** and **Auto-accept edits**.

## Remembering T3 Code tool approvals

When Codex asks to run a built-in T3 Code tool, such as starting a delegate, choose **Always allow in this project** to remember your approval for that tool and Codex instance. New threads in the same project use the saved approval.

Open **Settings → Tools → T3 Code tools** to revoke an approval. On mobile, open **Settings → Threads → T3 Code tools**. **Reset all** clears the approvals shown by your current filters.

## Git push hooks below Full access

When an agent below **Full access** opens a PR using T3 Code's built-in pull request tool and the push would execute local Git hooks (`pre-push`, `reference-transaction`, or `hook.<name>.command`), T3 Code prompts you every time—naming the branch and hook files/commands—before pushing.

- Declining cancels the push. There is no "always allow" option, and Plan mode prompts too.
- Providers that can't show this prompt push without running hooks and inform the agent.
- Direct shell commands (`git push`, `gh pr create`) follow the provider's normal command approval rules instead.

## Provider differences

Providers enforce permissions differently, and some read-only actions proceed even in **Supervised**:

- **Auto mode**: Supported by Codex, Claude, Grok Build, Antigravity (account-dependent; falls back to Supervised if unavailable), Muse Code, fx, and GitHub Copilot. Providers without an equivalent (including OpenCode) fall back to asking.
- **Claude** can block dangerous commands or ask even in Full access. Replying during an approval declines it with your feedback. Check **Needs you** for blocked work.
- **Codex** follows managed sandbox restrictions. If Full access becomes unavailable an existing thread can run Supervised instead. Network restrictions can still prompt.
- **Grok Build**: **Supervised** works like **Auto**, using Auto-review and the SDK sandbox. Restricted modes run workspace edits and sandboxed commands without asking. Replying during an approval declines it with your feedback. See [Grok Build permission modes](./providers-grok.md#permission-modes) for details and Windows limits.
- **fx**: No **Auto-accept edits**; **Full access** requires fx 0.0.14+ (otherwise falls back to Supervised).
- **Muse Code**: No **Auto-accept edits** (falls back to Supervised).
- **Kiro**: Only **Supervised** and **Full access** (other modes fall back to Supervised). In Supervised, Kiro also asks you to review turn file changes; see [Kiro](./providers-kiro.md#permission-modes).
- **Antigravity**: May still send native approval prompts in **Full access**.
- **GitHub Copilot**: In every mode, reads workspace files and runs commands it considers read-only without asking; see [GitHub Copilot](./providers-copilot.md#permission-modes).
- **ACP Registry agents**: T3 Code answers their approval requests according to the selected mode; see [ACP Registry permissions](./providers-acp.md#permissions-and-terminals).

See the [provider guides](./install.md#providers) for provider-specific setup and limits.
