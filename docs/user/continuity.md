# Thread continuity

Continuity shows why each stopped thread stopped, and who has to act next. With your permission, it can also resume a thread that stopped before its agreed goal.

Open **Continuity** from the sidebar or the command palette. Threads are grouped by what they need: some can resume, some need you, some are waiting on other work, and some are closed.

## Shadow mode

**Shadow mode** is the default. It records what it would have resumed and never starts a turn. Use **Should have continued** and **Should have stopped** on a decision to check its judgment before you allow more. Feedback never changes permissions or limits.

## Define completion

A thread can resume only if you describe the finish line. Select the thread and choose **Define completion**, then enter the objective, the next authorized step and the exit criteria.

- **Verify only** lets the agent check work without editing files.
- **Edit and verify** needs a thread in its own Git worktree. A thread that works across several repository folders does not qualify. Add allowed paths to limit which files it may change.

Saving needs a readable Git repository with at most 256 changed files. In a sparse checkout, the files left out count as changed.

## Pilot mode

In **Mode & limits**, choose **Pilot mode** to let Continuity resume threads by itself. It needs a cost cap and, by default, works on one thread at a time. Edits also need **Allow edits in isolated worktrees**.

Pilot mode works only with Codex threads that run in a sandbox. Use **Supervised** for verify-only work. Threads in **Full access** and other providers stay in shadow mode.

**Pause automatic continuity** stops new resumes at once and keeps your files and history.

## When it waits for you

Continuity does not resume a thread when:

- The agent asked a question or needs an approval or a secret, even if the question is only in its message.
- You stopped the thread.
- Another thread uses the same checkout, or files changed since you saved the contract.
- A cost cap is set and a finished turn did not report its usage.

Continuity checks the changed files when a resumed turn completes. If any are outside the allowed paths, it pauses the contract and leaves the files for you to review. It also pauses the contract if the server restarted before the check and it can no longer tell whether ignored files changed. A turn that fails may end without this check, so review its changes yourself.

## Usage limits

Continuity leaves threads stopped by a provider limit to the **Resume at reset** option. See [Working with threads](./thread-sidebar.md).
